import { DataShape, DataShapeName, FieldType } from '@vue-skuilder/common';

export const GeoLocateDataShape: DataShape = {
  name: DataShapeName.GEO_Locate,
  fields: [
    // URL of the zone pack, relative to the site root (see setGeoPackBase)
    { name: 'pack', type: FieldType.STRING },
    // id of the feature to find
    { name: 'feature', type: FieldType.STRING },
    // its name, so the prompt doesn't wait on the pack
    { name: 'prompt', type: FieldType.STRING },
    // 'roads' draws unlabelled roads; 'blank' draws land and water only
    { name: 'context', type: FieldType.STRING },
  ],
};
