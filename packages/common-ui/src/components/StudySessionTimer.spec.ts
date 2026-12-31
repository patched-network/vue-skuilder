import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { VIcon } from 'vuetify/components/VIcon';
import { VProgressCircular } from 'vuetify/components/VProgressCircular';
import { VTooltip } from 'vuetify/components/VTooltip';
import { VFadeTransition } from 'vuetify/components/transitions';
import StudyPauseScrim from './StudyPauseScrim.vue';
import StudySessionTimer from './StudySessionTimer.vue';
import { awayMsSince, isAway, setStudyPaused, studyPaused } from '../utils/attention';

// Vuetify wants this; jsdom has none.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

let mounted: VueWrapper[] = [];
const timer = (props = {}) => {
  const w = mount(StudySessionTimer, {
    props: { timeRemaining: 180, sessionTimeLimit: 5, ...props },
    attachTo: document.body,
    global: { components: { VFadeTransition, VIcon, VProgressCircular, VTooltip } },
  });
  mounted.push(w);
  return { w, ring: w.get('button.timer-container') };
};
const label = (r: { attributes: (k: string) => string | undefined }) => r.attributes('aria-label');
const addTime = () => document.querySelector<HTMLButtonElement>('.add-time');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  mounted.forEach((w) => w.unmount());
  mounted = [];
  setStudyPaused(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('StudySessionTimer', () => {
  it('on touch: shows the time, then pauses, then resumes', async () => {
    const { ring } = timer();
    await ring.trigger('pointerenter', { pointerType: 'touch' });
    expect(label(ring)).toBe('Show time left');
    await ring.trigger('click');
    expect(label(ring)).toBe('Pause');
    expect(studyPaused.value).toBe(false);
    await ring.trigger('click');
    expect(label(ring)).toBe('Resume');
    vi.advanceTimersByTime(60_000);
    await nextTick();
    expect(label(ring)).toBe('Resume'); // stays up while paused
    await ring.trigger('click');
    expect(studyPaused.value).toBe(false);
    vi.advanceTimersByTime(4000);
    await nextTick();
    expect(label(ring)).toBe('Show time left');
  });

  it('on hover: offers pause at once', async () => {
    const { ring } = timer();
    await ring.trigger('pointerenter', { pointerType: 'mouse' });
    expect(label(ring)).toBe('Pause');
    await ring.trigger('click');
    expect(studyPaused.value).toBe(true);
    await ring.trigger('click');
    await ring.trigger('pointerleave');
    expect(label(ring)).toBe('Show time left');
  });

  it('offers add time only while paused, and only if allowed', async () => {
    const { w, ring } = timer();
    await ring.trigger('click');
    expect(addTime()).toBeNull();
    await ring.trigger('click');
    addTime()!.click();
    expect(w.emitted('add-time')).toHaveLength(1);
    await w.setProps({ allowAddTime: false });
    expect(addTime()).toBeNull();
  });

  it('never leaves study paused without a way to resume', async () => {
    const { w } = timer();
    setStudyPaused(true);
    await w.setProps({ timeRemaining: 0 });
    expect(studyPaused.value).toBe(false);
    setStudyPaused(true);
    w.unmount();
    mounted = [];
    expect(studyPaused.value).toBe(false);
  });
});

describe('a pause', () => {
  it('is time away, and outlasts a return to the window', () => {
    vi.setSystemTime(Date.now() + 86_400_000); // clear of the time away recorded by the tests above
    const start = Date.now();
    setStudyPaused(true);
    vi.advanceTimersByTime(3000);
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(isAway()).toBe(true);
    vi.advanceTimersByTime(2000);
    setStudyPaused(false);
    vi.advanceTimersByTime(1000);
    expect(isAway()).toBe(false);
    expect(awayMsSince(start)).toBe(5000);
  });

  it('keeps keys from the page, except the release of one already held', () => {
    mounted.push(mount(StudyPauseScrim));
    const seen: string[] = [];
    const listen = (e: KeyboardEvent) => seen.push(`${e.type} ${e.code}`);
    const key = (type: string, code: string, repeat = false) =>
      document.body.dispatchEvent(new KeyboardEvent(type, { code, repeat, bubbles: true }));
    document.addEventListener('keydown', listen);
    document.addEventListener('keyup', listen);
    key('keydown', 'KeyA');
    setStudyPaused(true);
    key('keydown', 'KeyA', true);
    key('keyup', 'KeyA');
    key('keydown', 'KeyB');
    key('keyup', 'KeyB');
    setStudyPaused(false);
    key('keydown', 'KeyC');
    document.removeEventListener('keydown', listen);
    document.removeEventListener('keyup', listen);
    expect(seen).toEqual(['keydown KeyA', 'keyup KeyA', 'keydown KeyC']);
  });
});
