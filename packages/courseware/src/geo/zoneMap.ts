import type {
  GeoJSONSource,
  GeoJSONSourceSpecification,
  Map as MapLibreMap,
  MapMouseEvent,
  Marker,
} from 'maplibre-gl';
import { Bounds, boundsOf, containsBounds, framingZoom, unionBounds } from './geometry';
import { placeLabels } from './labels';
import type { Geometry, GeoPack, Position } from './pack';

export interface Highlight {
  geom: Geometry;
  color: string;
}

export interface MapLabel {
  text: string;
  at: Position;
  strong?: boolean;
  /** left off when there's no room for it */
  optional?: boolean;
}

export interface ZoneMap {
  /** `touch`: by finger, so there was no hover beforehand to show what it would hit */
  onTap(cb: (at: Position, touch: boolean) => void): void;
  /** mouse position as it moves; undefined when it leaves the map */
  onHover(cb: (at: Position | undefined) => void): void;
  /** ground distance covered by `px` screen pixels at the current zoom */
  metres(px: number): number;
  highlight(items: Highlight[]): void;
  /** most important first: earlier labels get first pick of the space */
  label(items: MapLabel[]): void;
  showRoads(show: boolean): void;
  /**
   * Bring a geometry into view, framed by its surroundings (see framingZoom): pull back first if
   * it's off screen, then close in. Stays put if it's already well framed. Resolves when the map settles, however that
   * happens; never, if the map is destroyed on the way.
   */
  travelTo(geom: Geometry): Promise<void>;
  destroy(): void;
}

const LIGHT = { water: '#cfe0ea', land: '#f7f5ef', minor: '#dcd7cb', major: '#a8a294', edge: '#b3ac9c' };
const DARK = { water: '#16242e', land: '#2a2a27', minor: '#45433e', major: '#77736a', edge: '#5d594f' };

/** Even with nowhere to go, the learner gets a beat to look again. */
const STILL_MS = 900;
const PULL_BACK_MS = 1000;
const CLOSE_IN_MS = 1300;
/** Zoom levels off ideal that aren't worth moving for. */
const NEAR_ENOUGH = 0.75;

const ROAD_WEIGHT: Record<string, number> = { motorway: 5, trunk: 5, primary: 4, secondary: 3, tertiary: 2 };

type Collection = Exclude<GeoJSONSourceSpecification['data'], string>;

const collect = (items: { geom: Geometry | null; props?: Record<string, unknown> }[]): Collection => ({
  type: 'FeatureCollection',
  features: items.flatMap(({ geom, props }) =>
    geom ? [{ type: 'Feature' as const, geometry: geom, properties: props ?? {} }] : []
  ),
});

/**
 * An unlabelled map of a zone, drawn from its pack alone: no tile server, no fonts, no network.
 * MapLibre is loaded on first use, so courses without maps never fetch it.
 */
export async function createZoneMap(el: HTMLElement, pack: GeoPack, dark: boolean): Promise<ZoneMap> {
  const [{ default: maplibregl }] = await Promise.all([
    import('maplibre-gl'),
    import('maplibre-gl/dist/maplibre-gl.css'),
  ]);
  const c = dark ? DARK : LIGHT;
  const source = (data: Collection) => ({ type: 'geojson' as const, data });
  const { context } = pack;

  const map: MapLibreMap = new maplibregl.Map({
    container: el,
    bounds: pack.bbox,
    fitBoundsOptions: { padding: 24 },
    maxZoom: 17,
    dragRotate: false,
    pitchWithRotate: false,
    keyboard: false, // it only works while the canvas has focus; see onKey
    // A tap is an answer, so the first click of a double-click would already have been graded.
    doubleClickZoom: false,
    attributionControl: { compact: false, customAttribution: pack.attribution },
    style: {
      version: 8,
      sources: {
        land: source(collect([{ geom: context.land }])),
        water: source(collect([{ geom: context.water }])),
        boundary: source(collect([{ geom: context.boundary }])),
        roads: source(collect(context.roads.map((r) => ({ geom: r.geom, props: { w: ROAD_WEIGHT[r.c] ?? 1 } })))),
        marks: source(collect([])),
      },
      layers: [
        { id: 'sea', type: 'background', paint: { 'background-color': c.water } },
        { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': c.land } },
        { id: 'water', type: 'fill', source: 'water', paint: { 'fill-color': c.water } },
        {
          id: 'boundary',
          type: 'line',
          source: 'boundary',
          paint: { 'line-color': c.edge, 'line-dasharray': [3, 3] },
        },
        {
          id: 'roads',
          type: 'line',
          source: 'roads',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': ['case', ['>=', ['get', 'w'], 3], c.major, c.minor],
            'line-width': [
              'interpolate',
              ['linear'],
              ['zoom'],
              8,
              ['*', 0.35, ['get', 'w']],
              16,
              ['*', 2.2, ['get', 'w']],
            ],
          },
        },
        {
          id: 'mark-areas',
          type: 'fill',
          source: 'marks',
          filter: ['==', ['geometry-type'], 'Polygon'],
          paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.3 },
        },
        {
          id: 'mark-lines',
          type: 'line',
          source: 'marks',
          filter: ['!=', ['geometry-type'], 'Point'],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': ['get', 'color'], 'line-width': 5 },
        },
        {
          id: 'mark-points',
          type: 'circle',
          source: 'marks',
          filter: ['==', ['geometry-type'], 'Point'],
          paint: {
            'circle-color': ['get', 'color'],
            'circle-radius': 8,
            'circle-stroke-width': 2,
            'circle-stroke-color': '#fff',
          },
        },
      ],
    },
  });
  map.touchZoomRotate.disableRotation();
  // Trackpad scroll and pinch vary a lot between platforms, so zoom never depends on them.
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
    if (e.key === '+' || e.key === '=') map.zoomIn();
    else if (e.key === '-') map.zoomOut();
    else if (e.key === '0') map.fitBounds(pack.bbox, { padding: 24 });
  };
  window.addEventListener('keydown', onKey);

  let destroyed = false;
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // Markers are only pinned to a place; keeping them off each other is up to us.
  let labels: { marker: Marker; el: HTMLElement; w: number; h: number; optional?: boolean }[] = [];
  const clearLabels = () => {
    labels.forEach((l) => l.marker.remove());
    labels = [];
  };
  const arrangeLabels = () => {
    const offsets = placeLabels(
      labels.map(({ marker, w, h, optional }) => ({ ...map.project(marker.getLngLat()), w, h, optional }))
    );
    labels.forEach(({ marker, el: tag }, i) => {
      const offset = offsets[i];
      tag.style.visibility = offset ? 'visible' : 'hidden';
      if (offset) marker.setOffset(offset);
    });
  };
  // Per tap, not per device: a touchscreen laptop has both. Browsers follow a touch with imitation
  // mouse events, which count as part of it.
  let lastTouch = -Infinity;
  const touched = () => {
    lastTouch = performance.now();
  };
  el.addEventListener('touchstart', touched, { capture: true, passive: true });
  el.addEventListener('touchend', touched, { capture: true, passive: true });
  const byTouch = () => performance.now() - lastTouch < 700;

  // Zooming in makes room for labels that were left off.
  map.on('zoomend', arrangeLabels);

  await new Promise<void>((resolve) => map.once('load', () => resolve()));

  return {
    onTap(cb) {
      map.on('click', (e: MapMouseEvent) => cb([e.lngLat.lng, e.lngLat.lat], byTouch()));
    },
    onHover(cb) {
      map.on('mousemove', (e: MapMouseEvent) => {
        if (!byTouch()) cb([e.lngLat.lng, e.lngLat.lat]);
      });
      map.on('mouseout', () => {
        if (!byTouch()) cb(undefined);
      });
    },
    metres(px) {
      const { width, height } = el.getBoundingClientRect();
      const a = map.unproject([width / 2, height / 2]);
      const b = map.unproject([width / 2 + px, height / 2]);
      return a.distanceTo(b);
    },
    highlight(items) {
      (map.getSource('marks') as GeoJSONSource).setData(
        collect(items.map(({ geom, color }) => ({ geom, props: { color } })))
      );
    },
    label(items) {
      clearLabels();
      labels = items.map(({ text, at, strong, optional }) => {
        const tag = document.createElement('div');
        tag.className = strong ? 'geo-label geo-label--strong' : 'geo-label';
        tag.textContent = text;
        const marker = new maplibregl.Marker({ element: tag, anchor: 'center' }).setLngLat(at).addTo(map);
        return { marker, el: tag, w: tag.offsetWidth, h: tag.offsetHeight, optional };
      });
      arrangeLabels();
    },
    showRoads(show) {
      map.setLayoutProperty('roads', 'visibility', show ? 'visible' : 'none');
    },
    async travelTo(geom) {
      const target = boundsOf(geom);
      const v = map.getBounds();
      const view: Bounds = [v.getWest(), v.getSouth(), v.getEast(), v.getNorth()];
      const inView = containsBounds(view, target);
      const isPoint = target[0] === target[2] && target[1] === target[3];
      const zoomToFit = (b: Bounds, padding: number) =>
        map.cameraForBounds(b, { padding, maxZoom: 24 })?.zoom ?? map.getZoom();
      const zoom = framingZoom(zoomToFit(pack.bbox, 24), isPoint ? Infinity : zoomToFit(target, 0));

      if (inView && Math.abs(map.getZoom() - zoom) <= NEAR_ENOUGH) return pause(STILL_MS);

      const settle = (move: () => void) => {
        map.stop();
        // The learner may grab the map mid-flight; that ends the move too.
        const settled = new Promise<void>((resolve) => map.once('moveend', () => resolve()));
        move();
        return settled;
      };
      if (!inView) {
        const both = unionBounds(view, target);
        await settle(() => map.fitBounds(both, { padding: 24, duration: PULL_BACK_MS, linear: true }));
      }
      if (!destroyed) {
        const center: Position = [(target[0] + target[2]) / 2, (target[1] + target[3]) / 2];
        await settle(() => map.easeTo({ center, zoom, duration: CLOSE_IN_MS }));
      }
      // With reduced motion the moves are instant, so the thinking time has to come from here.
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) await pause(STILL_MS);
    },
    destroy() {
      destroyed = true;
      window.removeEventListener('keydown', onKey);
      clearLabels();
      map.remove();
    },
  };
}
