import { DataShape, DataShapeName, FieldType } from '@vue-skuilder/common';

export const GeoDriveDataShape: DataShape = {
  name: DataShapeName.GEO_Drive,
  fields: [
    // URL of the zone pack, relative to the site root (see setGeoPackBase)
    { name: 'pack', type: FieldType.STRING },
    // id of a route in the pack
    { name: 'route', type: FieldType.STRING },
  ],
};
