import type { GeoFeature, GeoPack } from '../pack';
import type { ZoneMap } from '../zoneMap';

export interface FrameResult {
  ok: boolean;
  text: string;
}

/** What a card gets to work with once its map is up. */
export interface GeoStage {
  map: ZoneMap;
  pack: GeoPack;
  /** look up a feature; throws if the pack lacks it */
  feature: (id: string) => GeoFeature;
}
