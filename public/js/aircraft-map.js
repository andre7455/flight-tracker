import {
  feet,
  kilometers,
  number,
  flightName,
  isCurrentFlight,
  isFreshTimestamp,
  altitudeTrailSegments,
  altitudeGradientStops,
  ageLabel,
} from './flight-utils.mjs';

export function createAircraftMap({
  getFlights,
  getSelected,
  getSnapshotTime,
  onSelect,
  onViewChange,
  notice,
}) {
  if (!window.L) {
    /** @type {HTMLElement} */ (document.querySelector('#map-fallback')).hidden = false;
    notice('Map assets could not load. You can still browse the flight list.');
    return null;
  }

  const { L } = window;
  const map = L.map('map', {
    zoomControl: false,
    minZoom: 2,
    maxZoom: 12,
    maxBounds: [
      [-85, -180],
      [85, 180],
    ],
    maxBoundsViscosity: 1,
    preferCanvas: true,
  }).setView([49, 10], 5);
  let following = false;
  let centering = false;

  let tileErrors = 0;
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    noWrap: true,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
  }).addTo(map);
  function onTileError() {
    tileErrors += 1;
    if (tileErrors === 4) {
      notice(
        'Some map tiles could not load. Check your internet connection; flight data may still be available.',
      );
    }
  }

  function setFollowing(enabled) {
    following = Boolean(enabled && getSelected());
    // Follow-mode zoom gestures stay centered instead of anchoring at the pointer.
    map.options.scrollWheelZoom = following ? 'center' : true;
    map.options.doubleClickZoom = following ? 'center' : true;
    map.options.touchZoom = following ? 'center' : true;
  }

  function centerOnSelected() {
    if (!following || centering) return;
    const flight = getFlights().find(
      (flightItem) => flightItem.icao24 === getSelected(),
    );
    if (
      !flight
      || (!flight.stale
        && (!isCurrentFlight(flight)
          || !isFreshTimestamp(flight.snapshotTime ?? getSnapshotTime())))
    ) return;
    const target = L.latLng(flight.latitude, flight.longitude);
    if (map.getCenter().equals(target, 0.000001)) return;
    centering = true;
    try {
      map.setView(target, map.getZoom(), { animate: false, reset: true });
    } finally {
      centering = false;
    }
  }

  // Keep a single path per coverage run; blend on canvas instead of adding
  // thousands of short, flat-colored Leaflet layers.
  // Leaflet's canvas extension point and geometry are private API.
  const updatePolyKey = '_updatePoly';
  const AltitudeCanvas = L.Canvas.extend({
    [updatePolyKey](layer, closed) {
      if (!layer.options.altitudes) {
        const { _updatePoly: updatePoly } = L.Canvas.prototype;
        updatePoly.call(this, layer, closed);
        return;
      }
      const { _parts: parts, _rings: rings } = layer;
      if (!parts.length) return;
      const [points] = rings;
      const { _ctx: ctx } = this;
      ctx.save();
      ctx.globalAlpha = layer.options.opacity;
      ctx.lineWidth = layer.options.weight;
      ctx.lineCap = 'round';
      ctx.setLineDash([]);
      for (let i = 1; i < points.length; i += 1) {
        const start = points[i - 1];
        const end = points[i];
        if (!start.equals(end)) {
          const gradient = ctx.createLinearGradient(start.x, start.y, end.x, end.y);
          altitudeGradientStops(
            layer.options.altitudes[i - 1],
            layer.options.altitudes[i],
          ).forEach(([offset, color]) => {
            gradient.addColorStop(offset, color);
          });
          ctx.strokeStyle = gradient;
          ctx.beginPath();
          ctx.moveTo(start.x, start.y);
          ctx.lineTo(end.x, end.y);
          ctx.stroke();
        }
      }
      ctx.restore();
    },
  });

  const trailRenderer = new AltitudeCanvas();

  const trailLayer = L.layerGroup().addTo(map);

  let trailSignature = null;

  function setTrails(watches) {
    const signature = JSON.stringify(
      watches.map((watch) => [watch.id, watch.trail || []]),
    );
    if (signature === trailSignature) return;
    trailSignature = signature;
    trailLayer.clearLayers();
    watches.forEach((watch) => {
      altitudeTrailSegments(watch.trail || []).forEach((segment) => {
        /** @type {import('leaflet').PolylineOptions} */
        const style = {
          renderer: trailRenderer,
          interactive: false,
          lineCap: 'round',
          smoothFactor: 0,
          trailWatchId: watch.id,
        };
        // A continuous pale halo keeps the dark end of the scale readable.
        L.polyline(segment.points, {
          ...style,
          color: '#fff',
          weight: 5,
          opacity: 0.55,
          trailHalo: true,
        }).addTo(trailLayer);
        L.polyline(segment.points, {
          ...style,
          altitudes: segment.altitudes,
          weight: 3,
          opacity: 0.95,
        }).addTo(trailLayer);
      });
    });
    /** @type {HTMLElement} */ (document.querySelector('#altitude-legend')).hidden = !watches.some((watch) => watch.trail?.length >= 2);
  }

  const planePath = new Path2D(
    'M0 -11 L2 -5 L2 -2 L10 3 L10 5 L2 2 L2 7 L5 9 L5 11 L0 9 L-5 11 L-5 9 L-2 7 L-2 2 L-10 5 L-10 3 L-2 -2 L-2 -5 Z',
  );

  const aircraftPane = map.createPane('aircraft');

  // One canvas keeps even dense airspaces responsive without thousands of DOM markers.
  const AircraftLayer = L.Layer.extend({
    onAdd(mapInstance) {
      this.canvas = L.DomUtil.create('canvas', 'aircraft-canvas');
      Object.assign(this.canvas.style, {
        position: 'absolute',
        pointerEvents: 'none',
      });
      aircraftPane.appendChild(this.canvas);
      this.tooltip = L.tooltip({
        className: 'aircraft-tooltip',
        direction: 'top',
        offset: [0, -12],
      });
      this.points = [];
      this.frame = null;
      this.hovered = null;
      mapInstance.on('move zoom resize viewreset', this.redraw, this);
      mapInstance.on('click', this.click, this);
      mapInstance.on('mousemove', this.hover, this);
      mapInstance.on('mouseout', this.clearHover, this);
      this.prioritizeAircraft = (event) => {
        if (mapInstance.dragging?.moved() || mapInstance.boxZoom?.moved()) return;
        const flight = this.nearest(mapInstance.mouseEventToContainerPoint(event));
        if (!flight) return;
        // An airport directly underneath must not consume the aircraft click.
        event.preventDefault();
        event.stopImmediatePropagation();
        onSelect(flight.icao24);
      };
      mapInstance
        .getContainer()
        .addEventListener('click', this.prioritizeAircraft, true);
      this.redraw();
    },
    onRemove(mapInstance) {
      mapInstance.off('move zoom resize viewreset', this.redraw, this);
      mapInstance.off('click', this.click, this);
      mapInstance.off('mousemove', this.hover, this);
      mapInstance.off('mouseout', this.clearHover, this);
      mapInstance
        .getContainer()
        .removeEventListener('click', this.prioritizeAircraft, true);
      this.clear();
      this.canvas.remove();
    },
    redraw() {
      if (this.frame != null) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = null;
        this.draw();
      });
    },
    clearHover() {
      this.hovered = null;
      this.tooltip.remove();
      map.getContainer().style.cursor = '';
    },
    clear() {
      if (this.frame != null) cancelAnimationFrame(this.frame);
      this.frame = null;
      this.points = [];
      this.clearHover();
      this.canvas
        .getContext('2d')
        .clearRect(0, 0, this.canvas.width, this.canvas.height);
    },
    draw() {
      const size = map.getSize();
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      L.DomUtil.setPosition(this.canvas, map.containerPointToLayerPoint([0, 0]));
      this.canvas.width = size.x * ratio;
      this.canvas.height = size.y * ratio;
      this.canvas.style.width = `${size.x}px`;
      this.canvas.style.height = `${size.y}px`;
      const ctx = this.canvas.getContext('2d');
      const colors = getComputedStyle(document.documentElement);
      const color = (name) => colors.getPropertyValue(name).trim();
      ctx.scale(ratio, ratio);
      this.points = [];
      const selectedIcao = getSelected();
      const flights = [...getFlights()].sort(
        (a, b) => Number(a.icao24 === selectedIcao) - Number(b.icao24 === selectedIcao),
      );
      flights.forEach((flight) => {
        const p = map.latLngToContainerPoint([flight.latitude, flight.longitude]);
        if (p.x < -20 || p.y < -20 || p.x > size.x + 20 || p.y > size.y + 20) return;
        const hitPoint = { flight, p };
        this.points.push(hitPoint);
        const selected = flight.icao24 === selectedIcao;
        ctx.save();
        ctx.translate(p.x, p.y);
        if (selected || flight.watchId) {
          ctx.beginPath();
          ctx.arc(0, 0, selected ? 17 : 14, 0, Math.PI * 2);
          ctx.fillStyle = color(selected ? '--selection-fill' : '--bg');
          ctx.fill();
          ctx.strokeStyle = color(
            (() => {
              if (flight.stale) {
                return '--aircraft-stale';
              }
              if (selected) {
                return '--selection-stroke';
              }
              return '--line';
            })(),
          );
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.rotate(((flight.heading || 0) * Math.PI) / 180);
        const scale = (() => {
          if (flight.watchId) {
            return 1;
          }
          if (selected) {
            return 0.9;
          }
          if (map.getZoom() <= 3) {
            return 0.45;
          }
          if (map.getZoom() <= 5) {
            return 0.6;
          }
          return 0.75;
        })();
        ctx.scale(scale, scale);
        ctx.fillStyle = color(
          (() => {
            if (flight.stale) {
              return '--aircraft-stale';
            }
            if (selected) {
              return '--aircraft-selected';
            }
            if (flight.onGround) {
              return '--aircraft-ground';
            }
            return '--aircraft';
          })(),
        );
        ctx.strokeStyle = color('--aircraft-outline');
        ctx.lineWidth = 1.3;
        ctx.lineJoin = 'round';
        if (
          flight.onGround
          && !flight.stale
          && !flight.watchId
          && map.getZoom() < 7
          && !selected
        ) {
          ctx.beginPath();
          ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fill(planePath);
          ctx.stroke(planePath);
        }
        ctx.restore();
        if (flight.watchId) {
          const label = flightName(flight);
          ctx.save();
          ctx.font = '600 11px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const width = ctx.measureText(label).width + 12;
          let top = p.y + 18;
          const overlapsLabel = (labelTop) => this.points.some((point) => {
            const bounds = point.labelBounds;
            return (
              bounds
                && p.x + width / 2 >= bounds.left - 2
                && p.x - width / 2 <= bounds.right + 2
                && labelTop <= bounds.bottom + 2
                && labelTop + 18 >= bounds.top - 2
            );
          });
          while (top + 38 < size.y && overlapsLabel(top)) top += 22;
          hitPoint.labelBounds = {
            left: p.x - width / 2,
            right: p.x + width / 2,
            top,
            bottom: top + 18,
          };
          ctx.strokeStyle = color('--muted');
          if (top > p.y + 18) {
            ctx.beginPath();
            ctx.moveTo(p.x, p.y + 14);
            ctx.lineTo(p.x, top);
            ctx.stroke();
          }
          ctx.fillStyle = color('--bg');
          ctx.fillRect(p.x - width / 2, top, width, 18);
          ctx.strokeStyle = color('--line');
          ctx.strokeRect(p.x - width / 2, top, width, 18);
          ctx.fillStyle = color(flight.stale ? '--aircraft-stale' : '--ink');
          ctx.fillText(label, p.x, top + 9);
          ctx.restore();
        }
      });
      // A refresh can remove or expire the hovered aircraft without another mouse event.
      if (this.hovered) {
        const flight = this.points.find(
          (point) => point.flight.icao24 === this.hovered,
        )?.flight;
        this.showTooltip(flight);
      }
    },
    nearest(point) {
      let closest;
      let distance = 225;
      for (let i = this.points.length - 1; i >= 0; i -= 1) {
        const candidate = this.points[i];
        const label = candidate.labelBounds;
        const overLabel = label
          && point.x >= label.left
          && point.x <= label.right
          && point.y >= label.top
          && point.y <= label.bottom;
        const d = overLabel
          ? 0
          : (point.x - candidate.p.x) ** 2 + (point.y - candidate.p.y) ** 2;
        if (d < distance) {
          closest = candidate.flight;
          distance = d;
        }
      }
      return closest;
    },
    click(event) {
      const flight = this.nearest(event.containerPoint);
      if (flight) onSelect(flight.icao24);
    },
    hover(event) {
      this.showTooltip(this.nearest(event.containerPoint));
    },
    showTooltip(flight) {
      if (
        !flight
        || (!flight.stale
          && (!isCurrentFlight(flight)
            || !isFreshTimestamp(flight.snapshotTime ?? getSnapshotTime())))
      ) {
        this.clearHover();
        return;
      }
      this.hovered = flight.icao24;
      map.getContainer().style.cursor = 'pointer';
      const label = document.createElement('span');
      label.textContent = `${flightName(flight)} · ${(() => {
        if (flight.stale) {
          return `Last known · ${ageLabel(Date.now() / 1000 - flight.lastPosition)} · not live`;
        }
        if (flight.onGround) {
          return 'On ground';
        }
        return `${number(feet(flight.altitude))} ft · ${number(kilometers(flight.altitude))} km`;
      })()}`;
      this.tooltip
        .setLatLng([flight.latitude, flight.longitude])
        .setContent(label)
        .addTo(map);
    },
  });

  const aircraftLayer = new AircraftLayer().addTo(map);

  function onThemeChange() {
    aircraftLayer.redraw();
  }

  tiles.on('tileerror', onTileError);

  aircraftPane.style.zIndex = '475';
  aircraftPane.style.pointerEvents = 'none';

  document.querySelector('#zoom-in').addEventListener('click', () => map.zoomIn());
  document.querySelector('#zoom-out').addEventListener('click', () => map.zoomOut());
  window.addEventListener('themechange', onThemeChange);
  map.on('movestart moveend zoomend resize', (event) => onViewChange(event.type));

  return {
    map,
    setFleetView(enabled) {
      // Fleet fitting may need to place empty map space behind the details card.
      map.stop();
      /** @type {import('leaflet').LatLngBoundsLiteral} */
      const bounds = [
        [-85, -180],
        [85, 180],
      ];
      if (!enabled) {
        map.setView(map.getCenter(), Math.max(2, map.getZoom()), {
          animate: false,
          reset: true,
        });
        map.panInsideBounds(bounds, { animate: false });
      }
      map.setMaxBounds(enabled ? null : bounds);
      map.setMinZoom(enabled ? 0 : 2);
    },
    redraw() {
      aircraftLayer.redraw();
    },
    // Cancel queued work too: the parent may not have cleared its flight state yet.
    clear() {
      aircraftLayer.clear();
    },
    setTrails,
    setTrail(points) {
      setTrails([{ trail: points }]);
    },
    setFollowing,
    centerOnSelected,
  };
}

export default createAircraftMap;
