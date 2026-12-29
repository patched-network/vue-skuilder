import { DataShape, DataShapeName, FieldType } from '@vue-skuilder/common';

export const GeoChoiceDataShape: DataShape = {
  name: DataShapeName.GEO_Choice,
  fields: [
    // URL of the zone pack, relative to the site root (see setGeoPackBase)
    { name: 'pack', type: FieldType.STRING },
    // 'name': what is the highlighted feature called? 'crosses': which of these meets it?
    { name: 'ask', type: FieldType.STRING },
    // id of the highlighted feature
    { name: 'feature', type: FieldType.STRING },
    // id of the right option
    { name: 'answer', type: FieldType.STRING },
    // ids of the wrong options, comma-separated
    { name: 'distractors', type: FieldType.STRING },
  ],
};
