import { describe, it, expect } from 'vitest';
import type { QuestionRecord } from '../../src/core/types/types-legacy';
import { isLeech, leechRestInterval } from '../../src/study/SpacedRepetition';

/** Only real views count: first attempts that aren't same-session re-shows. */

const view = (isCorrect: boolean, extra: Partial<QuestionRecord> = {}) =>
  ({ isCorrect, priorAttemps: 0, ...extra }) as QuestionRecord;

describe('isLeech', () => {
  it('needs 3 misses among the last 5 real views', () => {
    expect(isLeech([view(false), view(false)])).toBe(false);
    expect(isLeech([view(false), view(true), view(false), view(false)])).toBe(true);
    // Older misses fall out of the window.
    expect(
      isLeech([view(false), view(false), view(false), view(true), view(true), view(true)])
    ).toBe(false);
  });

  it('ignores retries and re-shows', () => {
    const records = [
      view(false),
      view(false, { priorAttemps: 1 }),
      view(false, { reshow: true }),
      view(false),
      view(false, { priorAttemps: 2 }),
    ];
    expect(isLeech(records)).toBe(false);
    expect(isLeech([...records, view(false)])).toBe(true);
  });
});

describe('leechRestInterval', () => {
  const days = (n: number) => leechRestInterval(n) / 86400;

  it('grows 1.5× per prior rest, capped', () => {
    expect(days(0)).toBe(3);
    expect(days(1)).toBe(4.5);
    expect(days(2)).toBe(6.75);
    expect(days(20)).toBe(60);
  });
});
