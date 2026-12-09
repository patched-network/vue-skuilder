import { describe, it, expect, vi } from 'vitest';
import { EloService } from '../../src/study/services/EloService';

/**
 * Who may move card ELO. The server only accepts card ELO updates from a
 * logged-in user (courseValidateDocUpdate.js), so a guest's update is applied
 * to the user side only, like a QA account's.
 */

const COURSE = 'c1';
const CARD = 'card-1';
const elo = () => ({ global: { score: 1000, count: 5 }, tags: {}, misc: {} });

function setup(opts: { username: string; loggedIn: boolean; qaPattern?: string }) {
  const courseDB = {
    getCourseID: () => COURSE,
    getCourseConfig: vi.fn(async () => ({ qaUsernamePattern: opts.qaPattern })),
    getCardEloData: vi.fn(async () => [elo()]),
    updateCardElo: vi.fn(async () => ({ ok: true })),
  };
  const user = {
    getUsername: () => opts.username,
    isLoggedIn: () => opts.loggedIn,
    updateUserElo: vi.fn(async () => ({ ok: true })),
  };
  const dataLayer = { getCourseDB: () => courseDB };
  const service = new EloService(dataLayer as any, user as any);
  const run = () =>
    service.updateUserAndCardElo(
      1,
      COURSE,
      CARD,
      { courses: [{ courseID: COURSE, elo: elo() }] } as any,
      { card: { course_id: COURSE, card_id: CARD } } as any
    );
  return { courseDB, user, run };
}

describe('EloService: card ELO writes', () => {
  it('a logged-in learner moves the card', async () => {
    const { courseDB, user, run } = setup({ username: 'alice', loggedIn: true });
    const event = await run();
    expect(user.updateUserElo).toHaveBeenCalledOnce();
    expect(courseDB.updateCardElo).toHaveBeenCalledOnce();
    expect(event?.card?.after).not.toBe(event?.card?.before);
  });

  it('a guest does not: no request the server would refuse', async () => {
    const { courseDB, user, run } = setup({ username: 'sk-guest-x', loggedIn: false });
    const event = await run();
    expect(user.updateUserElo).toHaveBeenCalledOnce();
    expect(courseDB.updateCardElo).not.toHaveBeenCalled();
    expect(event?.card?.after).toBe(event?.card?.before);
  });

  it('a QA account does not', async () => {
    const { courseDB, run } = setup({ username: 'qa-bob', loggedIn: true, qaPattern: '^qa-' });
    await run();
    expect(courseDB.updateCardElo).not.toHaveBeenCalled();
  });
});
