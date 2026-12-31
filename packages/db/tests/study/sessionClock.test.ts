import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionController } from '../../src/study/SessionController';

/** Pausing the session clock: time away doesn't count, and nothing else shifts. */

function makeClock(seconds: number) {
  const dataLayer = { getUserDB: () => ({}), getCourseDB: () => ({}) };
  const ctrl = new SessionController([], seconds, dataLayer as never, () => ({}) as never);
  const tick = () => (ctrl as unknown as { tick(): void }).tick();
  return {
    ctrl,
    left: () => {
      tick();
      return ctrl.secondsRemaining;
    },
  };
}

const pass = (seconds: number) => vi.advanceTimersByTime(seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('SessionController clock', () => {
  it('holds while paused and carries on from there', () => {
    const { ctrl, left } = makeClock(300);
    pass(10);
    ctrl.pauseClock();
    pass(1000);
    expect(left()).toBe(290);
    ctrl.resumeClock();
    expect(left()).toBe(290);
    pass(5);
    expect(left()).toBe(285);
  });

  it('ignores repeated pauses and resumes', () => {
    const { ctrl, left } = makeClock(300);
    ctrl.resumeClock();
    ctrl.pauseClock();
    pass(20);
    ctrl.pauseClock();
    pass(20);
    ctrl.resumeClock();
    ctrl.resumeClock();
    expect(left()).toBe(300);
  });

  it('accepts added time while paused', () => {
    const { ctrl, left } = makeClock(100);
    ctrl.pauseClock();
    pass(30);
    ctrl.addTime(60);
    expect(left()).toBe(160);
    ctrl.resumeClock();
    expect(left()).toBe(160);
  });
});
