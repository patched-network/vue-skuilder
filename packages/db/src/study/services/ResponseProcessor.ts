import {
  CardHistory,
  CardRecord,
  CourseRegistrationDoc,
  isQuestionRecord,
  QuestionRecord,
  SessionEloEvent,
  StudySessionItem,
} from '@db/core';
import { logger } from '@db/util/logger';
import { ResponseResult, StudySessionRecord } from '../SessionController';
import { EloService } from './EloService';
import { SrsService } from './SrsService';
import { Performance, isTaggedPerformance, TaggedPerformance } from '@vue-skuilder/common';

/**
 * Whether this response is to a same-session re-show of a card failed earlier
 * in the session. The record's `reshow` stamp is authoritative; the item's
 * failed-queue status covers callers that don't stamp.
 */
function isReshow(record: QuestionRecord, item: StudySessionItem): boolean {
  return (
    record.reshow === true || item.status === 'failed-new' || item.status === 'failed-review'
  );
}

/**
 * Parsed performance data for ELO updates.
 */
interface ParsedPerformance {
  /** Global score for SRS and global ELO [0, 1] */
  globalScore: number;
  /** Per-tag scores, or null if using simple numeric performance */
  taggedPerformance: TaggedPerformance | null;
}

/**
 * Service responsible for orchestrating the complete response processing workflow.
 * Coordinates SRS scheduling and ELO updates for user card interactions.
 */
export class ResponseProcessor {
  private srsService: SrsService;
  private eloService: EloService;
  /** Sink for resolved ELO exchanges, wired to the session's in-memory log. */
  private onEloEvent?: (event: SessionEloEvent) => void;

  constructor(
    srsService: SrsService,
    eloService: EloService,
    onEloEvent?: (event: SessionEloEvent) => void
  ) {
    this.srsService = srsService;
    this.eloService = eloService;
    this.onEloEvent = onEloEvent;
  }

  /**
   * ELO updates are fired without awaiting so response handling isn't blocked
   * on DB writes — but an unhandled rejection silently drops the update.
   * This produces a catch handler that surfaces the failure in logs.
   */
  private logEloFailure(context: string, cardId: string): (e: unknown) => void {
    return (e) =>
      logger.error(`[ResponseProcessor] ELO update failed (${context}) for ${cardId}:`, e);
  }

  /**
   * Fire an ELO update without blocking response handling, forwarding the
   * resolved exchange to the session log (if any) and surfacing failures.
   * Mirrors the previous `void update(...).catch(logEloFailure)` shape, with
   * the added `.then` capturing the before→after event for diagnostics.
   */
  private trackElo(
    update: Promise<SessionEloEvent | null>,
    context: string,
    cardId: string
  ): void {
    void update
      .then((event) => {
        if (event) this.onEloEvent?.(event);
      })
      .catch(this.logEloFailure(context, cardId));
  }

  /**
   * Parses performance data into global score and optional per-tag scores.
   *
   * @param performance - Numeric or structured performance from QuestionRecord
   * @returns Parsed performance with global score and optional tag scores
   */
  private parsePerformance(performance: Performance): ParsedPerformance {
    if (typeof performance === 'number') {
      // Simple numeric performance - backward compatible
      return {
        globalScore: performance,
        taggedPerformance: null,
      };
    }

    // Structured TaggedPerformance with _global and per-tag scores
    if (isTaggedPerformance(performance)) {
      return {
        globalScore: performance._global,
        taggedPerformance: performance,
      };
    }

    // Fallback for unexpected structure - treat as neutral
    logger.warn('[ResponseProcessor] Unexpected performance structure, using neutral score', {
      performance,
    });
    return {
      globalScore: 0.5,
      taggedPerformance: null,
    };
  }

  /**
   * Processes a user's response to a card, handling SRS scheduling and ELO updates.
   * @param cardRecord User's response record
   * @param cardHistory Promise resolving to the card's history
   * @param studySessionItem Current study session item
   * @param courseRegistrationDoc User's course registration (for ELO updates)
   * @param currentCard Current study session record
   * @param courseId Course identifier
   * @param cardId Card identifier
   * @param maxAttemptsPerView Maximum attempts allowed per view
   * @param maxSessionViews Maximum session views for this card
   * @param sessionViews Current number of session views
   * @returns ResponseResult with navigation and UI instructions
   */
  public async processResponse(
    cardRecord: CardRecord,
    cardHistory: Promise<CardHistory<CardRecord>>,
    studySessionItem: StudySessionItem,
    courseRegistrationDoc: CourseRegistrationDoc,
    currentCard: StudySessionRecord,
    courseId: string,
    cardId: string,
    maxAttemptsPerView: number,
    maxSessionViews: number,
    sessionViews: number
  ): Promise<ResponseResult> {
    // Handle non-question records (simple dismiss)
    if (!isQuestionRecord(cardRecord)) {
      return {
        nextCardAction: 'dismiss-success',
        shouldLoadNextCard: true,
        isCorrect: true, // non-question records are considered "correct"
        shouldClearFeedbackShadow: true,
      };
    }

    try {
      const history = await cardHistory;

      let result: ResponseResult;

      // Handle correct responses
      if (cardRecord.isCorrect) {
        result = this.processCorrectResponse(
          cardRecord,
          history,
          studySessionItem,
          courseRegistrationDoc,
          currentCard,
          courseId,
          cardId,
          maxSessionViews,
          sessionViews
        );
      } else {
        // Handle incorrect responses
        result = this.processIncorrectResponse(
          cardRecord,
          history,
          studySessionItem,
          courseRegistrationDoc,
          currentCard,
          courseId,
          cardId,
          maxAttemptsPerView,
          maxSessionViews,
          sessionViews
        );
      }

      // Apply deferred advancement: record is logged and ELO updated above,
      // but we suppress navigation so the view retains control of the UI
      // timeline. StudySession will stash the nextCardAction and wait for
      // a `ready-to-advance` event from the view.
      if (cardRecord.deferAdvance && result.shouldLoadNextCard) {
        logger.info(
          '[ResponseProcessor] deferAdvance requested — suppressing navigation, action stashed:',
          { nextCardAction: result.nextCardAction }
        );
        result = {
          ...result,
          shouldLoadNextCard: false,
          deferred: true,
        };
      }

      return result;
    } catch (e: unknown) {
      logger.error('[ResponseProcessor] Failed to load card history', { e, cardId });
      throw e;
    }
  }

  /**
   * Handles processing for correct responses: SRS scheduling and ELO updates.
   */
  private processCorrectResponse(
    cardRecord: QuestionRecord,
    history: CardHistory<CardRecord>,
    studySessionItem: StudySessionItem,
    courseRegistrationDoc: CourseRegistrationDoc,
    currentCard: StudySessionRecord,
    courseId: string,
    cardId: string,
    maxSessionViews: number,
    sessionViews: number
  ): ResponseResult {
    // A same-session re-show (stamped `reshow` from the failed queue) answered
    // right on its first attempt: the learner was shown this answer minutes
    // ago, so it's a copy, not recall. No ELO or tag-buffer credit, and SRS
    // gets a flat relearn instead of interval growth. The card's one graded
    // event this session was its first presentation.
    if (cardRecord.priorAttemps === 0 && isReshow(cardRecord, studySessionItem)) {
      if (!currentCard.card.tags.includes('srs:skip')) {
        void this.srsService.scheduleRelearn(history, studySessionItem);
      }
      logger.info(
        `[ResponseProcessor] correct re-show of ${cardId}: relearn scheduled, no ELO update`
      );
      return {
        nextCardAction: 'dismiss-success',
        shouldLoadNextCard: true,
        isCorrect: true,
        performanceScore: this.parsePerformance(cardRecord.performance).globalScore,
        shouldClearFeedbackShadow: true,
      };
    }

    // Only schedule and update ELO for first-time attempts
    if (cardRecord.priorAttemps === 0) {
      // Schedule the card for future review based on performance (async, non-blocking)
      // Cards tagged srs:skip are one-time presentations (e.g. intro cards) — no review scheduling
      const skipSrs = currentCard.card.tags.includes('srs:skip');
      if (!skipSrs) {
        void this.srsService.scheduleReview(history, studySessionItem);
      }

      // Parse performance (may be numeric or structured)
      const { globalScore, taggedPerformance } = this.parsePerformance(cardRecord.performance);

      // Update ELO ratings
      if (taggedPerformance) {
        // Per-tag ELO update
        const tagKeys = Object.keys(taggedPerformance).filter((k) => k !== '_global');
        const nullTags = tagKeys.filter((k) => taggedPerformance[k] === null);
        const scoredTags = tagKeys.filter((k) => taggedPerformance[k] !== null);
        logger.info(
          `[FirstContactElo] correct first-attempt per-tag ELO update for ${cardId} ` +
            `(historyLen=${history.records.length}, priorAttemps=${cardRecord.priorAttemps}): ` +
            `scored=[${scoredTags.join(', ')}] count-only=[${nullTags.join(', ')}]`
        );

        this.trackElo(
          this.eloService.updateUserAndCardEloPerTag(
            taggedPerformance,
            courseId,
            cardId,
            courseRegistrationDoc,
            currentCard
          ),
          'correct per-tag',
          cardId
        );
      } else {
        // Standard single-score ELO update (backward compatible)
        const userScore = 0.5 + globalScore / 2;

        if (history.records.length === 1) {
          // First interaction with this card - standard ELO update
          this.trackElo(
            this.eloService.updateUserAndCardElo(
              userScore,
              courseId,
              cardId,
              courseRegistrationDoc,
              currentCard
            ),
            'correct',
            cardId
          );
        } else {
          // Multiple interactions - reduce K-factor to limit ELO volatility
          const k = Math.ceil(32 / history.records.length);
          this.trackElo(
            this.eloService.updateUserAndCardElo(
              userScore,
              courseId,
              cardId,
              courseRegistrationDoc,
              currentCard,
              k
            ),
            'correct repeat-view',
            cardId
          );
        }
        logger.info(
          `[FirstContactElo] correct first-attempt ELO update (score=${userScore.toFixed(3)}) ` +
            `for ${cardId} (historyLen=${history.records.length}, priorAttemps=${cardRecord.priorAttemps})`
        );
      }

      return {
        nextCardAction: 'dismiss-success',
        shouldLoadNextCard: true,
        isCorrect: true,
        performanceScore: globalScore,
        shouldClearFeedbackShadow: true,
      };
    } else {
      // Correct, but not on the first attempt of this presentation.
      //
      // Re-present the card for consolidation — but only while there is
      // session-view budget left. This branch used to return 'marked-failed'
      // unconditionally, with no reference to sessionViews/maxSessionViews,
      // which made a *correct* answer the one outcome that could never end a
      // card's life in a session:
      //
      //   present -> stumble -> get it right -> back to failedQ
      //   -> re-present -> stumble -> get it right -> back to failedQ -> ...
      //
      // The incorrect path spends the budget (`sessionViews >= maxSessionViews`
      // -> 'dismiss-failed'), so the only escape was to keep answering *wrong*
      // until the card was dismissed. When supplyQ is thin the loop is also
      // tight rather than merely long: `_shouldInterleaveFailed` returns true
      // immediately with no supply available, so the same card is redrawn on
      // the very next `nextCard()` and the session reads as hung.
      const budgetSpent = sessionViews >= maxSessionViews;

      logger.info(
        `[ResponseProcessor] Processed correct response (retry attempt - no scheduling/ELO); ` +
          `sessionViews=${sessionViews}/${maxSessionViews} -> ` +
          `${budgetSpent ? 'dismiss-success' : 'marked-failed'}`
      );

      if (budgetSpent) {
        this.scheduleFailedOut(cardRecord, history, studySessionItem, currentCard);
      }

      const { globalScore } = this.parsePerformance(cardRecord.performance);

      return {
        // Budget spent: the learner did get it right, so retire the card as a
        // success rather than penalising it ('dismiss-failed' would apply an
        // ELO penalty for an answer that was correct).
        nextCardAction: budgetSpent ? 'dismiss-success' : 'marked-failed',
        shouldLoadNextCard: true,
        isCorrect: true,
        performanceScore: globalScore,
        shouldClearFeedbackShadow: true,
      };
    }
  }

  /**
   * A card leaving the session after a missed view keeps a place in SRS,
   * whether the learner gave up or got there on a retry. Neither exit
   * schedules otherwise. See SrsService.scheduleFailedOut.
   */
  private scheduleFailedOut(
    cardRecord: QuestionRecord,
    history: CardHistory<CardRecord>,
    studySessionItem: StudySessionItem,
    currentCard: StudySessionRecord
  ): void {
    if (currentCard.card.tags.includes('srs:skip')) return;
    void this.srsService.scheduleFailedOut(
      history,
      studySessionItem,
      isReshow(cardRecord, studySessionItem)
    );
  }

  /**
   * Handles processing for incorrect responses: ELO updates, and SRS for cards
   * that are leeches or out of views.
   */
  private processIncorrectResponse(
    cardRecord: QuestionRecord,
    history: CardHistory<CardRecord>,
    studySessionItem: StudySessionItem,
    courseRegistrationDoc: CourseRegistrationDoc,
    currentCard: StudySessionRecord,
    courseId: string,
    cardId: string,
    maxAttemptsPerView: number,
    maxSessionViews: number,
    sessionViews: number
  ): ResponseResult {
    // Parse performance (may be numeric or structured)
    const { taggedPerformance } = this.parsePerformance(cardRecord.performance);

    // Tracks whether this response already produced an ELO update, so the
    // dismiss-failed branch below doesn't double-penalize the same record (the
    // two coincide when maxAttemptsPerView === 1: first contact and final
    // failure land on one response).
    let eloUpdated = false;

    // A same-session re-show was already graded at its first presentation;
    // failing it again moves nothing (see the correct path).
    const reshow = isReshow(cardRecord, studySessionItem);

    // Update ELO on the first attempt of a presentation — symmetric with the
    // correct path. Previously this was gated on `history.records.length !== 1`,
    // so first-EVER failures were skipped while first-ever successes updated,
    // biasing cold-start ELO upward. See WORKING-first-contact-elo-asymmetry.md.
    if (cardRecord.priorAttemps === 0 && !reshow) {
      if (taggedPerformance) {
        // Per-tag ELO update for incorrect response
        this.trackElo(
          this.eloService.updateUserAndCardEloPerTag(
            taggedPerformance,
            courseId,
            cardId,
            courseRegistrationDoc,
            currentCard
          ),
          'incorrect per-tag',
          cardId
        );
        logger.info(
          `[FirstContactElo] incorrect first-attempt per-tag ELO update for ${cardId} ` +
            `(historyLen=${history.records.length}, priorAttemps=${cardRecord.priorAttemps}, ` +
            `tags=${Object.keys(taggedPerformance).length - 1})`
        );
      } else {
        // Standard single-score ELO update
        this.trackElo(
          this.eloService.updateUserAndCardElo(
            0, // Failed response = 0 score
            courseId,
            cardId,
            courseRegistrationDoc,
            currentCard
          ),
          'incorrect',
          cardId
        );
        logger.info(
          `[FirstContactElo] incorrect first-attempt ELO update (score=0) for ${cardId} ` +
            `(historyLen=${history.records.length}, priorAttemps=${cardRecord.priorAttemps})`
        );
      }
      eloUpdated = true;

      // A card failed again and again is rested instead of staying due (it is
      // a no-op unless the card is a leech). See SpacedRepetition LEECHES.
      if (!currentCard.card.tags.includes('srs:skip')) {
        void this.srsService.scheduleLeechRest(history, studySessionItem);
      }
    } else if (reshow) {
      logger.info(`[FirstContactElo] incorrect re-show — no ELO update for ${cardId}`);
    } else {
      logger.info(
        `[FirstContactElo] incorrect retry — no ELO update for ${cardId} ` +
          `(historyLen=${history.records.length}, priorAttemps=${cardRecord.priorAttemps})`
      );
    }

    // Determine navigation based on attempt limits
    if (currentCard.records.length >= maxAttemptsPerView) {
      if (sessionViews >= maxSessionViews) {
        // Too many session views - dismiss completely with ELO penalty.
        // Skip if this response already updated ELO above, to avoid a double
        // penalty on the same record (happens when maxAttemptsPerView === 1),
        // and on a re-show, whose first presentation already took the penalty.
        if (!eloUpdated && !reshow) {
          if (taggedPerformance) {
            // Use tagged performance for final failure
            this.trackElo(
              this.eloService.updateUserAndCardEloPerTag(
                taggedPerformance,
                courseId,
                cardId,
                courseRegistrationDoc,
                currentCard
              ),
              'dismiss-failed per-tag',
              cardId
            );
          } else {
            this.trackElo(
              this.eloService.updateUserAndCardElo(
                0,
                courseId,
                cardId,
                courseRegistrationDoc,
                currentCard
              ),
              'dismiss-failed',
              cardId
            );
          }
          logger.info(
            `[FirstContactElo] dismiss-failed final ELO penalty for ${cardId} ` +
              `(historyLen=${history.records.length}, sessionViews=${sessionViews})`
          );
        } else {
          logger.info(
            `[FirstContactElo] dismiss-failed — already graded ` +
              `(${reshow ? 're-show' : 'this response'}), skipping double penalty for ${cardId}`
          );
        }
        this.scheduleFailedOut(cardRecord, history, studySessionItem, currentCard);
        return {
          nextCardAction: 'dismiss-failed',
          shouldLoadNextCard: true,
          isCorrect: false,
          shouldClearFeedbackShadow: true,
        };
      } else {
        // Mark as failed for later retry
        return {
          nextCardAction: 'marked-failed',
          shouldLoadNextCard: true,
          isCorrect: false,
          shouldClearFeedbackShadow: true,
        };
      }
    } else {
      // Allow more attempts on same card
      return {
        nextCardAction: 'none',
        shouldLoadNextCard: false,
        isCorrect: false,
        shouldClearFeedbackShadow: true,
      };
    }
  }
}
