import type * as Leaflet from 'leaflet';

declare module 'leaflet' {
  interface ZoomPanOptions {
    // Leaflet supports forcing a view reset, but its public typings omit this option.
    reset?: boolean;
  }

  interface PolylineOptions {
    altitudes?: Array<number | null>;
    trailWatchId?: string;
    trailHalo?: boolean;
  }

  interface Canvas {
    // The altitude renderer delegates ordinary paths to Leaflet's internal renderer.
    _updatePoly(layer: Leaflet.Polyline, closed: boolean): void;
  }
}

declare global {
  interface Window {
    L?: typeof Leaflet;
  }
}
