import type { WeightedCard, StrategyContribution } from './index';
import {
  getRegisteredNavigatorNames,
  getRegisteredNavigatorRole,
  NavigatorRoles,
  type Navigators,
  isGenerator,
  isFilter,
} from './index';
import { logger } from '../../util/logger';
import type { Pipeline, CardSpaceDiagnosis, PipelineForecaster } from './Pipeline';
import type { ReplanHints } from './generators/types';
import type { FilterKind } from './filters/types';
import type { RegulatorReading } from './regulators';

/**
 * Captured reference to the most recently created Pipeline instance.
 * Used by the debug API to run diagnostics against the live pipeline.
 */
let _activePipeline: Pipeline | null = null;

/**
 * Register a pipeline instance for diagnostic access, and mount the console
 * API. Called by Pipeline constructor.
 *
 * Mounted here rather than on import, so that this module has no side effects:
 * a page that never builds a pipeline doesn't bundle it.
 */
export function registerPipelineForDebug(pipeline: Pipeline): void {
  _activePipeline = pipeline;
  mountPipelineDebugger();
}

/**
 * The most recently constructed pipeline for the current session, or null if
 * none has been built yet. This is the supported, non-debug accessor for
 * out-of-band reads against the live pipeline (e.g. a commit-free
 * `forecast()`), replacing reach-ins through `window.skuilder.pipeline`.
 */
export function getActivePipeline(): PipelineForecaster | null {
  return _activePipeline;
}

// ============================================================================
// PIPELINE DEBUGGER
// ============================================================================
//
// Console-accessible debug API for inspecting pipeline decisions.
//
// Exposed as `window.skuilder.pipeline` for interactive exploration.
//
// Usage:
//   window.skuilder.pipeline.showLastRun()
//   window.skuilder.pipeline.showCard('cardId123')
//   window.skuilder.pipeline.explainReviews()
//   window.skuilder.pipeline.showPrescribed()
//   window.skuilder.pipeline.export()
//
// ============================================================================

/**
 * Summary of a single generator's contribution.
 */
export interface GeneratorSummary {
  name: string;
  cardCount: number;
  newCount: number;
  reviewCount: number;
  topScore: number;
}

/**
 * Summary of a filter's impact on scores.
 */
export interface FilterImpact {
  name: string;
  /** Effective kind: undeclared filters count as gates. Absent on runs before 0.2.29. */
  kind?: FilterKind;
  boosted: number;
  penalized: number;
  passed: number;
  removed: number;
}

/** A run's version stamps. Either may be absent: no strategy hash, or no content version set. */
export interface RunVersions {
  strategies?: string;
  content?: string;
}

/** One card as retained in a {@link PipelineRunReport}. */
export interface RunReportCard {
  cardId: string;
  courseId: string;
  /** `'review'`: a scheduled review. `'new'`: anything else. */
  origin: 'new' | 'review';
  /** The strategy that produced the card (first provenance entry). Absent if a hint injected it. */
  generator?: string;
  /** The hint that made the card mandatory, if one did. Its source, over `generator`. */
  required?: string;
  finalScore: number;
  /** Card's ELO (parsed from ELO generator provenance, if available) */
  cardElo?: number;
  provenance: StrategyContribution[];
  tags?: string[];
  selected: boolean;
  /** Set when the ELO generator's skill fetch produced the card. */
  skillFetch?: { tag: string; pressure: number };
}

/**
 * Complete record of a single pipeline execution.
 */
export interface PipelineRunReport {
  runId: string;
  /** Absent for runs fired outside a session (forecasts, editor probes). */
  sessionId?: string;
  timestamp: Date;
  courseId: string;
  courseName?: string;

  /** User's global ELO at the time of this pipeline run */
  userElo?: number;

  // Generator phase
  generatorName: string;
  generators?: GeneratorSummary[];
  generatedCount: number;

  // Filter phase
  filters: FilterImpact[];

  /** Ephemeral hints applied during this run */
  hints?: ReplanHints;

  // Results
  finalCount: number;
  reviewsSelected: number;
  newSelected: number;

  /**
   * Card data for inspection.
   *
   * To keep the in-memory ring buffer small, this contains:
   *   - All selected cards (the actual session output).
   *   - The top-N highest-scoring non-selected cards (see DISCARDED_KEEP_TOP),
   *     useful for understanding "near misses" and filter behavior.
   *
   * The remaining low-score tail of the candidate pool (mostly ELO-window
   * pull remnants that filters scored down) is summarized in `discardedTail`
   * rather than retained verbatim — each retained card carries a multi-KB
   * provenance trail, and the tail is typically hundreds of cards per run.
   */
  cards: RunReportCard[];

  /**
   * The two unselected non-review cards most worth explaining when a run
   * picks no new content. Non-review means no `reviewID`, so prescribed and
   * required cards count.
   *
   * - `nextInLine`: highest final score. How close new content came.
   * - `topGenerated`: highest generator score, zero-scored cards included.
   *   Its provenance shows which filter sank it. Omitted when it is the same
   *   card as `nextInLine`.
   */
  unselectedNew?: {
    nextInLine?: RunReportCard;
    topGenerated?: RunReportCard;
  };

  /** The regulator stage's readings: each class's pressure and the multiplier it got. */
  regulators?: RegulatorReading[];

  /**
   * What this run ran on (see versionStamps.ts): the hash of the strategy docs
   * the pipeline was assembled from, and the course's content version.
   */
  versions?: RunVersions;

  /**
   * Summary of the discarded tail of the candidate pool — cards that were
   * generated and scored but neither selected nor retained in `cards`.
   *
   * Provides breadcrumbs for "where did card X go?" investigations without
   * the memory cost of keeping every dropped candidate's provenance.
   *
   * Future: may carry a bloom filter of discarded cardIds so callers can
   * ask "was X in this run's discard tail?" with bounded memory cost.
   */
  discardedTail?: {
    count: number;
    /** [min, max] finalScore across the discarded tail. */
    scoreRange?: [number, number];
    /** [min, max] cardElo across the discarded tail (where parseable). */
    eloRange?: [number, number];
    /** Human-readable note for console display. */
    note: string;
  };
}

/**
 * Ring buffer for storing recent pipeline runs.
 */
const MAX_RUNS = 10;
const runHistory: PipelineRunReport[] = [];

/**
 * Ambient, like `registerPipelineForDebug` — a pipeline is per content-source
 * and can outlive any one session. Set by `SessionController`.
 */
let _currentSessionId: string | undefined;

export function setDebugSessionId(sessionId: string | undefined): void {
  _currentSessionId = sessionId;
}

/**
 * Runs captured since the last drain. `SessionController` drains after each
 * plan and applies its own label — one plan can be several runs (one per
 * source), and the label is the controller's knowledge, not the pipeline's.
 */
let _pendingRuns: PipelineRunReport[] = [];

/** Take and clear the runs captured since the previous call, in execution order. */
export function drainCapturedRuns(): PipelineRunReport[] {
  const drained = _pendingRuns;
  _pendingRuns = [];
  return drained;
}

/**
 * Runs for `sessionId`, oldest first. Bounded by {@link MAX_RUNS} — the
 * complete record is `StudySessionDoc.runs`.
 */
export function getRunsForSession(sessionId: string): PipelineRunReport[] {
  return runHistory.filter((r) => r.sessionId === sessionId).reverse();
}

/**
 * Cap on non-selected ("discarded") cards retained per run report.
 *
 * Pipeline candidate pools are typically hundreds of cards (ELO window pull
 * + generators), but most are scored down by filters and never selected.
 * Their provenance trails are the dominant text-memory cost in the ring
 * buffer (each entry ~1–2 KB). Retaining only the top-N "near misses"
 * preserves debugging value while collapsing memory roughly an order of
 * magnitude or more.
 */
const DISCARDED_KEEP_TOP = 25;

/**
 * Programmatic clear of pipeline run history.
 *
 * Called by session-lifecycle hooks (session end, course switch, logout)
 * to release retained provenance/tag arrays once they're no longer useful
 * for in-session debugging. The interactive `clear()` debug method remains
 * for manual use.
 */
export function clearRunHistory(): void {
  runHistory.length = 0;
  _pendingRuns = [];
}

/**
 * What a card is to the learner's queue: a scheduled review (it carries a
 * `reviewID`) or new. The same test as the generator counts and
 * `unselectedNew`. What put it in the queue is {@link RunReportCard.generator}
 * and {@link RunReportCard.required}.
 */
function getOrigin(card: WeightedCard): 'new' | 'review' {
  return card.reviewID ? 'review' : 'new';
}

/**
 * The hint that made a card mandatory (its provenance name), if one did.
 * applyHints marks a requireCards/requireTags requirement with an infinite
 * score, and nothing else scores a card infinite.
 */
function requiredBy(card: WeightedCard): string | undefined {
  return card.provenance.find(
    (p) => p.strategy === 'ephemeralHint' && p.score === Number.POSITIVE_INFINITY
  )?.strategyName;
}

/**
 * Capture a pipeline run for later inspection.
 */
export function captureRun(
  report: Omit<PipelineRunReport, 'runId' | 'timestamp' | 'sessionId'>
): PipelineRunReport {
  const fullReport: PipelineRunReport = {
    ...report,
    runId: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: _currentSessionId,
    timestamp: new Date(),
  };

  runHistory.unshift(fullReport);
  if (runHistory.length > MAX_RUNS) {
    runHistory.pop();
  }
  _pendingRuns.push(fullReport);
  return fullReport;
}

/**
 * Build a capture-ready report from pipeline execution data.
 */
/**
 * Parse card ELO from the ELO generator's provenance reason string.
 * Format: "ELO distance XX (card: YYYY, user: ZZZZ), ..."
 */
function parseCardElo(provenance: StrategyContribution[]): number | undefined {
  const eloEntry = provenance.find((p) => p.strategy === 'elo');
  if (!eloEntry?.reason) return undefined;
  const match = eloEntry.reason.match(/card:\s*(\d+)/);
  return match ? parseInt(match[1], 10) : undefined;
}

export function buildRunReport(
  courseId: string,
  courseName: string | undefined,
  generatorName: string,
  generators: GeneratorSummary[] | undefined,
  generatedCount: number,
  filters: FilterImpact[],
  allCards: WeightedCard[],
  selectedCards: WeightedCard[],
  userElo?: number,
  hints?: ReplanHints,
  /** Post-filter cards before zero-scored ones are dropped. Defaults to `allCards`. */
  scoredCards?: WeightedCard[],
  regulators?: RegulatorReading[]
): Omit<PipelineRunReport, 'runId' | 'timestamp'> {
  const selectedIds = new Set(selectedCards.map((c) => c.cardId));

  // `allCards` arrives post-filter and sorted by score (desc). Partition
  // into selected vs not-selected, then retain only the top-N of the
  // non-selected group to bound memory. The remaining low-score tail is
  // summarized rather than kept (see discardedTail).
  const toReport = (card: WeightedCard): RunReportCard => {
    const required = requiredBy(card);
    // A required card no generator produced starts at its hint: no generator.
    const first = card.provenance[0];
    const generator =
      first && first.strategy !== 'ephemeralHint' ? first.strategyName || first.strategy : undefined;
    return {
      cardId: card.cardId,
      courseId: card.courseId,
      origin: getOrigin(card),
      ...(generator ? { generator } : {}),
      ...(required ? { required } : {}),
      finalScore: card.score,
      cardElo: card.cardElo ?? parseCardElo(card.provenance),
      provenance: card.provenance,
      tags: card.tags,
      selected: selectedIds.has(card.cardId),
      ...(card.skillFetch ? { skillFetch: card.skillFetch } : {}),
    };
  };

  const selectedReported: RunReportCard[] = [];
  const nearMissReported: RunReportCard[] = [];
  const discardedTailCards: WeightedCard[] = [];

  let nonSelectedSeen = 0;
  for (const card of allCards) {
    if (selectedIds.has(card.cardId)) {
      selectedReported.push(toReport(card));
    } else if (nonSelectedSeen < DISCARDED_KEEP_TOP) {
      nearMissReported.push(toReport(card));
      nonSelectedSeen++;
    } else {
      discardedTailCards.push(card);
    }
  }

  const cards = [...selectedReported, ...nearMissReported];

  let discardedTail: PipelineRunReport['discardedTail'];
  if (discardedTailCards.length > 0) {
    let scoreMin = Infinity;
    let scoreMax = -Infinity;
    let eloMin = Infinity;
    let eloMax = -Infinity;
    let eloSeen = false;
    for (const c of discardedTailCards) {
      if (c.score < scoreMin) scoreMin = c.score;
      if (c.score > scoreMax) scoreMax = c.score;
      const elo = parseCardElo(c.provenance);
      if (elo !== undefined) {
        eloSeen = true;
        if (elo < eloMin) eloMin = elo;
        if (elo > eloMax) eloMax = elo;
      }
    }
    const eloFragment = eloSeen ? `, ELO ${eloMin}–${eloMax}` : '';
    discardedTail = {
      count: discardedTailCards.length,
      scoreRange: [scoreMin, scoreMax],
      eloRange: eloSeen ? [eloMin, eloMax] : undefined,
      note:
        `${discardedTailCards.length} additional candidate(s) scored below the ` +
        `top ${DISCARDED_KEEP_TOP} near-misses and were not retained ` +
        `(score ${scoreMin.toExponential(2)}–${scoreMax.toExponential(2)}${eloFragment}). ` +
        `Likely ELO-window pull remnants filtered out by hierarchy/lesson/priority gates.`,
    };
  }

  // Unselected non-review candidates. `nextInLine` ranks by final score, so it
  // comes from `allCards` (post-hints; zero-scored dropped). `topGenerated`
  // ranks by generator score and must see the zero-scored cards too, but not
  // cards a hint excluded: exclusion leaves no provenance to explain them.
  const isUnselectedNew = (c: WeightedCard) => !c.reviewID && !selectedIds.has(c.cardId);
  const generatorScore = (c: WeightedCard) => c.provenance[0]?.score ?? 0;
  const keptIds = new Set(allCards.map((c) => c.cardId));
  const hintExcluded = (c: WeightedCard) => c.score > 0 && !keptIds.has(c.cardId);
  let nextInLine: WeightedCard | undefined;
  for (const c of allCards) {
    if (isUnselectedNew(c) && (!nextInLine || c.score > nextInLine.score)) nextInLine = c;
  }
  let topGenerated: WeightedCard | undefined;
  for (const c of scoredCards ?? allCards) {
    if (!isUnselectedNew(c) || hintExcluded(c)) continue;
    if (!topGenerated || generatorScore(c) > generatorScore(topGenerated)) topGenerated = c;
  }
  const unselectedNew =
    nextInLine || topGenerated
      ? {
          ...(nextInLine ? { nextInLine: toReport(nextInLine) } : {}),
          ...(topGenerated && topGenerated.cardId !== nextInLine?.cardId
            ? { topGenerated: toReport(topGenerated) }
            : {}),
        }
      : undefined;

  const reviewsSelected = selectedCards.filter((c) => getOrigin(c) === 'review').length;
  const newSelected = selectedCards.filter((c) => getOrigin(c) === 'new').length;

  return {
    courseId,
    courseName,
    userElo,
    generatorName,
    generators,
    generatedCount,
    filters,
    hints,
    finalCount: selectedCards.length,
    reviewsSelected,
    newSelected,
    cards,
    unselectedNew,
    discardedTail,
    ...(regulators ? { regulators } : {}),
  };
}

// ============================================================================
// CONSOLE API
// ============================================================================

/**
 * Format a provenance trail for console display.
 */
function formatProvenance(provenance: StrategyContribution[]): string {
  return provenance
    .map((p) => {
      const actionSymbol =
        p.action === 'generated'
          ? '🎲'
          : p.action === 'boosted'
            ? '⬆️'
            : p.action === 'penalized'
              ? '⬇️'
              : '➡️';
      return `  ${actionSymbol} ${p.strategyName}: ${p.score.toFixed(3)} - ${p.reason}`;
    })
    .join('\n');
}

/**
 * Print summary of a single pipeline run.
 */
function printRunSummary(run: PipelineRunReport): void {
  // eslint-disable-next-line no-console
  console.group(`🔍 Pipeline Run: ${run.courseId} (${run.courseName || 'unnamed'})`);
  logger.print(`Run ID: ${run.runId}`);
  logger.print(`Time: ${run.timestamp.toISOString()}`);
  logger.print(`User ELO: ${run.userElo ?? 'unknown'}`);
  logger.print(`Generator: ${run.generatorName} → ${run.generatedCount} candidates`);

  if (run.generators && run.generators.length > 0) {
    // eslint-disable-next-line no-console
    console.group('Generator breakdown:');
    for (const g of run.generators) {
      logger.print(
        `  ${g.name}: ${g.cardCount} cards (${g.newCount} new, ${g.reviewCount} reviews, top: ${g.topScore.toFixed(2)})`
      );
    }
    // eslint-disable-next-line no-console
    console.groupEnd();
  }

  if (run.filters.length > 0) {
    // eslint-disable-next-line no-console
    console.group('Filter impact:');
    for (const f of run.filters) {
      logger.print(`  ${f.name}: ↑${f.boosted} ↓${f.penalized} =${f.passed} ✕${f.removed}`);
    }
    // eslint-disable-next-line no-console
    console.groupEnd();
  }

  logger.print(
    `Result: ${run.finalCount} cards selected (${run.newSelected} new, ${run.reviewsSelected} reviews)`
  );
  // eslint-disable-next-line no-console
  console.groupEnd();
}

// ============================================================================
// UI DEBUGGER (VANILLA HTML)
// ============================================================================

let _uiContainer: HTMLElement | null = null;
let _selectedRunIndex: number | null = null;
let _cardSearchQuery = '';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

function copyTextToClipboard(text: string, btn?: HTMLElement): void {
  const done = () => {
    if (!btn) return;
    const orig = btn.textContent ?? 'Copy';
    btn.textContent = 'Copied!';
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = orig;
      btn.classList.remove('copied');
    }, 1200);
  };
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (e) {
      logger.warn(`[Pipeline Debug] Copy failed: ${e}`);
    }
    document.body.removeChild(ta);
    done();
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

function renderUI(): void {
  if (!_uiContainer) return;

  const runs = runHistory;
  const selectedRun = _selectedRunIndex !== null ? runs[_selectedRunIndex] : null;

  const styles = `
    #sk-pipeline-debugger {
      position: fixed;
      top: 0;
      left: 0;
      width: 100vw;
      height: 100vh;
      background: #f8f9fa;
      color: #212529;
      z-index: 999999;
      display: flex;
      flex-direction: column;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
    }
    #sk-pipeline-debugger header {
      padding: 1rem;
      background: #343a40;
      color: white;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    #sk-pipeline-debugger .container {
      display: flex;
      flex: 1;
      overflow: hidden;
    }
    #sk-pipeline-debugger .sidebar {
      width: 300px;
      border-right: 1px solid #dee2e6;
      overflow-y: auto;
      background: white;
    }
    #sk-pipeline-debugger .main-content {
      flex: 1;
      overflow-y: auto;
      padding: 1.5rem;
    }
    #sk-pipeline-debugger .run-item {
      padding: 0.75rem 1rem;
      border-bottom: 1px solid #eee;
      cursor: pointer;
    }
    #sk-pipeline-debugger .run-item:hover { background: #f1f3f5; }
    #sk-pipeline-debugger .run-item.active { background: #e9ecef; border-left: 4px solid #007bff; }
    #sk-pipeline-debugger h2, #sk-pipeline-debugger h3 { margin-top: 0; }
    #sk-pipeline-debugger table { width: 100%; border-collapse: collapse; margin-bottom: 1rem; background: white; }
    #sk-pipeline-debugger th, #sk-pipeline-debugger td { border: 1px solid #dee2e6; padding: 0.5rem; text-align: left; }
    #sk-pipeline-debugger th { background: #f1f3f5; }
    #sk-pipeline-debugger code { background: #f1f3f5; padding: 0.1rem 0.3rem; border-radius: 3px; font-family: monospace; }
    #sk-pipeline-debugger .close-btn { background: #dc3545; color: white; border: none; padding: 0.5rem 1rem; border-radius: 4px; cursor: pointer; }
    #sk-pipeline-debugger .search-box { margin-bottom: 1rem; width: 100%; padding: 0.5rem; border: 1px solid #ced4da; border-radius: 4px; }
    #sk-pipeline-debugger .provenance { font-size: 12px; color: #666; margin-top: 0.25rem; white-space: pre-wrap; font-family: monospace; background: #f8f9fa; padding: 0.5rem; border-radius: 4px; }
    #sk-pipeline-debugger .run-label { display: inline-block; margin-top: 0.25rem; padding: 0.1rem 0.4rem; background: #fff3cd; color: #664d03; border-radius: 3px; font-family: monospace; font-size: 11px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
    #sk-pipeline-debugger .label-banner { display: inline-block; padding: 0.25rem 0.6rem; background: #fff3cd; color: #664d03; border-radius: 4px; font-family: monospace; font-size: 13px; margin: 0 0 0.75rem 0; }
    #sk-pipeline-debugger .copy-btn { background: #0d6efd; color: white; border: none; padding: 0.25rem 0.6rem; border-radius: 3px; cursor: pointer; font-size: 12px; margin-left: 0.5rem; }
    #sk-pipeline-debugger .copy-btn:hover { background: #0b5ed7; }
    #sk-pipeline-debugger .copy-btn.copied { background: #198754; }
    #sk-pipeline-debugger .section-head { display: flex; align-items: center; justify-content: space-between; margin-top: 1rem; }
    #sk-pipeline-debugger .section-head h3 { margin: 0; }
  `;

  const runListHtml =
    runs.length === 0
      ? '<div style="padding: 1rem;">No runs captured yet.</div>'
      : runs
          .map(
            (r, i) => `
        <div class="run-item ${i === _selectedRunIndex ? 'active' : ''}" onclick="window.skuilder.pipeline._selectRun(${i})">
          <strong>${r.timestamp.toLocaleTimeString()}</strong><br/>
          <small>${r.courseName || r.courseId.slice(0, 8)}</small><br/>
          <small>${r.finalCount} cards selected</small>
          ${r.hints?._label ? `<br/><span class="run-label" title="${escapeAttr(r.hints._label)}">${escapeHtml(r.hints._label)}</span>` : ''}
        </div>
      `
          )
          .join('');

  let detailsHtml =
    '<div style="color: #6c757d; text-align: center; margin-top: 5rem;">Select a run to see details</div>';

  if (selectedRun) {
    const filteredCards = selectedRun.cards.filter(
      (c) =>
        !_cardSearchQuery || c.cardId.toLowerCase().includes(_cardSearchQuery.toLowerCase())
    );

    const labelText = selectedRun.hints?._label ?? '(no label)';
    detailsHtml = `
      <h2>Run: ${selectedRun.runId}</h2>
      <div class="label-banner" title="${escapeAttr(labelText)}">${escapeHtml(labelText)}</div>
      <p>
        <strong>Time:</strong> ${selectedRun.timestamp.toLocaleString()} |
        <strong>Course:</strong> ${selectedRun.courseName || selectedRun.courseId} |
        <strong>User ELO:</strong> ${selectedRun.userElo ?? 'unknown'}
      </p>

      <h3>Pipeline Config</h3>
      <table>
        <tr><th>Generator</th><td>${selectedRun.generatorName} (${selectedRun.generatedCount} candidates)</td></tr>
        ${(selectedRun.generators || [])
          .map(
            (g) => `
          <tr><td style="padding-left: 2rem;">↳ ${g.name}</td><td>${g.cardCount} cards (${g.newCount} new, ${g.reviewCount} review, top: ${g.topScore.toFixed(2)})</td></tr>
        `
          )
          .join('')}
      </table>

      ${
        selectedRun.hints
          ? `
        <div class="section-head">
          <h3>Ephemeral Hints</h3>
          <button class="copy-btn" onclick="window.skuilder.pipeline._copyConfig('${selectedRun.runId}', this)">Copy config</button>
        </div>
        <table>
          ${selectedRun.hints._label ? `<tr><th>Label</th><td>${selectedRun.hints._label}</td></tr>` : ''}
          ${
            selectedRun.hints.boostTags
              ? `<tr><th>Boost Tags</th><td><pre style="margin:0">${JSON.stringify(selectedRun.hints.boostTags, null, 2)}</pre></td></tr>`
              : ''
          }
          ${
            selectedRun.hints.boostCards
              ? `<tr><th>Boost Cards</th><td><pre style="margin:0">${JSON.stringify(selectedRun.hints.boostCards, null, 2)}</pre></td></tr>`
              : ''
          }
          ${
            selectedRun.hints.requireTags
              ? `<tr><th>Require Tags</th><td>${selectedRun.hints.requireTags.join(', ')}</td></tr>`
              : ''
          }
          ${
            selectedRun.hints.requireCards
              ? `<tr><th>Require Cards</th><td>${selectedRun.hints.requireCards.join(', ')}</td></tr>`
              : ''
          }
          ${
            selectedRun.hints.excludeTags
              ? `<tr><th>Exclude Tags</th><td>${selectedRun.hints.excludeTags.join(', ')}</td></tr>`
              : ''
          }
          ${
            selectedRun.hints.excludeCards
              ? `<tr><th>Exclude Cards</th><td>${selectedRun.hints.excludeCards.join(', ')}</td></tr>`
              : ''
          }
        </table>
      `
          : ''
      }

      <h3>Filter Impact</h3>
      <table>
        <thead><tr><th>Filter</th><th>Boosted</th><th>Penalized</th><th>Passed</th><th>Removed</th></tr></thead>
        <tbody>
          ${selectedRun.filters
            .map(
              (f) => `
            <tr><td>${f.name}</td><td>↑${f.boosted}</td><td>↓${f.penalized}</td><td>=${f.passed}</td><td>✕${f.removed}</td></tr>
          `
            )
            .join('')}
        </tbody>
      </table>

      <div class="section-head">
        <h3>Cards (${selectedRun.finalCount} selected / ${selectedRun.cards.length} total)</h3>
        <button class="copy-btn" onclick="window.skuilder.pipeline._copyResults('${selectedRun.runId}', this)">Copy results</button>
      </div>
      <input type="text" class="search-box" placeholder="Search Card ID..." value="${_cardSearchQuery}" oninput="window.skuilder.pipeline._setSearch(this.value)">
      
      <table>
        <thead><tr><th>ID</th><th>Generator</th><th>Origin</th><th>Score</th><th>Selected</th></tr></thead>
        <tbody>
          ${filteredCards
            .map(
              (c) => `
            <tr>
              <td><code>${c.cardId}</code></td>
              <td>${c.generator || 'unknown'}</td>
              <td>${c.origin}</td>
              <td>${c.finalScore.toFixed(3)}</td>
              <td>${c.selected ? '✅' : '❌'}</td>
            </tr>
            ${
              c.selected || _cardSearchQuery
                ? `
              <tr>
                <td colspan="5">
                  <div class="provenance">${formatProvenance(c.provenance)}</div>
                </td>
              </tr>
            `
                : ''
            }
          `
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  _uiContainer.innerHTML = `
    <style>${styles}</style>
    <header>
      <strong>Pipeline Debugger</strong>
      <button class="close-btn" onclick="window.skuilder.pipeline.ui()">Close</button>
    </header>
    <div class="container">
      <div class="sidebar">${runListHtml}</div>
      <div class="main-content">${detailsHtml}</div>
    </div>
  `;
}

/**
 * Console API object exposed on window.skuilder.pipeline
 */
export const pipelineDebugAPI = {
  /**
   * Get raw run history for programmatic access.
   */
  get runs(): PipelineRunReport[] {
    return [...runHistory];
  },

  /**
   * Show summary of a specific pipeline run.
   */
  showRun(idOrIndex: string | number = 0): void {
    if (runHistory.length === 0) {
      logger.print('[Pipeline Debug] No runs captured yet.');
      return;
    }

    let run: PipelineRunReport | undefined;

    if (typeof idOrIndex === 'number') {
      run = runHistory[idOrIndex];
      if (!run) {
        logger.print(
          `[Pipeline Debug] No run found at index ${idOrIndex}. History length: ${runHistory.length}`
        );
        return;
      }
    } else {
      run = runHistory.find((r) => r.runId.endsWith(idOrIndex));
      if (!run) {
        logger.print(`[Pipeline Debug] No run found matching ID '${idOrIndex}'.`);
        return;
      }
    }

    printRunSummary(run);
  },

  /**
   * Show summary of the last pipeline run.
   */
  showLastRun(): void {
    this.showRun(0);
  },

  /**
   * Show detailed provenance for a specific card.
   */
  showCard(cardId: string): void {
    for (const run of runHistory) {
      const card = run.cards.find((c) => c.cardId === cardId);
      if (card) {
        // eslint-disable-next-line no-console
        console.group(`🎴 Card: ${cardId}`);
        logger.print(`Course: ${card.courseId}`);
        logger.print(`Origin: ${card.origin}`);
        logger.print(`Card ELO: ${card.cardElo ?? 'unknown'} | User ELO: ${run.userElo ?? 'unknown'}`);
        logger.print(`Final score: ${card.finalScore.toFixed(3)}`);
        logger.print(`Selected: ${card.selected ? 'Yes ✅' : 'No ❌'}`);
        if (card.tags && card.tags.length > 0) {
          logger.print(`Tags (${card.tags.length}): ${card.tags.join(', ')}`);
        }
        logger.print('Provenance:');
        logger.print(formatProvenance(card.provenance));
        // eslint-disable-next-line no-console
        console.groupEnd();
        return;
      }
    }
    // Not found in any retained card list. If runs have discarded tails, the
    // card may have been in the low-score remnant pool — surface that as a
    // breadcrumb rather than a flat "not found".
    const runsWithTails = runHistory.filter((r) => r.discardedTail && r.discardedTail.count > 0);
    if (runsWithTails.length > 0) {
      logger.print(
        `[Pipeline Debug] Card '${cardId}' not found in retained cards. ` +
          `${runsWithTails.length} run(s) have discarded tails that were not retained — ` +
          `the card may have been a low-score candidate. See run.discardedTail for ranges.`
      );
    } else {
      logger.print(`[Pipeline Debug] Card '${cardId}' not found in recent runs.`);
    }
  },

  /**
   * Explain why reviews may or may not have been selected.
   */
  explainReviews(): void {
    if (runHistory.length === 0) {
      logger.print('[Pipeline Debug] No runs captured yet.');
      return;
    }

    // eslint-disable-next-line no-console
    console.group('📋 Review Selection Analysis');

    for (const run of runHistory) {
      // eslint-disable-next-line no-console
      console.group(`Run: ${run.courseId} @ ${run.timestamp.toLocaleTimeString()}`);

      const allReviews = run.cards.filter((c) => c.origin === 'review');
      const selectedReviews = allReviews.filter((c) => c.selected);

      if (allReviews.length === 0) {
        logger.print('❌ No reviews were generated. Check SRS logs for why.');
      } else if (selectedReviews.length === 0) {
        logger.print(`⚠️ ${allReviews.length} reviews generated but none selected.`);
        logger.print('Possible reasons:');

        // Check if new cards scored higher
        const topNewScore = Math.max(
          ...run.cards.filter((c) => c.origin === 'new' && c.selected).map((c) => c.finalScore),
          0
        );
        const topReviewScore = Math.max(...allReviews.map((c) => c.finalScore), 0);

        if (topReviewScore < topNewScore) {
          logger.print(
            `  - New cards scored higher (top new: ${topNewScore.toFixed(2)}, top review: ${topReviewScore.toFixed(2)})`
          );
        }

        // Show top review that didn't make it
        const topReview = allReviews.sort((a, b) => b.finalScore - a.finalScore)[0];
        if (topReview) {
          logger.print(`  - Top review score: ${topReview.finalScore.toFixed(3)}`);
          logger.print('  - Its provenance:');
          logger.print(formatProvenance(topReview.provenance));
        }
      } else {
        logger.print(`✅ ${selectedReviews.length}/${allReviews.length} reviews selected.`);
        logger.print('Top selected review:');
        const topSelected = selectedReviews.sort((a, b) => b.finalScore - a.finalScore)[0];
        logger.print(formatProvenance(topSelected.provenance));
      }

      // eslint-disable-next-line no-console
      console.groupEnd();
    }

    // eslint-disable-next-line no-console
    console.groupEnd();
  },

  /**
   * Show prescribed-related cards from the most recent run.
   *
   * Highlights:
   * - cards directly generated by the prescribed strategy
   * - blocked prescribed targets mentioned in provenance
   * - support tags resolved for blocked targets
   *
   * @param groupId - Optional prescribed group ID filter (e.g. 'intro-core')
   */
  showPrescribed(groupId?: string): void {
    if (runHistory.length === 0) {
      logger.print('[Pipeline Debug] No runs captured yet.');
      return;
    }

    const run = runHistory[0];
    const prescribedCards = run.cards.filter((c) =>
      c.provenance.some((p) => p.strategy === 'prescribed')
    );

    // eslint-disable-next-line no-console
    console.group(`🧭 Prescribed Debug (${run.courseId})`);

    if (prescribedCards.length === 0) {
      logger.print('No prescribed-generated cards were present in the most recent run.');
      // eslint-disable-next-line no-console
      console.groupEnd();
      return;
    }

    const rows = prescribedCards
      .map((card) => {
        const prescribedProv = card.provenance.find((p) => p.strategy === 'prescribed');
        const reason = prescribedProv?.reason ?? '';
        const parsedGroup = reason.match(/group=([^;]+)/)?.[1] ?? 'unknown';
        const mode = reason.match(/mode=([^;]+)/)?.[1] ?? 'unknown';
        const blocked = reason.match(/blocked=([^;]+)/)?.[1] ?? 'unknown';
        const blockedTargets = reason.match(/blockedTargets=([^;]+)/)?.[1] ?? 'none';
        const supportCard = reason.match(/supportCard=([^;]+)/)?.[1] ?? 'none';
        const supportTags = reason.match(/supportTags=([^;]+)/)?.[1] ?? 'none';
        const multiplier = reason.match(/multiplier=([^;]+)/)?.[1] ?? 'unknown';
        const supportSource =
          mode === 'discovered-support'
            ? 'discovered'
            : mode === 'support'
              ? 'authored'
              : 'n/a';

        return {
          group: parsedGroup,
          mode,
          supportSource,
          cardId: card.cardId,
          selected: card.selected ? 'yes' : 'no',
          finalScore: card.finalScore.toFixed(3),
          blocked,
          blockedTargets,
          supportCard,
          supportTags,
          multiplier,
        };
      })
      .filter((row) => !groupId || row.group === groupId)
      .sort((a, b) => Number(b.finalScore) - Number(a.finalScore));

    if (rows.length === 0) {
      logger.print(
        `[Pipeline Debug] No prescribed cards matched group '${groupId}' in the most recent run.`
      );
      // eslint-disable-next-line no-console
      console.groupEnd();
      return;
    }

    // eslint-disable-next-line no-console
    console.table(rows);

    const selectedRows = rows.filter((r) => r.selected === 'yes');
    const blockedTargetSet = new Set<string>();
    const supportTagSet = new Set<string>();
    const authoredSupportSet = new Set<string>();
    const discoveredSupportSet = new Set<string>();

    for (const row of rows) {
      if (row.blockedTargets && row.blockedTargets !== 'none') {
        row.blockedTargets
          .split('|')
          .filter(Boolean)
          .forEach((t) => blockedTargetSet.add(t));
      }
      if (row.supportTags && row.supportTags !== 'none') {
        row.supportTags
          .split('|')
          .filter(Boolean)
          .forEach((t) => supportTagSet.add(t));
      }
      if (row.supportCard && row.supportCard !== 'none') {
        if (row.supportSource === 'discovered') {
          discoveredSupportSet.add(row.supportCard);
        } else if (row.supportSource === 'authored') {
          authoredSupportSet.add(row.supportCard);
        }
      }
    }

    logger.print(`Prescribed cards in run: ${rows.length}`);
    logger.print(`Selected prescribed cards: ${selectedRows.length}`);
    logger.print(
      `Blocked prescribed targets referenced: ${blockedTargetSet.size > 0 ? [...blockedTargetSet].join(', ') : 'none'}`
    );
    logger.print(
      `Resolved support tags referenced: ${supportTagSet.size > 0 ? [...supportTagSet].join(', ') : 'none'}`
    );
    logger.print(
      `Authored support cards emitted: ${authoredSupportSet.size > 0 ? [...authoredSupportSet].join(', ') : 'none'}`
    );
    logger.print(
      `Discovered support cards emitted: ${discoveredSupportSet.size > 0 ? [...discoveredSupportSet].join(', ') : 'none'}`
    );

    // eslint-disable-next-line no-console
    console.groupEnd();
  },

  /**
   * Show all runs in compact format.
   */
  listRuns(): void {
    if (runHistory.length === 0) {
      logger.print('[Pipeline Debug] No runs captured yet.');
      return;
    }

    // eslint-disable-next-line no-console
    console.table(
      runHistory.map((r) => ({
        id: r.runId.slice(-8),
        time: r.timestamp.toLocaleTimeString(),
        course: r.courseName || r.courseId.slice(0, 8),
        generated: r.generatedCount,
        selected: r.finalCount,
        new: r.newSelected,
        reviews: r.reviewsSelected,
      }))
    );
  },

  /**
   * Export run history as JSON for bug reports.
   */
  export(): string {
    const json = JSON.stringify(runHistory, null, 2);
    logger.print('[Pipeline Debug] Run history exported. Copy the returned string or use:');
    logger.print('  copy(window.skuilder.pipeline.export())');
    return json;
  },

  /**
   * Clear run history.
   */
  clear(): void {
    runHistory.length = 0;
    logger.print('[Pipeline Debug] Run history cleared.');
  },

  /**
   * Show the navigator registry: all registered classes and their roles.
   *
   * Useful for verifying that consumer-defined navigators were registered
   * before pipeline assembly.
   */
  showRegistry(): void {
    const names = getRegisteredNavigatorNames();
    if (names.length === 0) {
      logger.print('[Pipeline Debug] Navigator registry is empty.');
      return;
    }

    // eslint-disable-next-line no-console
    console.group('📦 Navigator Registry');
    // eslint-disable-next-line no-console
    console.table(
      names.map((name) => {
        const registryRole = getRegisteredNavigatorRole(name);
        const builtinRole = NavigatorRoles[name as Navigators];
        const effectiveRole = builtinRole || registryRole || '⚠️ NONE';
        const source = builtinRole ? 'built-in' : registryRole ? 'consumer' : 'unclassified';
        return {
          name,
          role: effectiveRole,
          source,
          isGenerator: isGenerator(name),
          isFilter: isFilter(name),
        };
      })
    );
    // eslint-disable-next-line no-console
    console.groupEnd();
  },

  /**
   * Show strategy documents from the last pipeline run and how they mapped
   * to the registry.
   *
   * If no runs are captured yet, falls back to showing just the registry.
   */
  showStrategies(): void {
    this.showRegistry();

    if (runHistory.length === 0) {
      logger.print('[Pipeline Debug] No pipeline runs captured yet — cannot show strategy doc mapping.');
      return;
    }

    const run = runHistory[0];
    // eslint-disable-next-line no-console
    console.group('🔌 Pipeline Strategy Mapping (last run)');
    logger.print(`Generator: ${run.generatorName}`);
    if (run.generators && run.generators.length > 0) {
      for (const g of run.generators) {
        logger.print(`  📥 ${g.name}: ${g.cardCount} cards (${g.newCount} new, ${g.reviewCount} reviews)`);
      }
    }
    if (run.filters.length > 0) {
      logger.print('Filters:');
      for (const f of run.filters) {
        logger.print(`  🔸 ${f.name}: ↑${f.boosted} ↓${f.penalized} =${f.passed} ✕${f.removed}`);
      }
    } else {
      logger.print('Filters: (none)');
    }
    // eslint-disable-next-line no-console
    console.groupEnd();
  },

  /**
   * Scan the full card space through the filter chain for the current user.
   *
   * Reports how many cards are well-indicated and how many are new.
   * Use this to understand how the search space grows during onboarding.
   *
   * @param threshold - Score threshold for "well indicated" (default 0.10)
   */
  async diagnoseCardSpace(threshold?: number): Promise<CardSpaceDiagnosis | null> {
    if (!_activePipeline) {
      logger.print('[Pipeline Debug] No active pipeline. Run a session first.');
      return null;
    }
    return _activePipeline.diagnoseCardSpace({ threshold });
  },

  /**
   * Show user's per-tag ELO data. Useful for diagnosing hierarchy gate status.
   *
   * @param tagFilter - Optional glob pattern(s) to filter tags.
   *   Examples: 'gpc:expose:*', 'gpc:intro:t-T', ['gpc:expose:t-*', 'gpc:intro:t-*']
   */
  async showTagElo(tagFilter?: string | string[]): Promise<void> {
    if (!_activePipeline) {
      logger.print('[Pipeline Debug] No active pipeline. Run a session first.');
      return;
    }
    const status = await _activePipeline.getTagEloStatus(tagFilter);
    const entries = Object.entries(status).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      logger.print(`[Pipeline Debug] No tag ELO data found${tagFilter ? ` for pattern: ${tagFilter}` : ''}.`);
      return;
    }
    // eslint-disable-next-line no-console
    console.table(
      Object.fromEntries(entries.map(([tag, data]) => [tag, { score: Math.round(data.score), count: data.count }]))
    );
  },

  /**
   * Toggle the full-screen UI debugger.
   */
  ui(): void {
    if (_uiContainer) {
      document.body.removeChild(_uiContainer);
      _uiContainer = null;
      return;
    }

    _uiContainer = document.createElement('div');
    _uiContainer.id = 'sk-pipeline-debugger';
    document.body.appendChild(_uiContainer);

    // Initial select last run if any
    if (_selectedRunIndex === null && runHistory.length > 0) {
      _selectedRunIndex = 0;
    }

    renderUI();
  },

  /**
   * Internal UI helpers
   * @internal
   */
  _selectRun(index: number): void {
    _selectedRunIndex = index;
    renderUI();
  },

  /**
   * Internal UI helpers
   * @internal
   */
  _setSearch(query: string): void {
    _cardSearchQuery = query;
    renderUI();
  },

  /**
   * Internal UI helpers
   * @internal
   */
  _copyConfig(runId: string, btn?: HTMLElement): void {
    const run = runHistory.find((r) => r.runId === runId);
    if (!run) return;
    const payload = {
      runId: run.runId,
      timestamp: run.timestamp.toISOString(),
      courseId: run.courseId,
      courseName: run.courseName,
      hints: run.hints ?? null,
    };
    copyTextToClipboard(JSON.stringify(payload, null, 2), btn);
  },

  /**
   * Internal UI helpers
   * @internal
   *
   * Copies an "abridged" view of results: just the selected cards with their
   * generator, origin, final score, and the top provenance reason. Designed
   * for pasting into bug reports without flooding with full provenance.
   */
  _copyResults(runId: string, btn?: HTMLElement): void {
    const run = runHistory.find((r) => r.runId === runId);
    if (!run) return;
    const selected = run.cards
      .filter((c) => c.selected)
      .sort((a, b) => b.finalScore - a.finalScore)
      .map((c) => ({
        cardId: c.cardId,
        generator: c.generator,
        origin: c.origin,
        score: Number(c.finalScore.toFixed(3)),
        topReason: c.provenance[0]?.reason ?? '',
      }));
    const payload = {
      runId: run.runId,
      label: run.hints?._label ?? null,
      finalCount: run.finalCount,
      newSelected: run.newSelected,
      reviewsSelected: run.reviewsSelected,
      selected,
    };
    copyTextToClipboard(JSON.stringify(payload, null, 2), btn);
  },

  /**
   * Show help.
   */
  help(): void {
    logger.print(`
🔧 Pipeline Debug API

Commands:
  .ui()                  Toggle full-screen UI debugger
  .showLastRun()         Show summary of most recent pipeline run
  .showRun(id|index)     Show summary of a specific run (by index or ID suffix)
  .showCard(cardId)      Show provenance trail for a specific card
  .showTagElo(pattern)   Show user's tag ELO data (async). E.g. 'gpc:expose:*'
  .explainReviews()      Analyze why reviews were/weren't selected
  .diagnoseCardSpace()   Scan full card space through filters (async)
  .showRegistry()        Show navigator registry (classes + roles)
  .showStrategies()      Show registry + strategy mapping from last run
  .showPrescribed(id?)   Show prescribed-generated cards and blocked/support details from last run
  .listRuns()            List all captured runs in table format
  .export()              Export run history as JSON for bug reports
  .clear()               Clear run history
  .runs                  Access raw run history array
  .help()                Show this help message

Example:
  window.skuilder.pipeline.ui()
  window.skuilder.pipeline.showLastRun()
  window.skuilder.pipeline.showRun(1)
  await window.skuilder.pipeline.diagnoseCardSpace()
`);
  },
};

// ============================================================================
// WINDOW MOUNT
// ============================================================================

/**
 * Mount the debug API on window.skuilder.pipeline
 */
export function mountPipelineDebugger(): void {
  if (typeof window === 'undefined') return;

  const win = window as any;
  win.skuilder = win.skuilder || {};
  win.skuilder.pipeline = pipelineDebugAPI;
}
