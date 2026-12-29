/** A label to place, in screen pixels: the point it names, and its own size. */
export interface LabelBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** left off rather than allowed to overlap */
  optional?: boolean;
}

/** From the named point to the label's centre. */
export type LabelOffset = [number, number];

type Rect = [number, number, number, number];

/** Clear of the dot being named. */
const GAP = 11;
/** Breathing room between labels. */
const MARGIN = 2;

const rectAt = (b: LabelBox, [dx, dy]: LabelOffset): Rect => [
  b.x + dx - b.w / 2 - MARGIN,
  b.y + dy - b.h / 2 - MARGIN,
  b.x + dx + b.w / 2 + MARGIN,
  b.y + dy + b.h / 2 + MARGIN,
];

const overlap = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

/**
 * Place labels so they don't cover each other, or the points of the ones that must show. Earlier
 * labels get first pick. Each tries above, below, right, then left of its point. With no room,
 * an optional label is dropped (null) and a required one takes the least bad side.
 */
export function placeLabels(boxes: LabelBox[]): (LabelOffset | null)[] {
  const dots = boxes
    .filter((b) => !b.optional)
    .map((b): Rect => [b.x - GAP + 3, b.y - GAP + 3, b.x + GAP - 3, b.y + GAP - 3]);
  const placed: Rect[] = [];

  return boxes.map((b) => {
    const sides: LabelOffset[] = [
      [0, -(GAP + b.h / 2)],
      [0, GAP + b.h / 2],
      [GAP + b.w / 2, 0],
      [-(GAP + b.w / 2), 0],
    ];
    let best = sides[0];
    let bestCost = Infinity;
    for (const side of sides) {
      const r = rectAt(b, side);
      const cost = [...placed, ...dots].reduce((sum, p) => sum + overlap(r, p), 0);
      if (cost < bestCost) {
        best = side;
        bestCost = cost;
      }
    }
    if (bestCost > 0 && b.optional) return null;
    placed.push(rectAt(b, best));
    return best;
  });
}
