import moment from 'moment';
import { CardHistory, CardRecord, UserDBInterface } from '@db/core';
import { isReview, StudySessionItem } from '@db/impl/couch';
import { newInterval, RESHOW_RELEARN_INTERVAL } from '../SpacedRepetition';
import { logger } from '@db/util/logger';

/**
 * Service responsible for Spaced Repetition System (SRS) scheduling logic.
 */
export class SrsService {
  private user: UserDBInterface;

  constructor(user: UserDBInterface) {
    this.user = user;
  }

  /**
   * Remove a scheduled review from the user's database.
   * Used to clean up orphaned reviews (e.g., card deleted from course DB).
   */
  removeReview(reviewID: string): void {
    logger.info(`[SrsService] Removing orphaned scheduled review: ${reviewID}`);
    void this.user.removeScheduledCardReview(reviewID);
  }

  /**
   * Calculates the next review time for a card based on its history and
   * schedules it in the user's database.
   * @param history The full history of the card.
   * @param item The study session item, used to determine if a previous review needs to be cleared.
   */
  public async scheduleReview(
    history: CardHistory<CardRecord>,
    item: StudySessionItem
  ): Promise<void> {
    const nextInterval = newInterval(this.user, history);
    await this.schedule(history, item, nextInterval);
  }

  /**
   * Schedule a flat relearn review after a correct same-session re-show,
   * without the interval rule: a copy of an answer seen minutes ago earns no
   * growth, but the card must stay in SRS (a failed new card has no review
   * otherwise) and a failed review's old due doc is replaced.
   */
  public async scheduleRelearn(
    history: CardHistory<CardRecord>,
    item: StudySessionItem
  ): Promise<void> {
    logger.info(`[SrsService] Re-show relearn: ${item.cardID} due in ${RESHOW_RELEARN_INTERVAL}s`);
    await this.schedule(history, item, RESHOW_RELEARN_INTERVAL);
  }

  private async schedule(
    history: CardHistory<CardRecord>,
    item: StudySessionItem,
    nextInterval: number
  ): Promise<void> {
    const nextReviewTime = moment.utc().add(nextInterval, 'seconds');

    if (isReview(item)) {
      logger.info(`[SrsService] Removing previously scheduled review for: ${item.cardID}`);
      void this.user.removeScheduledCardReview(item.reviewID);
    }

    void this.user.scheduleCardReview({
      user: this.user.getUsername(),
      course_id: history.courseID,
      card_id: history.cardID,
      time: nextReviewTime,
      scheduledFor: item.contentSourceType,
      schedulingAgentId: item.contentSourceID,
    });
  }
}
