/**
 * Zone packs: the geometry behind a geography course.
 *
 * A pack holds every teachable feature of one zone (a city, a province) plus unlabelled context
 * to draw behind them. Cards carry a pack URL and a feature id, not geometry, so a course of
 * hundreds of cards fetches its geometry once.
 */

export type Position = [number, number]; // [lng, lat]

export type Geometry =
  | { type: 'Point'; coordinates: Position }
  | { type: 'LineString'; coordinates: Position[] }
  | { type: 'MultiLineString'; coordinates: Position[][] }
  | { type: 'Polygon'; coordinates: Position[][] }
  | { type: 'MultiPolygon'; coordinates: Position[][][] }
  | { type: 'GeometryCollection'; geometries: Geometry[] };

export interface GeoFeature {
  id: string;
  kind: string;
  name: string;
  aka?: string[];
  importance: number;
  rank: number;
  near?: string[];
  geom: Geometry;
}

/** A drive between two features, as the roads taken in order. */
export interface GeoRoute {
  id: string;
  a: string;
  b: string;
  roads: string[];
  distractors: string[];
  km: number;
  path: Geometry;
}

export interface GeoPack {
  zone: string;
  /** west, south, east, north */
  bbox: [number, number, number, number];
  attribution: string;
  context: {
    land: Geometry | null;
    water: Geometry | null;
    boundary: Geometry | null;
    /** `c` is the OSM highway class */
    roads: { c: string; geom: Geometry }[];
  };
  features: GeoFeature[];
  routes?: GeoRoute[];
}

let packBase: string | undefined;

/**
 * Where relative pack URLs resolve from. Defaults to the site root; an app served from a
 * subpath sets its own base before the first card renders.
 */
export function setGeoPackBase(base: string): void {
  packBase = base;
}

const cache = new Map<string, Promise<GeoPack>>();

export function loadGeoPack(path: string): Promise<GeoPack> {
  const url = new URL(path, new URL(packBase ?? '/', window.location.origin)).href;
  let pack = cache.get(url);
  if (!pack) {
    pack = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`[geo] pack ${url}: ${r.status}`);
      return r.json() as Promise<GeoPack>;
    });
    // A failed fetch shouldn't stick: the next card tries again.
    pack.catch(() => cache.delete(url));
    cache.set(url, pack);
  }
  return pack;
}
