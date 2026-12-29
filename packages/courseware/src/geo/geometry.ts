import type { GeoFeature, Geometry, Position } from './pack';

const M_PER_DEG_LAT = 111132;
const mPerDegLng = (lat: number) => 111320 * Math.cos((lat * Math.PI) / 180);

/** Every ring or line of a geometry. A point is a zero-length line. */
export function paths(g: Geometry): Position[][] {
  switch (g.type) {
    case 'Point':
      return [[g.coordinates, g.coordinates]];
    case 'LineString':
      return [g.coordinates];
    case 'MultiLineString':
    case 'Polygon':
      return g.coordinates;
    case 'MultiPolygon':
      return g.coordinates.flat();
    case 'GeometryCollection':
      return g.geometries.flatMap(paths);
  }
}

const isArea = (g: Geometry) => g.type === 'Polygon' || g.type === 'MultiPolygon';

function inside([x, y]: Position, g: Geometry): boolean {
  let odd = false;
  for (const ring of paths(g)) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) odd = !odd;
    }
  }
  return odd;
}

/** Metres from a point to a geometry; 0 inside an area. Flat-earth, fine at province scale. */
export function distanceM(p: Position, g: Geometry): number {
  if (isArea(g) && inside(p, g)) return 0;
  const kx = mPerDegLng(p[1]);
  let best = Infinity;
  for (const path of paths(g)) {
    for (let i = 1; i < path.length; i++) {
      const px = (p[0] - path[i - 1][0]) * kx;
      const py = (p[1] - path[i - 1][1]) * M_PER_DEG_LAT;
      const dx = (path[i][0] - path[i - 1][0]) * kx;
      const dy = (path[i][1] - path[i - 1][1]) * M_PER_DEG_LAT;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(px - t * dx, py - t * dy));
    }
  }
  return best;
}

/** west, south, east, north */
export type Bounds = [number, number, number, number];

export function boundsOf(g: Geometry): Bounds {
  const all = paths(g).flat();
  const xs = all.map((c) => c[0]);
  const ys = all.map((c) => c[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export const unionBounds = (a: Bounds, b: Bounds): Bounds => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];

export const containsBounds = (outer: Bounds, inner: Bounds): boolean =>
  outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];

/** Share of the map a revealed target spans: enough to see its shape, without losing where it is. */
const MIN_FILL = 0.12;
const MAX_FILL = 0.6;
/** A point has no shape to show, so it's all context: this many zoom levels in from the whole zone. */
const POINT_ZOOM_IN = 2;

/**
 * The zoom that shows a target both in detail and in its surroundings: halfway between the one
 * that fits the whole zone and the one where the target fills the map, within the limits above.
 *
 * @param home zoom that fits the zone
 * @param fill zoom at which the target fills the map; Infinity for a point
 */
export function framingZoom(home: number, fill: number): number {
  if (!Number.isFinite(fill)) return home + POINT_ZOOM_IN;
  const halfway = (home + fill) / 2;
  const framed = Math.min(fill + Math.log2(MAX_FILL), Math.max(fill + Math.log2(MIN_FILL), halfway));
  return Math.max(home, framed);
}

/** Somewhere sensible to hang a label. */
export function labelPoint(g: Geometry): Position {
  if (g.type === 'Point') return g.coordinates;
  const longest = paths(g).reduce((a, b) => (b.length > a.length ? b : a));
  if (!isArea(g)) return longest[longest.length >> 1];
  const xs = longest.map((c) => c[0]);
  const ys = longest.map((c) => c[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

/** The vertex of a geometry nearest a point. */
export function nearestVertex(p: Position, g: Geometry): Position {
  let best = p;
  let bestM = Infinity;
  for (const v of paths(g).flat()) {
    const d = distanceM(p, { type: 'Point', coordinates: v });
    if (d < bestM) {
      best = v;
      bestM = d;
    }
  }
  return best;
}

/** Where to name a road on a route: midway along the stretch that uses it. */
export function labelOnRoute(route: Geometry, road: Geometry): Position {
  const shared = paths(route)
    .flat()
    .filter((v) => distanceM(v, road) < 15);
  return shared.length ? shared[shared.length >> 1] : labelPoint(road);
}

/** A circle on the ground, as a polygon. */
export function circle([lng, lat]: Position, radiusM: number): Geometry {
  const ring = Array.from({ length: 49 }, (_, i): Position => {
    const t = (i / 48) * 2 * Math.PI;
    return [lng + (radiusM * Math.cos(t)) / mPerDegLng(lat), lat + (radiusM * Math.sin(t)) / M_PER_DEG_LAT];
  });
  return { type: 'Polygon', coordinates: [ring] };
}

export interface TapGrade {
  ok: boolean;
  /** metres from the tap to the target */
  distM: number;
  /** the same-kind feature nearest the tap; the target itself when `ok` */
  hit: string;
  /** 0..1 */
  score: number;
}

/** How close counts, in metres, where there is nothing drawn to aim at. */
const BLANK_REACH_M: Record<string, number> = { street: 250, landmark: 250, route: 3000, community: 3000 };

/** How far off a tap can land when it's graded on distance alone. */
export function reachM(kind: string, slackM: number): number {
  return Math.max(slackM, BLANK_REACH_M[kind] ?? 0);
}

/** The feature a pointer is on: the nearest of `kind` within `slackM`, if any. */
export function pickFeature(
  at: Position,
  features: GeoFeature[],
  kind: string,
  slackM: number
): GeoFeature | undefined {
  let best: GeoFeature | undefined;
  let bestM = slackM;
  for (const f of features) {
    if (f.kind !== kind) continue;
    const d = distanceM(at, f.geom);
    if (d <= bestM) {
      best = f;
      bestM = d;
    }
  }
  return best;
}

/**
 * Grade a tap.
 *
 * With roads drawn, the learner is choosing among visible lines: the target has to be within a
 * finger's width (`slackM`) and not clearly beaten by another feature. On a blank map there is
 * nothing to choose from, so it's distance alone.
 *
 * `picked` is the feature that was lit under the pointer, when the view shows one. The learner
 * saw what they were choosing, so it decides the answer outright.
 */
export function gradeTap(
  tap: Position,
  target: GeoFeature,
  features: GeoFeature[],
  slackM: number,
  blank: boolean,
  picked?: GeoFeature
): TapGrade {
  const distM = distanceM(tap, target.geom);
  let hit = target;
  let hitM = distM;
  for (const f of features) {
    if (f.kind !== target.kind || f === target) continue;
    const d = distanceM(tap, f.geom);
    if (d < hitM) {
      hit = f;
      hitM = d;
    }
  }
  const reach = reachM(target.kind, slackM);
  // A point has no extent to aim at, even with roads drawn.
  const byDistance = blank || target.geom.type === 'Point';
  const ok = picked ? picked === target : byDistance ? distM <= reach : distM <= slackM && distM <= hitM + slackM / 2;
  // Near misses keep a little credit, fading to nothing over 8x the reach.
  const score = ok ? 1 : Math.max(0, 0.6 * (1 - distM / (8 * Math.max(reach, 250))));
  return { ok, distM: Math.round(distM), hit: ok ? target.id : (picked ?? hit).id, score: +score.toFixed(2) };
}
