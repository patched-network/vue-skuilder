import { describe, expect, it } from 'vitest';
import { gradeDrive } from './grade';

const roads = ['street:a', 'street:b', 'street:c'];

describe('gradeDrive', () => {
  it('is right only with every road in order', () => {
    expect(gradeDrive(roads, roads)).toEqual({
      ok: true,
      performance: { _global: 1, 'street:a': 1, 'street:b': 1, 'street:c': 1 },
    });
  });

  it('gives half for the right road in the wrong place', () => {
    const { ok, performance } = gradeDrive(['street:b', 'street:a', 'street:c'], roads);
    expect(ok).toBe(false);
    expect(performance).toMatchObject({ 'street:a': 0.5, 'street:b': 0.5, 'street:c': 1 });
    expect(performance._global).toBeCloseTo(2 / 3);
  });

  it('blames only the road that was missed', () => {
    const { performance } = gradeDrive(['street:a', 'street:x', 'street:c'], roads);
    expect(performance).toMatchObject({ 'street:a': 1, 'street:b': 0, 'street:c': 1 });
    expect(performance).not.toHaveProperty('street:x');
  });
});
