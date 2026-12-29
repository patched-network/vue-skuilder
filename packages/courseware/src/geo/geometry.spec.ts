import { describe, expect, it } from 'vitest';
import { boundsOf, circle, containsBounds, distanceM, framingZoom, gradeTap, labelOnRoute, labelPoint, pickFeature, unionBounds } from './geometry';
import type { GeoFeature, Geometry } from './pack';

// Two parallel east-west streets, ~111 m apart, near Summerside.
const street = (id: string, lat: number): GeoFeature => ({
  id,
  kind: 'street',
  name: id,
  importance: 0.5,
  rank: 1,
  geom: { type: 'LineString', coordinates: [[-63.8, lat], [-63.79, lat]] },
});
const water = street('water', 46.39);
const first = street('first', 46.391);
const streets = [water, first];

const square: Geometry = {
  type: 'Polygon',
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]], [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6], [0.4, 0.4]]],
};

describe('distanceM', () => {
  it('measures to the segment, not just its ends', () => {
    expect(distanceM([-63.795, 46.391], water.geom)).toBeCloseTo(111.1, 0);
  });
  it('is 0 inside an area, but not inside its hole', () => {
    expect(distanceM([0.2, 0.2], square)).toBe(0);
    expect(distanceM([0.5, 0.5], square)).toBeGreaterThan(1000);
  });
});

describe('gradeTap', () => {
  it('accepts a tap within a finger of the target', () => {
    const g = gradeTap([-63.795, 46.3902], water, streets, 40, false);
    expect(g).toMatchObject({ ok: true, hit: 'water', score: 1 });
  });

  it('names the street that was tapped instead', () => {
    const g = gradeTap([-63.795, 46.391], water, streets, 40, false);
    expect(g).toMatchObject({ ok: false, hit: 'first' });
    expect(g.score).toBeGreaterThan(0);
    expect(g.score).toBeLessThan(1);
  });

  it('refuses a zoomed-out tap that is clearly on the neighbour', () => {
    // Water is inside this fat finger's reach, but First is where the tap landed.
    expect(gradeTap([-63.795, 46.391], water, streets, 150, false)).toMatchObject({ ok: false, hit: 'first' });
  });

  it('goes by distance alone on a blank map', () => {
    expect(gradeTap([-63.795, 46.391], water, streets, 40, true).ok).toBe(true);
    expect(gradeTap([-63.795, 46.4], water, streets, 40, true).ok).toBe(false);
  });

  it('gives nothing for a tap across town', () => {
    expect(gradeTap([-63.7, 46.39], water, streets, 40, false).score).toBe(0);
  });
});

describe('pickFeature', () => {
  it('takes the nearest in reach, or nothing', () => {
    expect(pickFeature([-63.795, 46.3903], streets, 'street', 100)).toBe(water);
    expect(pickFeature([-63.795, 46.3907], streets, 'street', 100)).toBe(first);
    expect(pickFeature([-63.795, 46.395], streets, 'street', 100)).toBeUndefined();
  });

  it('decides the grade when it was shown to the learner', () => {
    // Near enough to Water for an unaided tap, but First was lit.
    const tap: [number, number] = [-63.795, 46.39052];
    expect(gradeTap(tap, water, streets, 100, false).ok).toBe(true);
    expect(gradeTap(tap, water, streets, 100, false, first)).toMatchObject({ ok: false, hit: 'first' });
  });
});

describe('labelPoint', () => {
  it('sits on a line', () => {
    expect(distanceM(labelPoint(water.geom), water.geom)).toBe(0);
  });
});

describe('circle', () => {
  it('has its radius on the ground', () => {
    const c = circle([-63.8, 46.4], 250);
    expect(distanceM([-63.8, 46.4], c)).toBe(0);
    expect(distanceM(labelPoint(c), { type: 'Point', coordinates: [-63.8, 46.4] })).toBeLessThan(5);
    const edge = c.type === 'Polygon' ? c.coordinates[0][0] : c;
    expect(distanceM([-63.8, 46.4], { type: 'Point', coordinates: edge as [number, number] })).toBeCloseTo(250, 0);
  });
});

describe('labelOnRoute', () => {
  it('names a road where the route uses it', () => {
    const route: Geometry = { type: 'LineString', coordinates: [[-63.799, 46.39], [-63.798, 46.39], [-63.798, 46.395]] };
    expect(labelOnRoute(route, water.geom)).toEqual([-63.798, 46.39]);
  });
});

describe('bounds', () => {
  it('unites and contains', () => {
    const [a, b] = [boundsOf(water.geom), boundsOf(first.geom)];
    expect(a).toEqual([-63.8, 46.39, -63.79, 46.39]);
    expect(containsBounds(a, b)).toBe(false);
    expect(containsBounds(unionBounds(a, b), b)).toBe(true);
  });
});

describe('framingZoom', () => {
  const fillAt = (home: number, fill: number) => 2 ** (framingZoom(home, fill) - fill);

  it('sits halfway between the zone and the target', () => {
    expect(framingZoom(10, 14)).toBe(12);
  });
  it('keeps small targets visible and large ones in context', () => {
    expect(fillAt(8, 18)).toBeCloseTo(0.12);
    expect(fillAt(8, 9)).toBeCloseTo(0.6);
  });
  it('never pulls back past the zone', () => {
    expect(framingZoom(10, 10.2)).toBe(10);
  });
  it('shows a point by its surroundings', () => {
    expect(framingZoom(11, Infinity)).toBe(13);
  });
});
