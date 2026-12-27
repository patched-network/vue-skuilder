import { describe, it, expect, vi } from 'vitest';
import { SessionController } from '../../src/study/SessionController';
import type { StudySessionRecord } from '../../src/study/SessionController';
import { ResponseProcessor } from '../../src/study/services/ResponseProcessor';
import type { SrsService } from '../../src/study/services/SrsService';
import type { EloService } from '../../src/study/services/EloService';
import type { HydratedCard } from '../../src/study/services/CardHydrationService';
import type { StudySessionItem, StudySessionReviewItem } from '../../src/core/interfaces/contentSource';

/**
 * A failed card stays in the hydration cache, keyed by card id, with the item
 * it was first hydrated for. Its re-show must still be served as `failed-*`:
 * the host's `reshow` stamp, ELO, and SRS all read the served item's status.
 */

const base = {
  cardID: 'card-a',
  courseID: 'course',
  contentSourceID: 'course',
  contentSourceType: 'course' as const,
};
const newItem: StudySessionItem = { ...base, status: 'new' };
const reviewItem: StudySessionReviewItem = { ...base, status: 'review', reviewID: 'review-1' };

function makeController(item: StudySessionItem) {
  const ctrl = new SessionController(
    [],
    300,
    { getUserDB: () => ({ getUsername: () => 'learner' }), getCourseDB: () => ({}) } as never,
    () => ({}) as never
  );
  const cached: HydratedCard = { item: { ...item, elo: 1234 }, view: {}, data: [], tags: [] };
  const c = ctrl as unknown as {
    supplyQ: { add: (i: StudySessionItem, id: string) => void };
    hydrationService: unknown;
    requestReplan: () => Promise<void>;
  };
  c.hydrationService = {
    getHydratedCard: () => cached,
    waitForCard: async () => cached,
    ensureHydratedCards: async () => {},
    removeCard: () => {},
  };
  c.requestReplan = async () => {};
  c.supplyQ.add(item, item.cardID);
  return { ctrl, cached };
}

describe('same-session re-show of a failed card', () => {
  it.each([
    ['new', newItem, 'failed-new'],
    ['review', reviewItem, 'failed-review'],
  ])('serves a failed %s card with its failed status', async (_name, item, expected) => {
    const { ctrl, cached } = makeController(item);

    const first = await ctrl.nextCard();
    expect(first?.item.status).toBe(item.status);

    const reshow = await ctrl.nextCard('marked-failed');
    expect(reshow?.item.cardID).toBe(item.cardID);
    expect(reshow?.item.status).toBe(expected);
    expect(reshow?.item.elo).toBe(1234);
    if (item === reviewItem) {
      expect((reshow?.item as StudySessionReviewItem).reviewID).toBe('review-1');
    }
    // The first presentation's item is held by the session record: untouched.
    expect(first?.item.status).toBe(item.status);
    expect(cached.item.status).toBe(item.status);

    // Failed again: still a re-show the next time round.
    const again = await ctrl.nextCard('marked-failed');
    expect(again?.item.status).toBe(expected);
  });

  it('grades a correct re-show as a relearn: no review growth, no ELO', async () => {
    const { ctrl } = makeController(reviewItem);
    await ctrl.nextCard();
    const reshow = (await ctrl.nextCard('marked-failed'))!;

    const srs = { scheduleReview: vi.fn(), scheduleRelearn: vi.fn(), scheduleLeechRest: vi.fn() };
    const elo = { updateUserAndCardElo: vi.fn(), updateUserAndCardEloPerTag: vi.fn() };
    const processor = new ResponseProcessor(
      srs as unknown as SrsService,
      elo as unknown as EloService
    );
    // No `reshow` stamp: the item's status alone must carry it.
    const record = {
      isCorrect: true,
      priorAttemps: 0,
      performance: 1,
      userAnswer: 'x',
      timeSpent: 1,
    };
    const result = await processor.processResponse(
      record as never,
      Promise.resolve({ records: [record] } as never),
      reshow.item,
      {} as never,
      { card: { tags: [] }, item: reshow.item, records: [record] } as unknown as StudySessionRecord,
      'course',
      'card-a',
      3,
      3,
      2
    );

    expect(result.nextCardAction).toBe('dismiss-success');
    expect(srs.scheduleRelearn).toHaveBeenCalledOnce();
    expect(srs.scheduleReview).not.toHaveBeenCalled();
    expect(elo.updateUserAndCardElo).not.toHaveBeenCalled();
    expect(elo.updateUserAndCardEloPerTag).not.toHaveBeenCalled();
  });
});
