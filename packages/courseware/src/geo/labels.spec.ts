import { describe, expect, it } from 'vitest';
import { LabelBox, LabelOffset, placeLabels } from './labels';

const label = (x: number, y: number, optional = false): LabelBox => ({ x, y, w: 100, h: 20, optional });

const collide = (a: LabelBox, [ax, ay]: LabelOffset, b: LabelBox, [bx, by]: LabelOffset) =>
  Math.abs(a.x + ax - b.x - bx) < (a.w + b.w) / 2 && Math.abs(a.y + ay - b.y - by) < (a.h + b.h) / 2;

describe('placeLabels', () => {
  it('puts a lone label above its point', () => {
    const [[dx, dy]] = placeLabels([label(200, 200)]) as LabelOffset[];
    expect(dx).toBe(0);
    expect(dy).toBeLessThan(0);
  });

  it('moves neighbours to another side instead of overlapping', () => {
    const boxes = [label(200, 200), label(215, 200)];
    const [a, b] = placeLabels(boxes) as LabelOffset[];
    expect(collide(boxes[0], a, boxes[1], b)).toBe(false);
  });

  it('never overlaps in a crowd: optional labels drop out, the first keeps its place', () => {
    const boxes = [label(200, 200), ...Array.from({ length: 12 }, (_, i) => label(195 + i * 3, 205 - i * 2, true))];
    const at = placeLabels(boxes);
    expect(at[0]).not.toBeNull();
    expect(at.some((o) => o === null)).toBe(true);
    at.forEach((a, i) =>
      at.forEach((b, j) => {
        if (i < j && a && b) expect(collide(boxes[i], a, boxes[j], b)).toBe(false);
      })
    );
  });

  it('always shows required labels', () => {
    expect(placeLabels(Array.from({ length: 8 }, () => label(200, 200)))).not.toContain(null);
  });
});
