import { CourseWare } from '../CourseWare';
import { GeoChoice } from './questions/choice';
import { GeoDrive } from './questions/drive';
import { GeoLocate } from './questions/locate';

export { setGeoPackBase } from './pack';

const geo: CourseWare = new CourseWare('geo', [GeoLocate, GeoChoice, GeoDrive]);

export default geo;
