import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Moment } from 'moment';
import { ResponseProcessor } from '../../src/study/services/ResponseProcessor';
import { SrsService } from '../../src/study/services/SrsService';
import type { EloService } from '../../src/study/services/EloService';
import type { StudySessionRecord } from '../../src/study/SessionController';

/**
 * A card that runs out of views in a session after a miss must keep a review:
 * without one a new card is lost (seen, so never retrieved as new), and a
 * review stays due and returns next session.
 */

const NOW = new Date('2026-12-26T12:00:00Z');
const HOUR = 3600_000;
const DAY = 24 * HOUR;

type Status = 'new' | 'review' | 'failed-new' | 'failed-review';
type Rec = { isCorrect: boolean; priorAttemps: number; reshow?: boolean };

const miss = (extra: Partial<Rec> = {}): Rec => ({ isCorrect: false, priorAttemps: 0, ...extra });

async function respond(opts: {
  status: Status;
  /** All of the card's records, this response last. */
  records: Rec[];
  leechRests?: number;
  tags?: string[];
  /** Records in the current view, and limits. */
  attempts?: number;
  maxAttempts?: number;
  sessionViews?: number;
  maxSessionViews?: number;
}) {
  let history = {
    _id: 'cardH-course-card',
    courseID: 'course',
    cardID: 'card',
    leechRests: opts.leechRests,
    bestInterval: 0,
    records: opts.records.map((r) => ({
      userAnswer: 'x',
      performance: r.isCorrect ? 1 : 0,
      timeSpent: 1,
      timeStamp: NOW.toISOString(),
      ...r,
    })),
  };
  const scheduled: number[] = [];
  const user = {
    getUsername: () => 'learner',
    removeScheduledCardReview: vi.fn(async () => {}),
    scheduleCardReview: vi.fn(async (r: { time: Moment }) => {
      scheduled.push(r.time.valueOf() - NOW.getTime());
    }),
    update: vi.fn(async (_id: string, fn: (h: typeof history) => typeof history) => {
      history = fn(history);
    }),
  };
  const elo = {
    updateUserAndCardElo: vi.fn(async () => null),
    updateUserAndCardEloPerTag: vi.fn(async () => null),
  };
  const isReview = opts.status.endsWith('review');
  const item = {
    status: opts.status,
    cardID: 'card',
    courseID: 'course',
    contentSourceID: 'course',
    contentSourceType: 'course',
    ...(isReview ? { reviewID: 'review-1' } : {}),
  };
  const record = history.records[history.records.length - 1];
  const result = await new ResponseProcessor(
    new SrsService(user as never),
    elo as unknown as EloService
  ).processResponse(
    record as never,
    Promise.resolve(history as never),
    item as never,
    {} as never,
    {
      card: { tags: opts.tags ?? [] },
      item,
      records: Array(opts.attempts ?? 1).fill(record),
    } as unknown as StudySessionRecord,
    'course',
    'card',
    opts.maxAttempts ?? 3,
    opts.maxSessionViews ?? 2,
    opts.sessionViews ?? 2
  );
  await vi.advanceTimersByTimeAsync(0);
  return { result, scheduled, user, history: () => history };
}

const firstView = [miss(), { isCorrect: true, priorAttemps: 1 }];
const gaveUp = [
  ...firstView,
  miss({ reshow: true }),
  miss({ reshow: true, priorAttemps: 1 }),
  miss({ reshow: true, priorAttemps: 2 }),
];
const putRight = [
  ...firstView,
  miss({ reshow: true }),
  { isCorrect: true, priorAttemps: 1, reshow: true },
];

describe('a card out of views after a missed re-show', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['given up on', gaveUp, 3, 'dismiss-failed'],
    ['put right on a retry', putRight, 2, 'dismiss-success'],
  ])('rests a new card that was %s', async (_n, records, attempts, action) => {
    const r = await respond({ status: 'failed-new', records, attempts });
    expect(r.result.nextCardAction).toBe(action);
    expect(r.scheduled).toEqual([3 * DAY]);
    expect(r.history().leechRests).toBe(1);
  });

  it.each([
    ['given up on', gaveUp, 3],
    ['put right on a retry', putRight, 2],
  ])('replaces the due review of a review that was %s', async (_n, records, attempts) => {
    const r = await respond({ status: 'failed-review', records, attempts });
    expect(r.scheduled).toEqual([3 * DAY]);
    expect(r.user.removeScheduledCardReview).toHaveBeenCalledExactlyOnceWith('review-1');
  });

  it('rests longer each time', async () => {
    const r = await respond({
      status: 'failed-review',
      records: putRight,
      attempts: 2,
      leechRests: 2,
    });
    expect(r.scheduled).toEqual([6.75 * DAY]);
    expect(r.history().leechRests).toBe(3);
  });

  it("leaves a leech's rest alone: its real miss already set it", async () => {
    const r = await respond({
      status: 'failed-review',
      records: [miss(), miss(), ...putRight],
      attempts: 2,
      leechRests: 1,
    });
    expect(r.scheduled).toEqual([]);
    expect(r.history().leechRests).toBe(1);
  });

  it('schedules nothing while views remain, or before the last attempt', async () => {
    const back = await respond({ status: 'new', records: firstView, attempts: 2, sessionViews: 1 });
    expect(back.result.nextCardAction).toBe('marked-failed');
    expect(back.scheduled).toEqual([]);

    const retrying = await respond({
      status: 'failed-new',
      records: [...firstView, miss({ reshow: true })],
    });
    expect(retrying.scheduled).toEqual([]);
  });

  it('brings back next day a card dropped after its only view', async () => {
    const r = await respond({
      status: 'new',
      records: [miss()],
      maxAttempts: 1,
      maxSessionViews: 1,
      sessionViews: 1,
    });
    expect(r.result.nextCardAction).toBe('dismiss-failed');
    expect(r.scheduled).toEqual([20 * HOUR]);
    expect(r.history().leechRests).toBeUndefined();
  });

  it('never schedules srs:skip cards', async () => {
    const r = await respond({
      status: 'failed-new',
      records: putRight,
      attempts: 2,
      tags: ['srs:skip'],
    });
    expect(r.scheduled).toEqual([]);
  });
});
