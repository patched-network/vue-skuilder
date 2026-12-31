import { SrsService } from './services/SrsService';
import { EloService } from './services/EloService';
import { ResponseProcessor } from './services/ResponseProcessor';
import { CardHydrationService, HydratedCard } from './services/CardHydrationService';
import { ItemQueue } from './ItemQueue';
import {
  isReview,
  StudyContentSource,
  StudySessionFailedItem,
  StudySessionItem,
  StudySessionNewItem,
  StudySessionReviewItem,
} from '@db/impl/couch';

import { CardRecord, CardHistory, CourseRegistrationDoc, QuestionRecord, isQuestionRecord } from '@db/core';
import { DocType } from '@db/core/types/types-legacy';
import {
  makeStudySessionId,
  newSessionId,
  type SessionEloEvent,
  type SessionStateSnapshot,
  type SessionStateSnapshotProvider,
  type StudySessionDoc,
  type StudySessionRunCard,
  type StudySessionRunCardTrail,
  type StudySessionRunSummary,
} from '@db/core/types/studySession';
import { recordUserOutcome } from '@db/core/orchestration/recording';
import { Loggable } from '@db/util';
import { perfMark, perfMeasure } from '@db/util/perfMarks';
import {
  getCardOrigin,
  WeightedCard,
  getSrsBacklogDebug,
  getStrategyPressureDebug,
  setDebugSessionId,
  drainCapturedRuns,
} from '@db/core/navigators';
import type { PipelineRunReport, RunReportCard } from '@db/core/navigators';
import { ReplanHints } from '@db/core/navigators/generators/types';
import { mergeHints } from '@db/core/navigators/Pipeline';
import type { RegulatorReading } from '@db/core/navigators/regulators';
import { sessionVersions } from '@db/core/versionStamps';
import { SourceMixer, QuotaRoundRobinMixer, SourceBatch } from './SourceMixer';
import { captureMixerRun, mountMixerDebugger } from './MixerDebugger';
import {
  startSessionTracking,
  recordCardPresentation,
  snapshotQueues,
  endSessionTracking,
  clearStaleSessionDebugState,
  mountSessionDebugger,
} from './SessionDebugger';
import {
  registerActiveController,
  type SessionDebugSnapshot,
  type SessionDrawnCardDebug,
  type SessionQueueDebug,
  type SessionQueueItemDebug,
} from './SessionOverlay';

// ReplanHints is defined in generators/types to avoid circular dependencies.
// Re-exported here for backward compatibility.
export type { ReplanHints } from '@db/core/navigators/generators/types';

/**
 * Options for requesting a mid-session replan.
 *
 * All fields are optional — callers can pass just the fields they need.
 * When omitted, defaults match the existing behaviour (full 20-card
 * replace with no hints).
 */
export interface ReplanOptions {
  /** Scoring hints forwarded to the pipeline (boost/exclude/require). */
  hints?: ReplanHints;
  /**
   * Session-durable scoring hints. Unlike `hints` (one-shot, applied to
   * exactly the run this replan triggers), `sessionHints` are stashed on
   * the controller and re-merged into *every* subsequent pipeline run for
   * the remainder of the session — including the bare auto-replans
   * (depletion/quality) that carry no caller hints, and the wedge-breaker.
   *
   * Use for "emphasis that should outlive a single queue rebuild" — e.g.
   * boosting a just-failed concept tag, or a post-lesson concept boost set
   * at session start. Without this, a one-shot `hints` boost evaporates on
   * the next replan and the freshly-rebuilt (replace-mode) queue clobbers
   * whatever it surfaced.
   *
   * Semantics (KISS): setting `sessionHints` *replaces* the prior session
   * hints wholesale (caller beware — no accumulation, no decay). They live
   * until session end or until explicitly overwritten. Normal usage applies
   * a fixed boost, so repeated identical requests are no-ops.
   *
   * Merged with per-run `hints` via the pipeline's `mergeHints` (boosts
   * multiply, require/exclude lists concatenate).
   */
  sessionHints?: ReplanHints;
  /**
   * Like `sessionHints`, but *merged* into the existing session-durable hints
   * (via `mergeHints`) instead of replacing them. Use when emphasis should
   * *accumulate* across replans rather than clobber — e.g. introducing a second
   * concept mid-session must not wipe the first concept's boost, nor any
   * `difficultyBooster`/`conceptBackoff` state on other concepts.
   *
   * Merge semantics (see `mergeHints`): boosts MULTIPLY, require/exclude lists
   * concat-dedup. Re-emphasising the *same* tag therefore compounds — callers
   * boosting a tag they may have already boosted should clamp at the call site.
   *
   * If both `sessionHints` and `mergeSessionHints` are supplied, the replace is
   * applied first, then the merge — but they are normally mutually exclusive.
   */
  mergeSessionHints?: ReplanHints;
  /**
   * Maximum number of new cards to return from the pipeline.
   * Default: 20 (the standard session batch size).
   */
  limit?: number;
  /**
   * How to integrate the new cards into the existing supplyQ.
   * - `'replace'` (default): atomically swap the entire supplyQ.
   * - `'merge'`: insert new cards at the front, keeping existing cards.
   */
  mode?: 'replace' | 'merge';
  /**
   * Guarantee that at least this many cards will be served after the
   * replan, even if the session timer has expired. Prevents intro cards
   * from surfacing at the end of a session with zero follow-up exercise.
   * Decremented on each card draw while active.
   */
  minFollowUpCards?: number;
  /**
   * Human-readable label for debugging / provenance.
   * Appears in console logs and in card provenance entries created
   * by ephemeral hint application.
   */
  label?: string;
}

export interface StudySessionRecord {
  card: {
    course_id: string;
    card_id: string;
    card_elo: number;
    tags: string[];
  };
  item: StudySessionItem;
  records: CardRecord[];
}

import { DataLayerProvider } from '@db/core';
import { logger } from '@db/util/logger';

export type SessionAction =
  | 'dismiss-success'
  | 'dismiss-failed'
  | 'marked-failed'
  | 'dismiss-error';

export interface ResponseResult {
  // Navigation
  nextCardAction: Exclude<SessionAction, 'dismiss-error'> | 'none';
  shouldLoadNextCard: boolean;

  /**
   * When true, the card requested deferred advancement via `deferAdvance`.
   * The record was logged and ELO updated, but navigation was suppressed.
   * StudySession should stash `nextCardAction` and wait for a
   * `ready-to-advance` event from the card before calling `nextCard()`.
   */
  deferred?: boolean;

  // UI Data (let view decide how to render)
  isCorrect: boolean;
  performanceScore?: number; // for shadow color calculation

  // Cleanup
  shouldClearFeedbackShadow: boolean;
}

/**
 * Read-only snapshot of a single processed response, handed to every
 * registered {@link OutcomeObserver} after ELO/SRS have been recorded.
 *
 * Only emitted for question records (non-question dismisses are skipped).
 */
export interface SessionOutcome {
  /** The user's response. Includes `isCorrect`, `performance`, `priorAttemps`. */
  readonly record: QuestionRecord;
  /**
   * The card that was answered, including its `tags` — the primary key an
   * observer matches against (e.g. `gpc:exercise:*`). `card_elo` reflects
   * pre-update state; the ELO write for this response is already in flight.
   */
  readonly card: StudySessionRecord['card'];
  /** The navigation decision produced for this response (read-only). */
  readonly result: Readonly<ResponseResult>;
}

/**
 * The narrow capability surface handed to an {@link OutcomeObserver}. This is
 * the *only* way an observer can affect the session — it cannot touch ELO,
 * the queues, the timer, or mutate the `ResponseResult`. A misbehaving
 * observer degrades to "wrong boost", never "corrupted session".
 */
export interface SessionControls {
  /** Current session-durable hints, or null. For read-modify-write. */
  getSessionHints(): ReplanHints | null;
  /** Replace the session-durable hints wholesale (no decay). */
  setSessionHints(hints: ReplanHints | null): void;
  /**
   * Merge `hints` into the existing session-durable hints via the pipeline's
   * `mergeHints` (boosts multiply, require/exclude lists concat-dedup).
   * Convenience for the common "add a boost on top of what's there" case.
   * Note: multiplicative + no decay — clamp boost factors yourself if a
   * repeatedly-failed tag could compound unboundedly.
   */
  mergeSessionHints(hints: ReplanHints): void;
  /** Request a replan (e.g. `{ mode: 'merge' }` for immediate visibility). */
  requestReplan(opts?: ReplanOptions): Promise<void>;
}

/**
 * A consumer-supplied hook invoked after each question response is processed.
 *
 * Fires on *every* question response (gate inside on `record.isCorrect` /
 * `result.nextCardAction` as needed). Awaited but isolated: a throwing
 * observer is caught and logged, never wedging the session. Keep the
 * synchronous body cheap and `void` any long work (e.g. a triggered replan)
 * so you don't stall navigation.
 *
 * Registered via `StudySessionConfig.outcomeObservers` → constructor options.
 */
export type OutcomeObserver = (
  outcome: SessionOutcome,
  controls: SessionControls
) => void | Promise<void>;

/** Unselected cards persisted per run, after the selected ones. */
const PERSISTED_RUNNERS_UP = 5;

/** 4 significant figures: keeps 6.4e-7 distinguishable from 0 without 17-digit floats. */
function sig4(x: number): number {
  return Number(x.toPrecision(4));
}

function toRunCard(c: RunReportCard): StudySessionRunCard {
  return {
    cardId: c.cardId,
    origin: c.origin,
    ...(c.generator ? { generator: c.generator } : {}),
    ...(c.required ? { required: c.required } : {}),
    // A required card's score is infinite, which JSON can't hold: say so with null.
    score: Number.isFinite(c.finalScore) ? sig4(c.finalScore) : null,
    selected: c.selected,
    ...(c.skillFetch
      ? { skillFetch: { tag: c.skillFetch.tag, pressure: sig4(c.skillFetch.pressure) } }
      : {}),
  };
}

function toRunCardTrail(c: RunReportCard): StudySessionRunCardTrail {
  return {
    ...toRunCard(c),
    trail: c.provenance
      .filter((p) => p.action !== 'passed')
      .map((p) => ({
        strategyName: p.strategyName,
        action: p.action,
        score: sig4(p.score),
        reason: p.reason,
      })),
  };
}

function persistedReading(r: RegulatorReading): RegulatorReading {
  return {
    ...r,
    urgency: sig4(r.urgency),
    multiplier: sig4(r.multiplier),
    inputs: Object.fromEntries(Object.entries(r.inputs).map(([k, v]) => [k, sig4(v)])),
  };
}

/** `run.cards` is selected-then-near-misses, each in score order. */
function persistedRunCards(run: PipelineRunReport): StudySessionRunCard[] {
  const selected = run.cards.filter((c) => c.selected);
  const runnersUp = run.cards.filter((c) => !c.selected).slice(0, PERSISTED_RUNNERS_UP);
  return [...selected, ...runnersUp].map(toRunCard);
}

function persistedUnselectedNew(
  u: NonNullable<PipelineRunReport['unselectedNew']>
): StudySessionRunSummary['unselectedNew'] {
  return {
    ...(u.nextInLine ? { nextInLine: toRunCardTrail(u.nextInLine) } : {}),
    ...(u.topGenerated ? { topGenerated: toRunCardTrail(u.topGenerated) } : {}),
  };
}

interface SessionServices {
  response: ResponseProcessor;
}

export class SessionController<TView = unknown> extends Loggable {
  _className = 'SessionController';

  public services: SessionServices;
  private srsService: SrsService;
  private eloService: EloService;
  private hydrationService: CardHydrationService<TView>;
  private mixer: SourceMixer;
  private dataLayer: DataLayerProvider;
  private courseNameCache: Map<string, string> = new Map();

  /**
   * Default pipeline batch size for new-card planning.
   * Set via constructor options; falls back to 20 when not specified.
   * Individual replans can override via `ReplanOptions.limit`.
   */
  private _defaultBatchLimit: number = 20;

  private sources: StudyContentSource[];
  // dataLayer and getViewComponent now injected into CardHydrationService
  private _sessionRecord: StudySessionRecord[] = [];
  public set sessionRecord(r: StudySessionRecord[]) {
    this._sessionRecord = r;
  }

  // Session card stores
  private _currentCard: HydratedCard<TView> | null = null;

  /**
   * The single supply queue: `new` + `review` items interleaved in pipeline
   * rank order (the mixer's score-ordered, source-interleaved output, with
   * `+INF` required cards floated to the front). Drawn front-to-back; reviews
   * and new compete on one cross-comparable scale rather than being re-mixed
   * by a probability gate. Replaced/re-ranked wholesale on replan. See
   * `docs/decision-single-supply-queue.md`.
   */
  private supplyQ: ItemQueue<StudySessionItem> = new ItemQueue<StudySessionItem>();
  private failedQ: ItemQueue<StudySessionFailedItem> = new ItemQueue<StudySessionFailedItem>();
  // END   Session card stores

  /**
   * Supply draws since the last failed-queue *event* (a failed draw, or a card
   * entering failedQ on failure). Drives the light steady failed-interleave
   * (§7): after this many consecutive supply draws, a pending failed card is
   * drawn so remediation doesn't starve mid-session. Incremented on each supply
   * draw; reset to 0 both when a failed card is drawn AND when one is added to
   * failedQ — the latter gives a just-failed card spacing instead of an instant
   * retry (the counter would otherwise already be ≥ threshold from the preceding
   * supply run).
   */
  private _supplyDrawsSinceFailed: number = 0;

  /**
   * Promise tracking a currently in-progress replan, or null if idle.
   * Used by nextCard() to await completion before drawing from queues.
   */
  private _replanPromise: Promise<void> | null = null;

  /**
   * Reason for the replan currently executing in `_runReplan`, surfaced by the
   * debug overlay's spinner. The caller's `opts.label` when present, else
   * `'(auto)'`. Only meaningful while `_replanPromise` is non-null; cleared
   * when the in-flight chain settles.
   */
  private _activeReplanLabel: string | null = null;

  /**
   * Number of well-indicated supply cards remaining before the queue
   * degrades to poorly-indicated content. Decremented on each supplyQ
   * draw; when it hits 0, a replan is triggered automatically
   * (user state has changed from completing good cards).
   */
  private _wellIndicatedRemaining: number = 0;

  /**
   * When true, suppresses the quality-based auto-replan trigger in
   * nextCard(). Set after a burst replan (small limit) to prevent the
   * auto-replan from clobbering the burst cards before they're consumed.
   * Cleared when the depletion-triggered replan fires (supplyQ exhausted).
   */
  private _suppressQualityReplan: boolean = false;

  /**
   * When > 0, the session timer cannot end the session. Decremented on
   * each nextCard() draw. Set by replans that include `minFollowUpCards`.
   */
  private _minCardsGuarantee: number = 0;

  /**
   * Session-durable scoring hints. Re-merged into every pipeline run for
   * the rest of the session (initial plan + every replan, including bare
   * auto-replans and the wedge-breaker), via `_applyHintsToSources`.
   *
   * Set by `setSessionHints()` (e.g. session-start post-lesson boost) or by
   * any replan carrying `ReplanOptions.sessionHints` (e.g. a just-failed
   * concept boost). Replace semantics, no decay — lives until overwritten
   * or session end. See `ReplanOptions.sessionHints` for rationale.
   *
   * Note: the controller-managed auto-excludes (current card, session
   * record, imminent draw) are intentionally NOT folded in here — those are
   * recomputed per-run in `_runReplan` and would otherwise go stale.
   */
  private _sessionHints: ReplanHints | null = null;

  /**
   * Card IDs that have been *served* (drawn/consumed) this session. Populated
   * at the single consumption choke-point (removeItemFromQueue), so it reflects
   * a draw the instant it happens — earlier than `_sessionRecord`, which only
   * lands once the card is *responded to*.
   *
   * Used to keep already-served cards out of supplyQ on every (re)plan, across
   * ALL origins: a `new` card shown once must never re-enter, and once replans
   * re-pull reviews, an answered/in-flight review must not re-enter the supply
   * before its SRS reschedule clears the due-window (the review-loop guard,
   * decision doc §4). This is the general guard against re-presentation —
   * including the case where a replan in flight captured a now-drawn card (e.g.
   * a +INF require-injected follow-up the depletion prefetch grabbed just before
   * it was drawn). failedQ is separate and controller-owned, so failed cards
   * legitimately recur there without being gated here.
   */
  private _servedCardIds: Set<string> = new Set();

  /**
   * Consumer-supplied hooks invoked after each question response is processed.
   * Seeded from constructor options (threaded from
   * `StudySessionConfig.outcomeObservers`). See {@link OutcomeObserver}.
   */
  private _outcomeObservers: OutcomeObserver[] = [];

  /**
   * Lazily-built, stable capability object handed to observers. Bound to
   * `this`; constructed once so observers can rely on referential identity.
   */
  private _sessionControls: SessionControls | null = null;

  /**
   * Minted at construction so the bootstrap pipeline run in `prepareSession()`
   * can carry it. Stamped onto every CardRecord and pipeline run this session.
   */
  public readonly sessionId: string;

  /** Host-supplied. Without it, no durable session doc is written. */
  private _courseId?: string;
  private _stateSnapshotProvider?: SessionStateSnapshotProvider;

  private _sessionDoc: StudySessionDoc | null = null;

  /**
   * Awaited by the close path — the open write is slow (time-boxed snapshot)
   * and would otherwise land last, leaving a finished session marked `open`.
   */
  private _openDocPromise: Promise<void> | null = null;

  private _runLog: StudySessionRunSummary[] = [];
  private static readonly MAX_LOGGED_RUNS = 100;

  /**
   * Per-response ELO exchanges as they resolve (see `SessionEloEvent`). Fed by
   * the ResponseProcessor's `onEloEvent` sink; flushed to the session doc at
   * close. Bounded so a runaway session can't grow it without limit.
   */
  private _eloLog: SessionEloEvent[] = [];
  private static readonly MAX_LOGGED_ELO_EVENTS = 2000;

  /**
   * The in-flight (or finished) `endSession()`. Set on the first call; every
   * later call returns it, so the several termination paths racing it (and a
   * host that wants to wait for the close) all await the same work.
   */
  private _endPromise: Promise<void> | null = null;

  /** Resolves once the session doc's first close write (status, tally) is stored. */
  private _closeWritten: Promise<void> | null = null;

  private startTime: Date;
  private endTime: Date;
  /** When the clock was paused (epoch ms); null while it runs. */
  private _pausedAt: number | null = null;
  private _secondsRemaining: number;
  public get secondsRemaining(): number {
    return this._secondsRemaining;
  }
  /** True when a card guarantee is active, preventing timer-based session end. */
  public get hasCardGuarantee(): boolean {
    return this._minCardsGuarantee > 0;
  }
  public get report(): string {
    const supplyCount = this.supplyQ.dequeueCount;
    const supplyWord = supplyCount === 1 ? 'card' : 'cards';
    return `${supplyCount} supply ${supplyWord} drawn`;
  }
  public get detailedReport(): string {
    return this.supplyQ.toString + '\n' + this.failedQ.toString;
  }
  // @ts-expect-error NodeJS.Timeout type not available in browser context
  private _intervalHandle: NodeJS.Timeout;

  /**
   * @param sources - Array of content sources to mix for the session
   * @param time - Session duration in seconds
   * @param dataLayer - Data layer provider
   * @param getViewComponent - Function to resolve view components
   * @param mixer - Optional source mixer strategy (defaults to QuotaRoundRobinMixer)
   * @param options - Optional session-level configuration
   * @param options.defaultBatchLimit - Default supply working-set size (default: 20).
   *   Smaller values for newer users cause more frequent replans, keeping plans
   *   aligned with rapidly-changing user state.
   */
  constructor(
    sources: StudyContentSource[],
    time: number,
    dataLayer: DataLayerProvider,
    getViewComponent: (viewId: string) => TView,
    mixer?: SourceMixer,
    options?: {
      defaultBatchLimit?: number;
      outcomeObservers?: OutcomeObserver[];
      /** Omit to run without durable session recording. */
      courseId?: string;
      stateSnapshotProvider?: SessionStateSnapshotProvider;
    }
  ) {
    super();

    this.sessionId = newSessionId();
    setDebugSessionId(this.sessionId);

    this.dataLayer = dataLayer;
    this.mixer = mixer || new QuotaRoundRobinMixer();
    this.srsService = new SrsService(dataLayer.getUserDB());
    this.eloService = new EloService(dataLayer, dataLayer.getUserDB());

    this.hydrationService = new CardHydrationService<TView>(
      getViewComponent,
      (courseId: string) => dataLayer.getCourseDB(courseId),
      () => this._getItemsToHydrate()
    );

    this.services = {
      response: new ResponseProcessor(this.srsService, this.eloService, (event) =>
        this._recordEloEvent(event)
      ),
    };

    this.sources = sources;
    for (const source of sources) {
      source.setSessionId?.(this.sessionId);
    }
    this.startTime = new Date();
    this._secondsRemaining = time;
    this.endTime = new Date(this.startTime.valueOf() + 1000 * this._secondsRemaining);

    if (options?.defaultBatchLimit !== undefined) {
      this._defaultBatchLimit = options.defaultBatchLimit;
    }
    if (options?.outcomeObservers?.length) {
      this._outcomeObservers = [...options.outcomeObservers];
    }
    this._courseId = options?.courseId;
    this._stateSnapshotProvider = options?.stateSnapshotProvider;

    this.log(`Session constructed:
    sessionId: ${this.sessionId}
    startTime: ${this.startTime}
    endTime: ${this.endTime}
    defaultBatchLimit: ${this._defaultBatchLimit}`);

    // Expose this (now the most-recently-constructed) controller to the debug
    // overlay (window.skuilder.session.dbgOverlay()). A new session overwrites
    // the prior handle; no-op overhead when the overlay is never opened.
    registerActiveController(this);
    // The console tools, window.skuilder.session and .mixer. Mounted here, not
    // on import, so pages that never start a session don't bundle them.
    mountSessionDebugger();
    mountMixerDebugger();
  }

  private tick() {
    this._secondsRemaining = Math.floor((this.endTime.valueOf() - (this._pausedAt ?? Date.now())) / 1000);
    // this.log(this.secondsRemaining);

    if (this._secondsRemaining <= 0) {
      clearInterval(this._intervalHandle);
    }
  }

  /**
   * Returns a rough, erring toward conservative, guess at
   * the amount of time the failed cards queue will require
   * to clean up.
   *
   * (seconds)
   */
  private estimateCleanupTime(): number {
    let time: number = 0;
    for (let i = 0; i < this.failedQ.length; i++) {
      const c = this.failedQ.peek(i);
      // this.log(`Failed card ${c.qualifiedID} found`)

      const record = this._sessionRecord.find((r) => r.item.cardID === c.cardID);
      let cardTime = 0;

      if (record) {
        // this.log(`Card Record Found...`);
        for (let j = 0; j < record.records.length; j++) {
          cardTime += record.records[j].timeSpent;
        }
        cardTime = cardTime / record.records.length;
        time += cardTime;
      }
    }

    const ret: number = time / 1000;
    this.log(`Failed card cleanup estimate: ${Math.round(ret)}`);
    return ret;
  }

  public async prepareSession() {
    // All content sources must implement getWeightedCards()
    if (this.sources.some((s) => typeof s.getWeightedCards !== 'function')) {
      throw new Error(
        '[SessionController] All content sources must implement getWeightedCards().'
      );
    }

    // Clear the previous session's debug state before this session's
    // bootstrap pipeline run fires, so that run's own report isn't wiped out.
    clearStaleSessionDebugState();

    perfMark('sk:session-prepare-start');
    const wellIndicated = await this.getWeightedContent();
    this._recordRuns('bootstrap');
    this._wellIndicatedRemaining = wellIndicated;
    if (wellIndicated >= 0 && wellIndicated < SessionController.MIN_WELL_INDICATED) {
      this.log(
        `[Init] Only ${wellIndicated}/${SessionController.MIN_WELL_INDICATED} well-indicated cards in initial load`
      );
    }
    await this.hydrationService.ensureHydratedCards();
    perfMark('sk:session-prepared');
    perfMeasure('sk:session-prepare', 'sk:session-prepare-start', 'sk:session-prepared');

    // Start session tracking for debugging
    startSessionTracking(this.sessionId, this.supplyQ.length, this.failedQ.length);

    // Not awaited — a session must never block on an analytics write.
    this._openDocPromise = this._openSessionDoc();

    this._intervalHandle = setInterval(() => {
      this.tick();
    }, 1000);
  }

  /** Label the runs the last plan produced. The pipeline can't know the why. */
  private _recordRuns(label: string, mode?: string): void {
    for (const run of drainCapturedRuns()) {
      if (this._runLog.length >= SessionController.MAX_LOGGED_RUNS) break;
      this._runLog.push({
        runId: run.runId,
        at: run.timestamp.toISOString(),
        label,
        ...(mode ? { mode } : {}),
        generatedCount: run.generatedCount,
        finalCount: run.finalCount,
        reviewsSelected: run.reviewsSelected,
        newSelected: run.newSelected,
        // Compact detail projected off the full report so a persisted run is
        // self-explanatory once the in-memory ring buffer has rolled over.
        // Per-card provenance is the dominant cost, so it's kept only for the
        // (at most two) `unselectedNew` cards, and only its score-changing
        // entries. Everything else is ids and scores.
        ...(typeof run.userElo === 'number' ? { userElo: run.userElo } : {}),
        ...(run.generators ? { generators: run.generators } : {}),
        ...(run.filters ? { filters: run.filters } : {}),
        ...(run.hints ? { hints: run.hints } : {}),
        ...(run.discardedTail ? { discardedTail: run.discardedTail } : {}),
        cards: persistedRunCards(run),
        ...(run.unselectedNew ? { unselectedNew: persistedUnselectedNew(run.unselectedNew) } : {}),
        ...(run.regulators ? { regulators: run.regulators.map(persistedReading) } : {}),
        ...(run.versions ? { versions: run.versions } : {}),
      });
    }
  }

  /** Time-boxed and isolated — a bad provider degrades the record, not the session. */
  private async _captureState(
    phase: 'start' | 'end'
  ): Promise<SessionStateSnapshot | undefined> {
    if (!this._stateSnapshotProvider) return undefined;
    const TIMEOUT_MS = 3000;
    try {
      return await Promise.race([
        Promise.resolve(this._stateSnapshotProvider(phase)),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), TIMEOUT_MS)),
      ]);
    } catch (e) {
      this.log(`[Session] state snapshot (${phase}) failed: ${e}`);
      return undefined;
    }
  }

  /** Writing at open is what makes an unclosed session visible at all. */
  private async _openSessionDoc(): Promise<void> {
    if (!this._courseId) return;
    try {
      const user = this.dataLayer.getUserDB();
      const doc: StudySessionDoc = {
        _id: makeStudySessionId(this._courseId, user.getUsername(), this.sessionId),
        docType: DocType.STUDY_SESSION,
        sessionId: this.sessionId,
        courseId: this._courseId,
        userId: user.getUsername(),
        startTime: this.startTime.toISOString(),
        status: 'open',
        plannedSeconds: Math.round((this.endTime.valueOf() - this.startTime.valueOf()) / 1000),
        config: {
          defaultBatchLimit: this._defaultBatchLimit,
          sourceCount: this.sources.length,
          initHints: this._sessionHints,
        },
        versions: sessionVersions(),
        initialQueues: { supplyQ: this.supplyQ.length, failedQ: this.failedQ.length },
        runs: [...this._runLog],
        stateAtStart: await this._captureState('start'),
      };
      this._sessionDoc = doc;
      await user.putStudySession(doc);
      this.log(`[Session] Opened session record ${doc._id}`);
    } catch (e) {
      logger.warn(`[SessionController] Failed to open session record: ${e}`);
    }
  }

  /**
   * Request a mid-session replan. Re-runs the pipeline with current user state
   * and atomically replaces (or merges into) the supplyQ contents. Safe to call
   * at any time during a session.
   *
   * Concurrency policy:
   * - Two unhinted auto-replans never run in parallel; the second coalesces
   *   into the first (returns the same promise).
   * - A hint-bearing replan that arrives while another replan is in flight
   *   is queued to run **after** the in-flight one rather than dropped.
   *   This preserves caller intent (label, requireCards, excludeTags,
   *   limit, minFollowUpCards) instead of silently discarding it. Without
   *   queueing, a background auto-replan that started just before a
   *   completion-triggered replan would clobber the queue with unhinted
   *   results (e.g. surfacing another gpc-intro card right after one
   *   completed, skipping the prescribed `c-wst-*` follow-up).
   *
   * Re-pulls and re-ranks the whole supply (including reviews); does NOT affect
   * failedQ (controller-owned remediation).
   *
   * If nextCard() is called while a replan is in flight, it will automatically
   * await the replan before drawing from queues, ensuring the user always sees
   * cards scored against their latest state.
   *
   * Typical trigger: application-level code (e.g. after a GPC intro completion)
   * calls this to ensure newly-unlocked content appears in the session.
   */
  public async requestReplan(options?: ReplanOptions | ReplanHints): Promise<void> {
    // Normalise: bare hints object (legacy callers) → ReplanOptions wrapper
    const opts = this.normalizeReplanOptions(options);

    const hasIntent = this._replanHasIntent(opts);

    if (this._replanPromise) {
      if (!hasIntent) {
        this.log('Replan already in progress, coalescing unhinted auto-replan');
        return this._replanPromise;
      }

      // Queue the hint-bearing replan behind the in-flight one rather than
      // dropping its hints. See class comment above for rationale.
      const labelTag = opts.label ? ` [${opts.label}]` : '';
      this.log(
        `Replan in progress; queueing hint-bearing replan${labelTag} behind in-flight run`
      );
      const inflight = this._replanPromise;
      const queued: Promise<void> = inflight
        // Swallow errors in the upstream replan so the downstream still runs
        // (the user's intent is independent of whether the prior run succeeded).
        .catch(() => undefined)
        .then(() => this._runReplan(opts));

      // Compare against the promise we actually store. `.finally()` returns a
      // NEW promise, so guarding on `=== queued` (the pre-finally promise) never
      // matches and would leak _replanPromise. `tracked` is read only inside the
      // async callback (after init), so the self-reference is safe.
      const tracked: Promise<void> = queued.finally(() => {
        if (this._replanPromise === tracked) {
          this._replanPromise = null;
          this._activeReplanLabel = null;
        }
      });
      this._replanPromise = tracked;

      return queued;
    }

    const run = this._runReplan(opts);
    // Compare against the wrapped promise we store, not `run` — `.finally()`
    // returns a new promise, so `=== run` never matches and _replanPromise
    // would never clear (perpetual "replan in progress"). Safe self-reference:
    // `tracked` is read only in the async callback, after initialization.
    const tracked: Promise<void> = run.finally(() => {
      if (this._replanPromise === tracked) {
        this._replanPromise = null;
        this._activeReplanLabel = null;
      }
    });
    this._replanPromise = tracked;

    await run;
  }

  /**
   * True when a requestReplan call carries caller intent that must not be
   * silently dropped. Bare unhinted auto-replans (depletion / quality
   * triggers in nextCard) return false and may coalesce.
   */
  private _replanHasIntent(opts: ReplanOptions): boolean {
    // NOTE: `label` is intentionally NOT an intent signal. It is observability-
    // only metadata (debug overlay spinner, log tags, Pipeline strategy names),
    // so labelling a replan must never change scheduling. Intent is strictly
    // "does this replan carry scheduling-relevant options". This lets the
    // unlabeled-but-named auto-replans (auto:depletion / auto:quality) keep
    // coalescing while still showing a reason in the overlay.
    if (opts.limit !== undefined) return true;
    if (opts.minFollowUpCards !== undefined) return true;
    if (opts.mode && opts.mode !== 'replace') return true;
    if (opts.hints && Object.keys(opts.hints).length > 0) return true;
    if (opts.sessionHints !== undefined) return true;
    if (opts.mergeSessionHints !== undefined) return true;
    return false;
  }

  /**
   * Body of a single replan: populate auto-excludes, stash hints on
   * sources, log, then run the pipeline. Extracted so it can be invoked
   * either immediately (no in-flight replan) or queued (chained after
   * the in-flight one resolves).
   *
   * IMPORTANT: hint stash and the queue-state snapshot used to build
   * excludeCards happen at *invocation* time, not at *queue* time. For a
   * queued replan that means excludes reflect the state after the prior
   * replan landed — which is what we want, since the prior replan's
   * supplyQ.peek(0) is the imminent draw we need to exclude.
   */
  private async _runReplan(opts: ReplanOptions): Promise<void> {
    // Surface the executing replan's reason to the debug overlay spinner.
    // `label` is observability-only (see _replanHasIntent); '(auto)' covers any
    // unlabeled path.
    this._activeReplanLabel = opts.label ?? '(auto)';

    // Exclude all cards already presented this session. The pipeline may
    // not yet see their encounter records (async writes), so without this
    // they can re-enter supplyQ via replaceAll and cause duplicates.
    //
    // Also exclude supplyQ.peek(0): the imminent draw. When a replan fires
    // from inside nextCard() (auto depletion/quality trigger) or as a
    // deferred post-submit replan, the next-up card is about to become
    // _currentCard but isn't yet, and hasn't yet landed in _sessionRecord.
    // Without this, the just-drawn card can be re-seated at the head of
    // the replaced supplyQ and shown twice in a row — most visible in early
    // sessions where state is sparse and triggers fire aggressively.
    // Only the head is excluded; deeper supplyQ entries are still fair game
    // for the new plan (they aren't at risk of double-display since the
    // old queue is replaced atomically and only its head gets drawn).
    if (!opts.hints) opts.hints = {};
    const hints = opts.hints;
    const excludeSet = new Set(hints.excludeCards ?? []);

    if (this._currentCard?.item.cardID) {
      excludeSet.add(this._currentCard.item.cardID);
    }
    for (const rec of this._sessionRecord) {
      excludeSet.add(rec.card.card_id);
    }
    if (this.supplyQ.length > 0) {
      excludeSet.add(this.supplyQ.peek(0).cardID);
    }

    hints.excludeCards = [...excludeSet];

    // Replace session-durable hints if this replan carries them. KISS:
    // wholesale replace, no accumulation/decay (see ReplanOptions.sessionHints).
    if (opts.sessionHints !== undefined) {
      this._sessionHints = opts.sessionHints;
      this.log(
        `[Replan] Session hints ${opts.sessionHints ? 'set' : 'cleared'}: ` +
        `${JSON.stringify(opts.sessionHints)}`
      );
    }

    // Additive emphasis: merge (don't clobber) into durable hints. Lets a new
    // concept's boost accumulate on top of prior concepts' boosts and any
    // observer-managed boost/decay state. Boosts multiply, lists concat-dedup.
    if (opts.mergeSessionHints !== undefined) {
      this._sessionHints = mergeHints([this._sessionHints, opts.mergeSessionHints]) ?? null;
      this.log(`[Replan] Session hints merged: ${JSON.stringify(this._sessionHints)}`);
    }

    // Forward hints to all sources (CourseDB stashes them, Pipeline consumes
    // them). The one-shot `opts.hints` are merged with the durable
    // `_sessionHints` so session emphasis survives this and every later run.
    this._applyHintsToSources(opts.hints, opts.label);

    const labelTag = opts.label ? ` [${opts.label}]` : '';
    this.log(
      `Mid-session replan requested${labelTag}` +
      ` (limit: ${opts.limit ?? 'default'}, mode: ${opts.mode ?? 'replace'}` +
      `${opts.hints ? ', with hints' : ''})`
    );
    // Update card guarantee if requested
    if (opts.minFollowUpCards !== undefined && opts.minFollowUpCards > 0) {
      this._minCardsGuarantee = Math.max(this._minCardsGuarantee, opts.minFollowUpCards);
      this.log(`[Replan] Card guarantee set to ${this._minCardsGuarantee}`);
    }

    // [perf] parked 2026-05 (pipeline-docs-workup) — uncomment to re-measure
    // const tReplan0 = performance.now();
    await this._executeReplan(opts);
    // logger.info(
    //   `[perf][SessionController] replan${labelTag} (limit=${opts.limit ?? 'default'}, ` +
    //     `mode=${opts.mode ?? 'replace'}) took ${(performance.now() - tReplan0).toFixed(0)}ms`
    // );
  }

  /**
   * Set the session-durable scoring hints (replace semantics, no decay).
   *
   * Unlike a one-shot replan hint, these are re-merged into every pipeline
   * run for the rest of the session — including the initial plan when set
   * before `prepareSession()`, every replan, the bare auto-replans, and the
   * wedge-breaker. Pass `null` to clear.
   *
   * Typical callers:
   * - `StudySession` at session start, threading `StudySessionConfig.initHints`
   *   (e.g. a post-lesson concept boost) — so the boost outlives the first
   *   queue rebuild instead of being clobbered by the first auto-replan.
   * - A consumer view on a failure, boosting the just-failed concept tag.
   *
   * Does not itself trigger a replan; the next plan/replan picks it up.
   */
  public setSessionHints(hints: ReplanHints | null): void {
    this._sessionHints = hints;
    this.log(`Session hints ${hints ? 'set' : 'cleared'}: ${JSON.stringify(hints)}`);
  }

  /**
   * Read the current session-durable hints (for read-modify-write callers,
   * e.g. an outcome observer that clamps a compounding boost).
   */
  public getSessionHints(): ReplanHints | null {
    return this._sessionHints;
  }

  /**
   * Live state snapshot for the debug overlay (window.skuilder.session
   * .dbgOverlay()). Reads directly from the private queues and hints, so it
   * always reflects the current moment — unlike the passive SessionDebugger
   * snapshots, which only capture what was explicitly pushed to them.
   */
  public getDebugSnapshot(): SessionDebugSnapshot {
    const describe = <T extends StudySessionItem>(q: ItemQueue<T>): SessionQueueDebug => {
      const cards: SessionQueueItemDebug[] = [];
      for (let i = 0; i < q.length; i++) {
        const item = q.peek(i);
        cards.push({
          cardID: item.cardID,
          status: item.status,
          origin: isReview(item) ? 'review' : 'new',
          score: item.score,
        });
      }
      return { length: q.length, dequeueCount: q.dequeueCount, cards };
    };
    const drawnCards: SessionDrawnCardDebug[] = this._sessionRecord.map((r) => {
      return {
        cardID: r.item.cardID,
        status: r.item.status,
        attempts: r.records.length,
        outcomes: r.records.map((rec) => (isQuestionRecord(rec) ? rec.isCorrect : null)),
        timeSpentMs: r.records.reduce((sum, rec) => sum + rec.timeSpent, 0),
      };
    });
    return {
      sessionId: this.sessionId,
      secondsRemaining: this.secondsRemaining,
      hasCardGuarantee: this.hasCardGuarantee,
      minCardsGuarantee: this._minCardsGuarantee,
      wellIndicatedRemaining: this._wellIndicatedRemaining,
      currentCard: this._currentCard?.item.cardID ?? null,
      sessionHints: this._sessionHints,
      replanActive: this._replanPromise !== null,
      replanLabel: this._activeReplanLabel,
      supplyQ: describe(this.supplyQ),
      failedQ: describe(this.failedQ),
      reviewBacklog: getSrsBacklogDebug(),
      strategyPressure: getStrategyPressureDebug(),
      drawnCards,
    };
  }

  /**
   * Merge `hints` into the durable session hints via the pipeline's
   * `mergeHints` (boosts multiply, require/exclude lists concat-dedup).
   * Convenience over get-then-set for the common additive case. Note the
   * multiplicative, no-decay semantics — clamp boost factors at the call
   * site if a repeatedly-emphasised tag could compound unboundedly.
   */
  public mergeSessionHints(hints: ReplanHints): void {
    this._sessionHints = mergeHints([this._sessionHints, hints]) ?? null;
    this.log(`Session hints merged: ${JSON.stringify(this._sessionHints)}`);
  }

  /**
   * Merge the durable `_sessionHints` with this run's one-shot hints and
   * push the result to every source for consumption on the next pipeline
   * run. Centralised so the initial plan and all replan paths apply session
   * emphasis identically. No-op when there are no hints of either kind.
   */
  private _applyHintsToSources(oneShot?: ReplanHints, label?: string): void {
    // Thread the provenance label into the one-shot layer; mergeHints will
    // fold it into the combined `_label`.
    const oneShotWithLabel: ReplanHints | undefined =
      oneShot && label ? { ...oneShot, _label: label } : oneShot;

    const merged = mergeHints([this._sessionHints, oneShotWithLabel]);
    if (!merged) return;

    for (const source of this.sources) {
      source.setEphemeralHints?.(merged);
    }
  }

  /**
   * Build (once) the stable capability object handed to outcome observers.
   * Methods are bound to `this`; the object identity is stable across calls
   * so observers may key off it.
   */
  private _getSessionControls(): SessionControls {
    if (!this._sessionControls) {
      this._sessionControls = {
        getSessionHints: () => this.getSessionHints(),
        setSessionHints: (h) => this.setSessionHints(h),
        mergeSessionHints: (h) => this.mergeSessionHints(h),
        requestReplan: (opts) => this.requestReplan(opts),
      };
    }
    return this._sessionControls;
  }

  /**
   * Notify registered outcome observers about a processed response.
   *
   * Only question records are surfaced (non-question dismisses are skipped).
   * Observers run after ELO/SRS are recorded and before navigation. Each is
   * awaited but isolated in try/catch — a throwing observer is logged and
   * skipped, never wedging the session. Keep observers cheap and `void` any
   * long work (e.g. a triggered replan) to avoid stalling the draw.
   */
  /**
   * Append a resolved ELO exchange to the in-memory log. Fires async (the ELO
   * update is non-blocking), so an event can land after the response that
   * produced it has returned — but well before close, which is when the log is
   * persisted. Bounded to avoid unbounded growth.
   */
  private _recordEloEvent(event: SessionEloEvent): void {
    if (this._eloLog.length >= SessionController.MAX_LOGGED_ELO_EVENTS) return;
    this._eloLog.push(event);
  }

  private async _notifyOutcomeObservers(
    record: CardRecord,
    currentCard: StudySessionRecord,
    result: ResponseResult
  ): Promise<void> {
    if (this._outcomeObservers.length === 0) return;
    if (!isQuestionRecord(record)) return;

    const outcome: SessionOutcome = {
      record,
      card: currentCard.card,
      result,
    };
    const controls = this._getSessionControls();

    for (const observer of this._outcomeObservers) {
      try {
        await observer(outcome, controls);
      } catch (e) {
        this.error('[OutcomeObserver] observer threw; ignoring', e);
      }
    }
  }

  /**
   * Run a replan, bypassing requestReplan()'s coalesce logic.
   *
   * Use this when correctness depends on a *fresh* pipeline run, not on
   * the existence of *some* in-flight replan. Specifically: the
   * wedge-breaker path in nextCard(), where coalescing into a previous
   * run that we now know produced insufficient content would re-create
   * the bug we're trying to prevent.
   *
   * Still tracks _replanPromise like requestReplan() does so concurrent
   * observers (auto-trigger guards in nextCard()) see consistent state.
   */
  private async _replanUncoalesced(opts: ReplanOptions): Promise<void> {
    const run = this._runReplan(opts);
    // See requestReplan: guard against the wrapped promise we store, not `run`.
    const tracked: Promise<void> = run.finally(() => {
      if (this._replanPromise === tracked) {
        this._replanPromise = null;
        this._activeReplanLabel = null;
      }
    });
    this._replanPromise = tracked;
    await run;
  }

  /**
   * Normalise the requestReplan argument. Accepts either a ReplanOptions
   * object (new API) or a plain Record<string, unknown> (legacy callers
   * that passed hints directly). Distinguishes the two by checking for
   * the presence of ReplanOptions-specific keys.
   */
  private normalizeReplanOptions(
    input?: ReplanOptions | ReplanHints
  ): ReplanOptions {
    if (!input) return {};

    // If the input has any ReplanOptions-specific key, treat it as ReplanOptions
    const replanKeys = ['hints', 'sessionHints', 'limit', 'mode', 'label', 'minFollowUpCards'];
    const inputKeys = Object.keys(input);
    if (inputKeys.some((k) => replanKeys.includes(k))) {
      return input as ReplanOptions;
    }

    // Otherwise treat as legacy bare-hints object
    return { hints: input as ReplanHints };
  }

  /** Minimum well-indicated cards before an additive retry is attempted */
  private static readonly MIN_WELL_INDICATED = 5;

  /**
   * Score threshold for considering a card "well-indicated."
   * Cards below this score are treated as fallback filler — present only
   * because no strategy hard-removed them, but likely penalized by one
   * or more filters. Strategy-agnostic: the SessionController doesn't
   * know or care which strategy assigned the score.
   */
  private static readonly WELL_INDICATED_SCORE = 0.10;

  /**
   * supplyQ length at or below which the opportunistic depletion-prefetch
   * fires. Sets the lead time available for the background replan to land
   * before the user actually empties the queue and falls into the
   * (synchronous) wedge-breaker path.
   *
   * Set to a small absolute value (not a fraction of batch limit) because
   * pipeline latency is roughly fixed regardless of batch size — what
   * matters is "how many cards of user-pace do we have left." 3 cards
   * × ~3-5s/card = ~10-15s of lead time, comfortably exceeding typical
   * pipeline latency.
   */
  private static readonly DEPLETION_PREFETCH_THRESHOLD = 3;

  /**
   * Internal replan execution. Runs the pipeline, rebuilds the supplyQ,
   * atomically swaps it in, and triggers hydration for the new contents.
   *
   * If the initial replan produces fewer than MIN_WELL_INDICATED cards that
   * pass all hierarchy filters, one additive retry is attempted — merging
   * any new high-quality candidates into the front of the queue.
   */
  private async _executeReplan(opts: ReplanOptions = {}): Promise<void> {
    const limit = opts.limit;
    const mode = opts.mode ?? 'replace';

    const wellIndicated = await this.getWeightedContent({
      replan: true,
      additive: mode === 'merge',
      limit,
    });
    this._recordRuns(opts.label ?? '(auto)', mode);
    this._wellIndicatedRemaining = wellIndicated;

    // Burst replan: suppress quality-based auto-replan so the background
    // replan doesn't clobber the small hinted queue before it's consumed.
    // The depletion trigger (supplyQ empty) takes over instead.
    if (limit !== undefined && limit < this._defaultBatchLimit) {
      this._suppressQualityReplan = true;
      this.log(`[Replan] Burst mode (limit=${limit}): suppressing quality-based auto-replan`);
    } else {
      // Normal or auto-replan — clear the burst suppression flag
      this._suppressQualityReplan = false;
    }

    if (wellIndicated >= 0 && wellIndicated < SessionController.MIN_WELL_INDICATED) {
      this.log(
        `[Replan] Only ${wellIndicated}/${SessionController.MIN_WELL_INDICATED} well-indicated cards after replan`
      );
    }

    await this.hydrationService.ensureHydratedCards();
    const labelTag = opts.label ? ` [${opts.label}]` : '';
    this.log(`Replan complete${labelTag}: supplyQ now has ${this.supplyQ.length} cards (mode=${mode})`);

    // Snapshot queue state for debugging
    snapshotQueues(this.supplyQ.length, this.failedQ.length);
  }

  public addTime(seconds: number) {
    this.endTime = new Date(this.endTime.valueOf() + 1000 * seconds);
  }

  /** Stop the session clock, e.g. while the learner is in another window. Idempotent. */
  public pauseClock() {
    this._pausedAt ??= Date.now();
  }

  /** Restart a paused clock with the time it had left. Idempotent. */
  public resumeClock() {
    if (this._pausedAt === null) return;
    this.endTime = new Date(this.endTime.valueOf() + Date.now() - this._pausedAt);
    this._pausedAt = null;
  }

  public get failedCount(): number {
    return this.failedQ.length;
  }

  public toString() {
    return `Session: ${this.supplyQ.length} supply, ${this.failedQ.length} failed`;
  }
  public reportString() {
    return `${this.supplyQ.dequeueCount} supply, ${this.failedQ.dequeueCount} failed`;
  }

  /**
   * Returns debug information about the current session state.
   * Used by SessionControllerDebug component for runtime inspection.
   */
  public getDebugInfo() {
    // Check if sources support weighted cards
    const supportsWeightedCards = this.sources.some(
      (s) => typeof s.getWeightedCards === 'function'
    );

    const extractQueueItems = (queue: ItemQueue<any>, limit: number = 10) => {
      const items = [];
      for (let i = 0; i < Math.min(queue.length, limit); i++) {
        const item = queue.peek(i);
        items.push({
          courseID: item.courseID || 'unknown',
          cardID: item.cardID || 'unknown',
          status: item.status || 'unknown',
          score: item.score,
        });
      }
      return items;
    };

    return {
      api: {
        mode: supportsWeightedCards ? 'weighted' : 'legacy',
        description: supportsWeightedCards
          ? 'Using getWeightedCards() API with scored candidates'
          : 'ERROR: getWeightedCards() not a function.',
      },
      supplyQueue: {
        length: this.supplyQ.length,
        dequeueCount: this.supplyQ.dequeueCount,
        items: extractQueueItems(this.supplyQ),
      },
      failedQueue: {
        length: this.failedQ.length,
        dequeueCount: this.failedQ.dequeueCount,
        items: extractQueueItems(this.failedQ),
      },
      hydratedCache: {
        count: this.hydrationService.hydratedCount,
        cardIds: this.hydrationService.getHydratedCardIds(),
      },
      replan: {
        inProgress: this._replanPromise !== null,
        suppressQualityReplan: this._suppressQualityReplan,
        defaultBatchLimit: this._defaultBatchLimit,
        minCardsGuarantee: this._minCardsGuarantee,
      },
    };
  }

  /**
   * Fetch weighted content from all sources, mix across sources, and populate
   * the single supply queue in pipeline rank order.
   *
   * Reviews and new cards compete on one cross-comparable scale (SRS 0.5–1.0
   * w/ backlog pressure vs ELO 0.0–1.0) — there is no origin split and no
   * second mixer. The working set is `supplyLimit` cards (the top of the mixed
   * ranking, plus any `+INF` required cards floated to the front); replans
   * re-pull and re-rank the whole supply, so a heavy review backlog surfaces as
   * a refreshed top-ranked working set rather than a frozen 200-card snapshot.
   *
   * @param options.replan - If true, this is a mid-session replan rather than
   *   initial session setup. Atomically replaces supplyQ contents and treats
   *   empty results as non-fatal.
   * @param options.additive - If true (replan only), merge high-quality
   *   candidates into the front of the existing supplyQ instead of replacing it.
   * @returns Number of "well-indicated" cards (passed all hierarchy filters)
   *   in the new content. Returns -1 if no content was loaded.
   */
  private async getWeightedContent(options?: {
    replan?: boolean;
    additive?: boolean;
    limit?: number;
  }): Promise<number> {
    // const tGwc0 = performance.now(); // [perf] parked
    const replan = options?.replan ?? false;
    const additive = options?.additive ?? false;
    const supplyLimit = options?.limit ?? this._defaultBatchLimit;
    // Single working set: fetch the top `supplyLimit` from each source and let
    // the mixer interleave them. Reviews and new are ranked together, so there
    // is no separate review budget to inflate for (cf. the old dual-budget
    // fetch that over-fetched to fill a frozen review cap).
    const fetchLimit = supplyLimit;

    // Initial plan: push session-durable hints to sources so the very first
    // pipeline run reflects them (e.g. a post-lesson boost). Replans push
    // their own session+one-shot merge via _runReplan before reaching here,
    // so we must NOT re-apply here or we'd drop their per-run excludeCards.
    if (!replan) {
      this._applyHintsToSources();
    }

    // Collect batches from each source
    const batches: SourceBatch[] = [];

    for (let i = 0; i < this.sources.length; i++) {
      const source = this.sources[i];
      try {
        // Fetch weighted cards for mixing
        const weighted = (await source.getWeightedCards!(fetchLimit)).cards;

        batches.push({
          sourceIndex: i,
          weighted,
        });
      } catch (error) {
        this.error(`Failed to get content from source ${i}:`, error);
        // Re-throw if this is the only source - we can't proceed without any content.
        // Initial load only: a replan falls through to the non-fatal
        // `batches.length === 0` path below and keeps the existing queue.
        // Throwing there would escape nextCard() (via the wedge-breaker) and
        // strand the host mid-session with neither a card nor a null.
        if (this.sources.length === 1 && !replan) {
          throw new Error(`Cannot start session: failed to load content from source ${i}`);
        }
      }
    }

    // const tSources = performance.now(); // [perf] parked

    // Verify we got content from at least one source
    if (batches.length === 0) {
      if (replan) {
        // Replan finding no content is non-fatal — old queue remains
        this.log('Replan: no content from any source, keeping existing supplyQ');
        return -1;
      }
      throw new Error(
        `Cannot start session: failed to load content from all ${this.sources.length} source(s). ` +
          `Check logs for details.`
      );
    }

    // Mix weighted cards across sources using configured strategy
    const mixedWeighted = this.mixer.mix(batches, fetchLimit * this.sources.length);
    // const tMixed = performance.now(); // [perf] parked

    // Capture mixer run for debugging - fetch course names
    const sourceIds = batches.map((b) => {
      const firstCard = b.weighted[0];
      return firstCard?.courseId || `source-${b.sourceIndex}`;
    });
    // Populate course name cache (one-time fetch, reused by SessionDebugger)
    await Promise.all(
      sourceIds.map(async (id) => {
        if (!this.courseNameCache.has(id)) {
          try {
            const config = await this.dataLayer.getCoursesDB().getCourseConfig(id);
            this.courseNameCache.set(id, config.name);
          } catch {
            // leave unmapped
          }
        }
      })
    );
    const sourceNames = sourceIds.map((id) => this.courseNameCache.get(id));
    const quotaPerSource =
      this.mixer instanceof QuotaRoundRobinMixer ? Math.ceil((fetchLimit * this.sources.length) / batches.length) : undefined;
    captureMixerRun(
      this.mixer.constructor.name,
      batches,
      sourceIds,
      sourceNames,
      fetchLimit * this.sources.length,
      quotaPerSource,
      mixedWeighted
    );

    // Single supply working set — no origin split. Reviews and new compete on
    // one rank. Drop already-served cards across ALL origins: a `new` card
    // shown once must never recur, and once replans re-pull reviews, an
    // answered/in-flight review must not re-enter the supply before its SRS
    // reschedule clears the due-window (the review-loop guard, decision doc §4).
    // failedQ is separate, so this never blocks legitimate failed re-presentation.
    const candidates = mixedWeighted.filter((w) => !this._servedCardIds.has(w.cardId));

    // `+INF` is the hard "include at all costs" sentinel applied by require*
    // injection (see Pipeline.applyRequirement). Float these mandatory cards to
    // the front and exempt them from the supplyLimit slice, so neither the
    // mixer's source-shuffle/round-robin nor the cap can bury or drop a required
    // card. This preserves rank-respect through the mixer — it is NOT a per-item
    // "mandatory" flag (the supplyQ is drawn front-to-back, and the timer guards
    // honour `_minCardsGuarantee`, so a required follow-up is served on its own
    // merits; see decision doc §3). The set is also handed to mergeToFront so an
    // already-queued required card gets re-fronted rather than leapfrogged.
    const mandatoryWeighted = candidates.filter((w) => w.score === Number.POSITIVE_INFINITY);
    const optionalWeighted = candidates.filter((w) => w.score !== Number.POSITIVE_INFINITY);
    const supplyWeighted = [
      ...mandatoryWeighted,
      ...optionalWeighted.slice(0, Math.max(0, supplyLimit - mandatoryWeighted.length)),
    ];
    const mandatoryIds = new Set(mandatoryWeighted.map((w) => w.cardId));

    // Count well-indicated cards by final score. Cards above the threshold
    // are genuinely appropriate content; cards below are fallback filler
    // that survived only because no strategy hard-removed them.
    const wellIndicated = supplyWeighted.filter(
      (w) => w.score >= SessionController.WELL_INDICATED_SCORE
    ).length;

    // Build heterogeneous supply items in rank order (review items carry
    // reviewID; score is carried for the debug overlay).
    let report = replan ? 'Replan content:\n' : 'Mixed content session created with:\n';
    const supplyItems: StudySessionItem[] = supplyWeighted.map((w) => {
      const origin = getCardOrigin(w);
      const scoreStr = Number.isFinite(w.score) ? w.score.toFixed(2) : '+INF';
      report += `${origin === 'review' ? 'Review' : 'New'}: ${w.courseId}::${w.cardId} (score: ${scoreStr})\n`;
      return this._buildSupplyItem(w, origin);
    });

    if (additive) {
      // Additive replan: merge candidates into front of existing queue.
      // Pass mandatory (+INF) ids so an already-queued required card is pulled
      // back to the front instead of being buried by fresh non-required cards.
      const added = this.supplyQ.mergeToFront(supplyItems, (item) => item.cardID, mandatoryIds);
      report += `Additive merge: ${added} cards added to front of supplyQ\n`;
    } else if (replan) {
      // Atomic swap: replace entire supplyQ contents at once (no empty-queue window)
      this.supplyQ.replaceAll(supplyItems, (item) => item.cardID);
    } else {
      // Initial session setup: add items normally
      for (const item of supplyItems) {
        this.supplyQ.add(item, item.cardID);
      }
    }

    this.log(report);

    // [perf] parked: getWeightedContent stage timing
    // const tEnd = performance.now();
    // logger.info(
    //   `[perf][SessionController] getWeightedContent(replan=${replan}): ` +
    //     `sources=${(tSources - tGwc0).toFixed(0)}ms ` +
    //     `mix=${(tMixed - tSources).toFixed(0)}ms ` +
    //     `post=${(tEnd - tMixed).toFixed(0)}ms ` +
    //     `total=${(tEnd - tGwc0).toFixed(0)}ms ` +
    //     `[sources=${this.sources.length} fetchLimit=${fetchLimit} supplyLimit=${supplyLimit}]`
    // );

    return wellIndicated;
  }

  /**
   * Build a supply item from a weighted candidate. Review-origin cards carry
   * their `reviewID` so SRS outcome tracking and re-presentation work; new
   * cards do not. `score` is carried on both for the debug overlay.
   */
  private _buildSupplyItem(w: WeightedCard, origin = getCardOrigin(w)): StudySessionItem {
    const base = {
      cardID: w.cardId,
      courseID: w.courseId,
      contentSourceType: 'course' as const,
      contentSourceID: w.courseId,
      score: w.score,
    };
    if (origin === 'review') {
      const reviewItem: StudySessionReviewItem = { ...base, status: 'review', reviewID: w.reviewID! };
      return reviewItem;
    }
    const newItem: StudySessionNewItem = { ...base, status: 'new' };
    return newItem;
  }

  /**
   * Returns items that should be pre-hydrated.
   * Deterministic: top N items from each queue to ensure coverage.
   * Failed queue items will typically already be hydrated (from initial render).
   */
  private _getItemsToHydrate(): StudySessionItem[] {
    const items: StudySessionItem[] = [];
    // Prefetch a little deeper into supplyQ (the primary draw source) than the
    // intermittently-drawn failedQ.
    const SUPPLY_PREFETCH = 3;
    const FAILED_PREFETCH = 2;

    for (let i = 0; i < Math.min(SUPPLY_PREFETCH, this.supplyQ.length); i++) {
      items.push(this.supplyQ.peek(i));
    }
    for (let i = 0; i < Math.min(FAILED_PREFETCH, this.failedQ.length); i++) {
      items.push(this.failedQ.peek(i));
    }

    return items;
  }

  /**
   * Selects the next item to present to the user.
   *
   * The supplyQ is already rank-ordered (the pipeline + mixer did the mixing,
   * with `+INF` required cards floated to the front), so the primary path is a
   * deterministic front-to-back draw — no second new-vs-review mixer. The only
   * remaining decisions are (a) when the session ends and (b) when to interleave
   * a remediation card from failedQ. See decision doc §2/§3/§7.
   */
  private _selectNextItemToHydrate(): StudySessionItem | null {
    if (this.supplyQ.length === 0 && this.failedQ.length === 0) {
      // all queues empty - session is over (and course is complete?)
      return null;
    }

    // Near/at session end with no remediation pending and no guarantee active:
    // don't start a card we can't finish. A `_minCardsGuarantee` (set by a
    // replan's minFollowUpCards) holds the session open so a required follow-up
    // and its practice can still be drawn past the timer — see decision doc §3.
    if (
      this._secondsRemaining < 2 &&
      this.failedQ.length === 0 &&
      this._minCardsGuarantee <= 0
    ) {
      return null;
    }

    // Timer expired, no guarantee: drain remediation only, then end.
    if (this._secondsRemaining <= 0 && this._minCardsGuarantee <= 0) {
      return this.failedQ.length > 0 ? this.failedQ.peek(0) : null;
    }

    const supplyTop = this.supplyQ.length > 0 ? this.supplyQ.peek(0) : null;

    // A card guarantee exists to surface supplyQ follow-ups past the timer
    // (e.g. an intro's required WST + practice). Don't let the failed-interleave
    // consume those guaranteed draws.
    if (this._minCardsGuarantee > 0 && supplyTop) {
      return supplyTop;
    }

    // Failed-interleave (§7): pressure-based endgame + a light steady cadence so
    // remediation neither starves mid-session nor overruns the clock.
    if (this.failedQ.length > 0 && this._shouldInterleaveFailed(supplyTop !== null)) {
      return this.failedQ.peek(0);
    }

    if (supplyTop) {
      return supplyTop;
    }

    // Supply exhausted; remediation remains.
    if (this.failedQ.length > 0) {
      return this.failedQ.peek(0);
    }

    this.log(`No more cards available for the session!`);
    return null;
  }

  /** Supply draws between forced failed-queue interleaves (light steady cadence). */
  private static readonly FAILED_INTERLEAVE_EVERY = 4;
  /**
   * Slack (seconds) below which the endgame failed-pressure kicks in: when the
   * time left after clearing remediation drops under this, bias hard to failed
   * so the session doesn't end with un-cleared remediation. Mirrors the old
   * `availableTime > 20` ladder thresholds.
   */
  private static readonly FAILED_ENDGAME_SLACK_SECONDS = 20;

  /**
   * Whether to interleave a failed (remediation) card now instead of drawing
   * the supply head. Replaces the old `newBound`/`reviewBound` probability
   * ladder's failed path (decision doc §7).
   *
   * @param supplyAvailable - whether supplyQ has a card to draw instead.
   */
  private _shouldInterleaveFailed(supplyAvailable: boolean): boolean {
    if (this.failedQ.length === 0) return false;
    // Nothing else to draw — failed is all that's left.
    if (!supplyAvailable) return true;

    // Endgame pressure: as estimateCleanupTime → secondsRemaining, the time
    // left after clearing remediation shrinks; once it's under the slack,
    // prioritise failed so remediation isn't stranded by session end.
    const availableTime = this._secondsRemaining - this.estimateCleanupTime();
    if (availableTime <= SessionController.FAILED_ENDGAME_SLACK_SECONDS) return true;

    // Light steady interleave so failed doesn't starve while supply is healthy.
    return this._supplyDrawsSinceFailed >= SessionController.FAILED_INTERLEAVE_EVERY;
  }

  public async nextCard(
    action: SessionAction = 'dismiss-success'
  ): Promise<HydratedCard<TView> | null> {
    // [perf] parked: nextCard provenance/timing (awaitedReplan, wedgeRuns)
    // const tNext0 = performance.now();
    // let awaitedInFlightReplan = false;
    // let wedgeRuns = 0;
    // dismiss (or sort to failedQ) the current card
    this.dismissCurrentCard(action);

    // Decrement card guarantee counter
    if (this._minCardsGuarantee > 0) {
      this._minCardsGuarantee--;
      this.log(`[CardGuarantee] ${this._minCardsGuarantee} guaranteed cards remaining`);
    }

    // If a replan is in flight AND we have nothing queued to serve, wait for
    // it. When queues still have cards, draw from them immediately and let
    // the replan land asynchronously — blocking here adds visible lag
    // between cards for a marginal scoring-freshness benefit. The
    // wedge-breaker below handles the genuinely-empty case.
    if (
      this._replanPromise &&
      this.supplyQ.length === 0 &&
      this.failedQ.length === 0
    ) {
      this.log('nextCard: queues empty, awaiting in-flight replan before drawing');
      // awaitedInFlightReplan = true; // [perf] parked
      await this._replanPromise;
    }

    // --- Replan triggers ---
    //
    // Two flavors:
    //
    //  (a) OPPORTUNISTIC PREFETCH (best-effort, may coalesce, may no-op):
    //      `depletion` and `quality` triggers below. Their job is to make
    //      replans happen *early*, so the user doesn't wait. They are
    //      *not* responsible for making replans happen *at all* — if every
    //      one of them gets eaten by coalescing or suppression, that's
    //      fine. They are perf optimizations.
    //
    //  (b) LOAD-BEARING WEDGE-BREAKER (correctness):
    //      Below, right before the draw loop. Invariant: if the clock is
    //      ticking and we'd otherwise serve null, the pipeline runs. No
    //      coalesce, no latch, no flag. This is the *only* guarantee.
    //
    // Rule of thumb: a redundant pipeline run is a perf bug, a missing
    // pipeline run is a correctness bug. Bias toward the cheaper failure.

    // Opportunistic depletion: supplyQ running dry → background prefetch.
    // No latch — if this fires repeatedly when the pipeline keeps coming
    // back empty, the wedge-breaker's local backoff handles spin protection.
    //
    // Threshold sized to give the pipeline enough lead time to land the
    // replan before the user empties the queue. Previously hardcoded to 1,
    // which raced user pace against pipeline latency — fast users would hit
    // an empty queue mid-session and feel the wedge-breaker's synchronous
    // pipeline call as a "hang". DEPLETION_PREFETCH_THRESHOLD trades a
    // slightly earlier prefetch (which is anyway desirable for content
    // freshness) for a much more reliable lead time.
    if (
      this.supplyQ.length <= SessionController.DEPLETION_PREFETCH_THRESHOLD &&
      this._secondsRemaining > 0 &&
      !this._replanPromise
    ) {
      this._suppressQualityReplan = false; // burst is (nearly) consumed
      this.log(
        `[AutoReplan:depletion] supplyQ has ${this.supplyQ.length} card(s) ` +
        `(${this.failedQ.length} failed pending) with ${this._secondsRemaining}s remaining. ` +
        `Triggering background replan.`
      );
      // label is observability-only (overlay/logs); does not affect coalescing.
      // mode:'merge' preserves any already-queued cards (e.g. an undrawn
      // prescribed WST whose one-shot requireCards won't be re-asserted by this
      // bare replan) instead of replaceAll() wiping them. See mergeToFront.
      void this.requestReplan({ label: 'auto:depletion', mode: 'merge' });
    }

    // Opportunistic quality: few well-indicated cards remain.
    // Suppressed after a burst replan to avoid clobbering burst cards.
    const REPLAN_BUFFER = 3;
    if (
      !this._suppressQualityReplan &&
      this._wellIndicatedRemaining <= REPLAN_BUFFER &&
      this.supplyQ.length > 0 &&
      !this._replanPromise
    ) {
      this.log(
        `[AutoReplan:quality] ${this._wellIndicatedRemaining} well-indicated cards remaining ` +
        `(supplyQ: ${this.supplyQ.length}). Triggering background replan.`
      );
      // label is observability-only (overlay/logs); does not affect coalescing.
      void this.requestReplan({ label: 'auto:quality' });
    }

    if (this._secondsRemaining <= 0 && this.failedQ.length === 0 && this._minCardsGuarantee <= 0) {
      this._currentCard = null;
      endSessionTracking();
      void this._terminate();
      return null;
    }

    // Wedge-breaker (correctness path).
    //
    // If we'd otherwise be about to draw from empty queues with time on
    // the clock, run the pipeline. Bypasses requestReplan() coalesce
    // because coalescing into a previous run that we now know produced
    // insufficient content is the exact failure mode this defends against.
    //
    // Bounded by an empty-streak counter: if the pipeline consistently
    // returns nothing, we eventually give up and let the session end
    // gracefully rather than spin forever.
    const WEDGE_MAX_EMPTY_STREAK = 3;
    const WEDGE_BACKOFF_MS = 250;
    let wedgeEmptyStreak = 0;
    while (
      this._secondsRemaining > 0 &&
      this.supplyQ.length === 0 &&
      this.failedQ.length === 0
    ) {
      this.log(
        `[WedgeBreaker] All queues empty with ${this._secondsRemaining}s remaining. ` +
        `Running pipeline (attempt ${wedgeEmptyStreak + 1}/${WEDGE_MAX_EMPTY_STREAK}).`
      );
      await this._replanUncoalesced({ label: 'wedge-breaker' });
      // wedgeRuns++; // [perf] parked
      if (
        this.supplyQ.length === 0 &&
        this.failedQ.length === 0
      ) {
        wedgeEmptyStreak++;
        if (wedgeEmptyStreak >= WEDGE_MAX_EMPTY_STREAK) {
          this.log(
            `[WedgeBreaker] Pipeline returned no content ${WEDGE_MAX_EMPTY_STREAK} consecutive ` +
            `times. Giving up; session will end.`
          );
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, WEDGE_BACKOFF_MS));
      } else {
        wedgeEmptyStreak = 0;
      }
    }

    // Try multiple cards in case some fail hydration (e.g., deleted from DB)
    const MAX_SKIP = 20;
    for (let attempt = 0; attempt < MAX_SKIP; attempt++) {
      const nextItem = this._selectNextItemToHydrate();
      if (!nextItem) {
        this._currentCard = null;
        endSessionTracking();
        void this._terminate();
        return null;
      }

      // Look up in hydration cache
      let card = this.hydrationService.getHydratedCard(nextItem.cardID);

      // If not ready, wait for it
      if (!card) {
        card = await this.hydrationService.waitForCard(nextItem.cardID);
      }

      // Remove from source queue now that we're consuming it
      this.removeItemFromQueue(nextItem);

      if (card) {
        // Trigger background hydration to maintain cache (async, non-blocking)
        await this.hydrationService.ensureHydratedCards();
        // Serve the drawn queue item, not the one the card was hydrated for: the
        // cache is keyed by card id and outlives a failure, so a re-show would
        // otherwise carry its first presentation's status and be graded as fresh.
        // A copy, because the session record still holds the first one's item.
        // ELO stays the hydrated (authored) one.
        card = { ...card, item: { ...nextItem, elo: card.item.elo } };
        this._currentCard = card;

        // Record presentation for debugging. `origin` is the item's nature
        // (new vs review); `queueSource` is which controller queue it was drawn
        // from (supplyQ vs the remediation failedQ).
        const origin = nextItem.status === 'review' || nextItem.status === 'failed-review' ? 'review' :
                       nextItem.status === 'new' || nextItem.status === 'failed-new' ? 'new' : 'failed';
        const queueSource = nextItem.status.startsWith('failed') ? 'failedQ' : 'supplyQ';

        recordCardPresentation(
          nextItem.cardID,
          nextItem.courseID,
          this.courseNameCache.get(nextItem.courseID),
          origin,
          queueSource,
          nextItem.score
        );

        // Tell the sources (a new card discharges a pipeline's intake valve).
        for (const source of this.sources) {
          source.notePresented?.({
            cardId: nextItem.cardID,
            courseId: nextItem.courseID,
            status: nextItem.status,
          });
        }

        // Snapshot queue state
        snapshotQueues(this.supplyQ.length, this.failedQ.length);

        // [perf] parked: per-draw nextCard timing
        // logger.info(
        //   `[perf][nextCard] -> ${card.item.cardID} in ${(performance.now() - tNext0).toFixed(0)}ms ` +
        //     `(awaitedReplan=${awaitedInFlightReplan} wedgeRuns=${wedgeRuns})`
        // );
        return card;
      }

      // Card failed hydration (deleted from DB?) — skip and clean up
      this.log(`Skipping card ${nextItem.cardID}: hydration failed, trying next`);
      if (isReview(nextItem)) {
        this.srsService.removeReview(nextItem.reviewID);
      }
    }

    this.log(`Exhausted ${MAX_SKIP} skip attempts finding a hydratable card`);
    this._currentCard = null;
    endSessionTracking();
    void this._terminate();
    return null;
  }

  /** Not awaited — the host renders the end screen off `nextCard()`'s null. */
  private _terminate(): void {
    void this.endSession().catch((e) => {
      logger.warn(`[SessionController] endSession failed: ${e}`);
    });
  }

  /**
   * Public API for processing user responses to cards.
   * @param cardRecord User's response record
   * @param cardHistory Promise resolving to the card's history
   * @param courseRegistrationDoc User's course registration document
   * @param currentCard Current study session record
   * @param courseId Course identifier
   * @param cardId Card identifier
   * @param maxAttemptsPerView Maximum attempts allowed per view
   * @param maxSessionViews Maximum session views for this card
   * @param sessionViews Current number of session views
   * @returns ResponseResult with navigation and UI instructions
   */
  public async submitResponse(
    cardRecord: CardRecord,
    cardHistory: Promise<CardHistory<CardRecord>>,
    courseRegistrationDoc: CourseRegistrationDoc,
    currentCard: StudySessionRecord,
    courseId: string,
    cardId: string,
    maxAttemptsPerView: number,
    maxSessionViews: number,
    sessionViews: number
  ): Promise<ResponseResult> {
    const studySessionItem: StudySessionItem = {
      ...currentCard.item,
    };

    const result = await this.services.response.processResponse(
      cardRecord,
      cardHistory,
      studySessionItem,
      courseRegistrationDoc,
      currentCard,
      courseId,
      cardId,
      maxAttemptsPerView,
      maxSessionViews,
      sessionViews
    );

    // Surface the processed outcome to any registered observers (e.g. a
    // difficulty-booster that bumps session hints on a failed exercise tag).
    // Runs after ELO/SRS recording, before the caller navigates. Isolated so
    // a faulty observer can't break response handling.
    await this._notifyOutcomeObservers(cardRecord, currentCard, result);

    return result;
  }

  private dismissCurrentCard(action: SessionAction = 'dismiss-success') {
    if (this._currentCard) {
      // this.log(`Running dismissCurrentCard on ${this._currentCard!.qualifiedID}`);
      // if (action.includes('dismiss')) {
      //   if (this._currentCard.status === 'review' ||
      //     this._currentCard.status === 'failed-review') {
      //     removeScheduledCardReview(this.user.getUsername(),
      //       (this._currentCard as StudySessionReviewItem).reviewID);
      //     this.log(`Dismissed review card: ${this._currentCard.qualifiedID}`)
      //   }
      // }

      if (action === 'dismiss-success') {
        // Remove from hydration cache to free memory
        this.hydrationService.removeCard(this._currentCard.item.cardID);
        // schedule a review - currently done in Study.vue
      } else if (action === 'marked-failed') {
        // Card stays in hydration cache for re-use (no removeCard call)

        let failedItem: StudySessionFailedItem;

        if (isReview(this._currentCard.item)) {
          failedItem = {
            cardID: this._currentCard.item.cardID,
            courseID: this._currentCard.item.courseID,
            contentSourceID: this._currentCard.item.contentSourceID,
            contentSourceType: this._currentCard.item.contentSourceType,
            status: 'failed-review',
            reviewID: this._currentCard.item.reviewID,
          };
        } else {
          failedItem = {
            cardID: this._currentCard.item.cardID,
            courseID: this._currentCard.item.courseID,
            contentSourceID: this._currentCard.item.contentSourceID,
            contentSourceType: this._currentCard.item.contentSourceType,
            status: 'failed-new',
          };
        }

        this.failedQ.add(failedItem, failedItem.cardID);
        // Reset the failed-interleave cadence so a just-failed card gets spacing:
        // it now waits FAILED_INTERLEAVE_EVERY supply draws before being
        // re-presented, rather than being instantly "due" because the counter
        // had already climbed during a healthy supply run. (Endgame pressure in
        // _shouldInterleaveFailed still overrides this near session end.)
        this._supplyDrawsSinceFailed = 0;
      } else if (action === 'dismiss-error') {
        // Remove from cache on error as well
        this.hydrationService.removeCard(this._currentCard.item.cardID);
      } else if (action === 'dismiss-failed') {
        // Remove from cache - card has been fully processed after failure cleanup
        this.hydrationService.removeCard(this._currentCard.item.cardID);
      }
    }
  }

  /**
   * Remove an item from its source queue after consumption by nextCard().
   */
  private removeItemFromQueue(item: StudySessionItem): void {
    // Durable-until-drawn requirements: a caller may place a card ID in the
    // session-durable `requireCards` (via mergeSessionHints) so every later
    // replan re-asserts it at +INF until it actually surfaces — e.g. a
    // prescribed intro follow-up that must survive the replace-mode burst/auto
    // replans that would otherwise clobber a one-shot requirement. The
    // requirement is satisfied the instant the card is drawn, so clear it here
    // (the single consumption choke-point) to stop it being re-injected forever
    // and to bound accumulation. Generic: card-ID only, no domain vocabulary.
    this._clearDurableRequirement(item.cardID);

    // Record the draw immediately (earlier than _sessionRecord, which waits for
    // a response) so getWeightedContent can keep this card out of supplyQ on any
    // replan that lands after this draw.
    this._servedCardIds.add(item.cardID);

    // Item should be at the front of one of the two queues. Track the
    // failed-interleave cadence: reset on a failed draw, advance on a supply draw.
    if (this.failedQ.peek(0)?.cardID === item.cardID) {
      this.failedQ.dequeue((queueItem) => queueItem.cardID);
      this._supplyDrawsSinceFailed = 0;
    } else if (this.supplyQ.peek(0)?.cardID === item.cardID) {
      this.supplyQ.dequeue((queueItem) => queueItem.cardID);
      this._supplyDrawsSinceFailed++;
      if (this._wellIndicatedRemaining > 0) {
        this._wellIndicatedRemaining--;
      }
    }
  }

  /**
   * Remove a satisfied card ID from the durable session-hint `requireCards`
   * list. Called when a card is consumed (see removeItemFromQueue). No-op if
   * the card was not a durable requirement.
   *
   * Matches literal IDs only: a glob/pattern requirement (which may stand for
   * several cards) is NOT considered satisfied by a single draw and is left in
   * place — durable patterns are the caller's responsibility, one-shot `hints`
   * remain the right tool for them.
   */
  private _clearDurableRequirement(cardID: string): void {
    const req = this._sessionHints?.requireCards;
    if (!req || req.length === 0) return;
    const next = req.filter((id) => id !== cardID);
    if (next.length === req.length) return; // not a durable requirement
    this._sessionHints = {
      ...this._sessionHints!,
      requireCards: next.length > 0 ? next : undefined,
    };
    this.log(`[Replan] Durable requirement satisfied & cleared on draw: ${cardID}`);
  }

  /**
   * End the session: close its durable record, then record learning outcomes
   * (a UserOutcomeRecord, if evolutionary orchestration is enabled).
   *
   * Idempotent: the first call decides the reason, and every call returns
   * that first call's promise. Called from every `nextCard()` path that
   * returns null; hosts should also call it with `'abandoned'` when tearing
   * down mid-session (a no-op if the session already ended naturally).
   */
  public endSession(reason: 'closed' | 'abandoned' = 'closed'): Promise<void> {
    if (!this._endPromise) {
      let markWritten!: () => void;
      this._closeWritten = new Promise<void>((resolve) => (markWritten = resolve));
      this._endPromise = this._endSession(reason, markWritten);
    }
    return this._endPromise;
  }

  /**
   * Resolves once the session's record is stored as closed/abandoned (or the
   * attempt failed), without waiting for the end-state snapshot or outcome
   * recording. For a host about to unload the page (an app update, a
   * navigation that reloads): await this first, or the session stays `open`.
   * Resolves at once if the session hasn't ended.
   */
  public whenSessionRecordClosed(): Promise<void> {
    return this._closeWritten ?? Promise.resolve();
  }

  private async _endSession(
    reason: 'closed' | 'abandoned',
    markWritten: () => void
  ): Promise<void> {
    clearInterval(this._intervalHandle);
    setDebugSessionId(undefined);

    // Closed even with zero responses — "answered nothing" is itself a finding.
    await this._closeSessionDoc(reason, markWritten);

    if (!this._sessionRecord || this._sessionRecord.length === 0) {
      return;
    }

    const questionRecords = this._sessionRecord
      .flatMap((r) => r.records)
      .filter((r): r is QuestionRecord => (r as any).userAnswer !== undefined);

    if (questionRecords.length === 0) {
      return;
    }

    // We need to access the orchestration context.
    // Ideally this would be passed in or available via services.
    // For now, we'll try to get it from one of the content sources if possible,
    // or skip if we can't access it.

    // Try to find a source that supports orchestration
    let orchestrationContext = null;
    const strategies: string[] = [];

    for (const source of this.sources) {
      if (source.getOrchestrationContext) {
        try {
          orchestrationContext = await source.getOrchestrationContext();
          // Also try to get strategy IDs if available on the source (e.g. Pipeline)
          if ((source as any).getStrategyIds) {
            strategies.push(...(source as any).getStrategyIds());
          }
        } catch (e) {
          logger.warn(`[SessionController] Failed to get orchestration context: ${e}`);
        }
        if (orchestrationContext) break;
      }
    }

    if (!orchestrationContext) {
      logger.debug('[SessionController] No orchestration context available, skipping outcome recording');
      return;
    }

    // Use current time as period end
    const periodEnd = new Date().toISOString();
    // Use session start time as period start
    const periodStart = new Date(this.startTime).toISOString();

    await recordUserOutcome(
      orchestrationContext,
      periodStart,
      periodEnd,
      questionRecords,
      strategies
    );
  }

  /**
   * Two writes. The first, straight away, has everything held in memory
   * (status, end time, tally, runs, ELO log). The second adds the host's
   * end-state snapshot, which can take up to its 3s timeout. The end screen
   * is up by then, so anything that unloads the page in that window (closing
   * the app, an update reload on the next navigation) used to leave a
   * finished session `open`, with no tally. Now it only loses `stateAtEnd`.
   */
  private async _closeSessionDoc(
    reason: 'closed' | 'abandoned',
    markWritten: () => void
  ): Promise<void> {
    // Ordered behind the open write; it swallows its own errors. Without this
    // the open write (slow: time-boxed snapshot) could land last.
    if (this._openDocPromise) await this._openDocPromise;

    const doc = this._sessionDoc;
    if (!doc) {
      markWritten();
      return;
    }

    const records = this._sessionRecord.flatMap((r) => r.records);
    const questionRecords = records.filter(isQuestionRecord);
    const userDB = this.dataLayer.getUserDB();

    let closed: StudySessionDoc;
    try {
      closed = {
        ...doc,
        status: reason,
        endTime: new Date().toISOString(),
        tally: {
          cardsPresented: this._sessionRecord.length,
          responses: records.length,
          correct: questionRecords.filter((r) => r.isCorrect).length,
          incorrect: questionRecords.filter((r) => !r.isCorrect).length,
          failedQRemaining: this.failedQ.length,
          secondsRemaining: Math.max(0, this._secondsRemaining),
        },
        runs: [...this._runLog],
        eloEvents: [...this._eloLog],
        finalHints: this._sessionHints,
      };
      this._sessionDoc = closed;
      await userDB.putStudySession(closed);
      this.log(
        `[Session] Session record ${closed._id} -> ${reason} ` +
        `(${closed.tally!.cardsPresented} cards, ${closed.tally!.responses} responses, ` +
        `${this._runLog.length} pipeline runs)`
      );
    } catch (e) {
      logger.warn(`[SessionController] Failed to close session record: ${e}`);
      return;
    } finally {
      markWritten();
    }

    try {
      const stateAtEnd = await this._captureState('end');
      if (stateAtEnd === undefined) return;
      const withState: StudySessionDoc = { ...closed, stateAtEnd };
      this._sessionDoc = withState;
      await userDB.putStudySession(withState);
    } catch (e) {
      logger.warn(`[SessionController] Failed to add end state to session record: ${e}`);
    }
  }
}
