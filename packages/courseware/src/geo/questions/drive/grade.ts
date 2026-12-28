import type { TaggedPerformance } from '@vue-skuilder/common';

/**
 * Credit each road of a drive separately, under its own id: full marks in its right place, half
 * for being on the route but out of order, none if missed.
 */
export function gradeDrive(chose: string[], roads: string[]): { ok: boolean; performance: TaggedPerformance } {
  const scores = roads.map((r, i) => (chose[i] === r ? 1 : chose.includes(r) ? 0.5 : 0));
  const mean = scores.reduce((a: number, b) => a + b, 0) / roads.length;
  return {
    ok: chose.length === roads.length && scores.every((s) => s === 1),
    performance: { _global: mean, ...Object.fromEntries(roads.map((r, i) => [r, scores[i]])) },
  };
}
