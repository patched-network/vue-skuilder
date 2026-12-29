// Master DataShape barrel - aggregates all course shapes for backend use
import { DataShape } from '@vue-skuilder/common';

// Math course shapes
import { 
  SingleDigitAdditionDataShape,
  EqualityTestDataShape,
  NumberBondDataShape,
  BridgeTenDataShape,
  DecadeFactDataShape,
} from './math/shapes.js';

// Default course shapes  
import { BlanksCardDataShapes } from './default/questions/fillIn/shapes.js';

// Geo course shapes
import { GeoChoiceDataShape, GeoDriveDataShape, GeoLocateDataShape } from './geo/shapes.js';

// Re-export individual shapes
export { 
  SingleDigitAdditionDataShape,
  EqualityTestDataShape,
  NumberBondDataShape,
  BridgeTenDataShape,
  DecadeFactDataShape,
} from './math/shapes.js';

export { BlanksCardDataShapes } from './default/questions/fillIn/shapes.js';

export { GeoChoiceDataShape, GeoDriveDataShape, GeoLocateDataShape } from './geo/shapes.js';

// TODO: Add other course barrel exports as they are created:
// export * from './french/shapes.js';
// export * from './chess/shapes.js';
// export * from './piano/shapes.js';
// export * from './pitch/shapes.js';
// export * from './typing/shapes.js';
// export * from './word-work/shapes.js';
// export * from './sightsing/shapes.js';

// Collect all shapes into a single array for backend consumption
const MATH_SHAPES = [
  SingleDigitAdditionDataShape,
  EqualityTestDataShape,
  NumberBondDataShape,
  BridgeTenDataShape,
  DecadeFactDataShape,
];

const DEFAULT_SHAPES = BlanksCardDataShapes; // Already an array

export const ALL_DATA_SHAPES: DataShape[] = [
  ...MATH_SHAPES,
  ...DEFAULT_SHAPES,
  GeoLocateDataShape,
  GeoChoiceDataShape,
  GeoDriveDataShape,
  // TODO: Add other course shapes as they are refactored
];