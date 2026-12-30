/**
 * Whether the learner is here (page visible, window focused), and when they weren't. One record per
 * page, so every clock agrees on what counts as time away.
 */

const spans: { from: number; to: number }[] = [];
let awayFrom: number | null = null;
let hasBeenFocused = false;
let listening = false;

function sync() {
  if (!listening) {
    listening = true;
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    document.addEventListener('visibilitychange', sync);
  }
  const focused = document.hasFocus();
  hasBeenFocused ||= focused;
  // Some embedded web views may not report focus until first touched, so lack of it only counts
  // once it has been seen.
  const away = document.hidden || (hasBeenFocused && !focused);
  if (away) {
    awayFrom ??= Date.now();
  } else if (awayFrom !== null) {
    spans.push({ from: awayFrom, to: Date.now() });
    awayFrom = null;
  }
}

/** Is the learner away right now? */
export function isAway(): boolean {
  sync();
  return awayFrom !== null;
}

/** How much of the time since `since` (epoch ms) the learner was away, in ms. Recorded from the first call to this module. */
export function awayMsSince(since: number): number {
  sync();
  const now = Date.now();
  const all = awayFrom === null ? spans : [...spans, { from: awayFrom, to: now }];
  return all.reduce((sum, { from, to }) => sum + Math.max(0, to - Math.max(from, since)), 0);
}
