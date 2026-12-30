import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewData } from '@vue-skuilder/common';

let focused: boolean;
let hidden: boolean;
const pass = (ms: number) => vi.advanceTimersByTime(ms);
const setFocus = (f: boolean) => {
  focused = f;
  window.dispatchEvent(new Event(f ? 'focus' : 'blur'));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules(); // the record is per page
  focused = true;
  hidden = false;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('attention', () => {
  it('counts only the time away after the given moment', async () => {
    const { awayMsSince, isAway } = await import('./attention');
    const start = Date.now();
    expect(isAway()).toBe(false);
    pass(1000);
    setFocus(false);
    pass(4000);
    const midway = Date.now();
    expect(awayMsSince(start)).toBe(4000); // still away
    pass(2000);
    setFocus(true);
    pass(3000);
    expect(awayMsSince(start)).toBe(6000);
    expect(awayMsSince(midway)).toBe(2000);
    expect(awayMsSince(Date.now())).toBe(0);
  });

  it('counts a hidden page, but not one that has never reported focus', async () => {
    focused = false;
    const { isAway } = await import('./attention');
    expect(isAway()).toBe(false);
    hidden = true;
    expect(isAway()).toBe(true);
  });
});

describe('useViewable timeSpent', () => {
  it('leaves out time away, and follows a restarted clock', async () => {
    const { useViewable } = await import('../composables/CompositionViewable');
    const { startTime, timeSpent } = useViewable({ data: [] as ViewData[] }, () => {}, 'test');
    pass(1000);
    setFocus(false);
    pass(60_000);
    setFocus(true);
    pass(500);
    expect(timeSpent.value).toBe(1500);
    startTime.value = startTime.value.clone().add(61_500, 'ms'); // i.e. now
    pass(700);
    expect(timeSpent.value).toBe(700);
  });
});
