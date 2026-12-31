// MapLibre with its stylesheet, as one lazy chunk: import this dynamically. The CSS has to be a
// static import of a JS chunk. The library build drops a bare `import('x.css')` without a word.
import 'maplibre-gl/dist/maplibre-gl.css';
import maplibregl from 'maplibre-gl';

export default maplibregl;
