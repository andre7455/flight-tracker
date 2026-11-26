export const escapeHtml = (value) => String(value ?? '').replace(
  /[&<>"']/g,
  (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char],
);
export const feet = (meters) => (meters == null ? null : Math.round(meters * 3.28084));
export const knots = (metersPerSecond) => {
  if (metersPerSecond == null) return null;
  return Math.round(metersPerSecond * 1.943844);
};
export const kilometers = (meters) => {
  if (!Number.isFinite(meters)) return null;
  return Math.round(meters / 10) / 100;
};
export const kilometersPerHour = (metersPerSecond) => {
  if (!Number.isFinite(metersPerSecond)) return null;
  return Math.round(metersPerSecond * 3.6);
};
export const verticalFeet = (metersPerSecond) => {
  if (metersPerSecond == null) return null;
  return Math.round(metersPerSecond * 196.8504);
};
export const number = (value) => (value == null ? '—' : value.toLocaleString('en-US'));
export const flightName = (flight) => flight.callsign || flight.icao24.toUpperCase();
export const MAX_DATA_AGE_SECONDS = 30;
export function isFreshTimestamp(timestamp, now = Date.now() / 1000) {
  return (
    Number.isFinite(timestamp)
    && now - timestamp < MAX_DATA_AGE_SECONDS
    && timestamp - now <= 5
  );
}
export function isCurrentFlight(flight, now = Date.now() / 1000) {
  return (
    isFreshTimestamp(flight.lastPosition, now)
    && isFreshTimestamp(flight.lastContact, now)
  );
}
export function followedAircraft(
  watches,
  available = true,
  now = Date.now() / 1000,
) {
  const aircraft = new Map();
  const valid = (observation) => {
    const flight = observation?.flight;
    return (
      flight
      && /^[a-f0-9]{6}$/i.test(flight.icao24)
      && Number.isFinite(flight.latitude)
      && Math.abs(flight.latitude) <= 90
      && Number.isFinite(flight.longitude)
      && Math.abs(flight.longitude) <= 180
      && [observation.time, flight.lastPosition, flight.lastContact].every(
        (time) => Number.isFinite(time) && time >= 0 && time <= now + 5,
      )
    );
  };
  watches.forEach((watch) => {
    if (watch.status === 'landed') return;
    const live = valid(watch)
      && isFreshTimestamp(watch.time, now)
      && isCurrentFlight(watch.flight, now);
    const observation = live ? watch : watch.lastKnown;
    if (!valid(observation)) return;
    const { flight } = observation;
    if (
      watch.trackingTarget?.kind === 'hex'
      && flight.icao24.toUpperCase() !== watch.trackingTarget.value?.toUpperCase()
    ) return;
    const candidate = {
      ...flight,
      icao24: flight.icao24.toLowerCase(),
      snapshotTime: observation.time,
      stale: !available || Boolean(watch.lastError) || !live,
      watchId: watch.id,
    };
    const previous = aircraft.get(candidate.icao24);
    if (
      !previous
      || Number(previous.stale) > Number(candidate.stale)
      || (previous.stale === candidate.stale
        && (candidate.lastPosition > previous.lastPosition
          || (candidate.lastPosition === previous.lastPosition
            && candidate.snapshotTime > previous.snapshotTime)))
    ) aircraft.set(candidate.icao24, candidate);
  });
  return [...aircraft.values()];
}
// Provider altitudes are meters: red at 10 km, fading to black by 15 km.
export function altitudeColor(altitude) {
  if (!Number.isFinite(altitude)) return '#88929e';
  const stops = [
    [34, 197, 94],
    [250, 204, 21],
    [239, 68, 68],
    [0, 0, 0],
  ];
  const level = Math.max(0, Math.min(15000, altitude)) / 5000;
  const index = Math.min(2, Math.floor(level));
  return `rgb(${stops[index].map((value, channel) => Math.round(value + (stops[index + 1][channel] - value) * (level - index))).join(', ')})`;
}
/**
 * @param {number | null} start
 * @param {number | null} end
 * @returns {Array<[number, string]>}
 */
export function altitudeGradientStops(start, end) {
  // Blend colors only; missing altitude never becomes a fabricated observation.
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return [
      [0, altitudeColor(null)],
      [1, altitudeColor(null)],
    ];
  }
  /** @type {Array<[number, string]>} */
  const stops = [[0, altitudeColor(start)]];
  [0, 5000, 10000, 15000].forEach((altitude) => {
    const offset = (altitude - start) / (end - start);
    if (offset > 0 && offset < 1) stops.push([offset, altitudeColor(altitude)]);
  });
  stops.push([1, altitudeColor(end)]);
  return stops.sort((a, b) => a[0] - b[0]);
}
export function altitudeTrailSegments(points) {
  const segments = [];
  let segment;
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    const previous = points[i - 1];
    if (
      !previous
      || point.breakBefore
      || Math.abs(point.longitude - previous.longitude) > 180
    ) {
      segment = { points: [], altitudes: [] };
      segments.push(segment);
    }
    segment.points.push([point.latitude, point.longitude]);
    segment.altitudes.push(Number.isFinite(point.altitude) ? point.altitude : null);
  }
  return segments;
}
export const MAX_TRAIL_POINTS = 80;
export function updateSelectedTrail(
  trails,
  flights,
  selected,
  now = Date.now() / 1000,
) {
  Array.from(trails.keys()).forEach((key) => {
    if (key !== selected) trails.delete(key);
  });
  const flight = selected && flights.find((flightItem) => flightItem.icao24 === selected);
  if (
    !flight
    || flight.onGround
    || !isCurrentFlight(flight, now)
    || !Number.isFinite(flight.latitude)
    || Math.abs(flight.latitude) > 90
    || !Number.isFinite(flight.longitude)
    || Math.abs(flight.longitude) > 180
  ) {
    trails.clear();
    return;
  }
  let trail = trails.get(selected) || [];
  const previous = trail.at(-1);
  if (previous && flight.lastPosition < previous.lastPosition) return;
  const point = {
    latitude: flight.latitude,
    longitude: flight.longitude,
    lastPosition: flight.lastPosition,
    altitude: Number.isFinite(flight.altitude) ? flight.altitude : null,
  };
  // Do not stitch across missing coverage or the antimeridian.
  if (
    previous
    && (flight.lastPosition - previous.lastPosition > MAX_DATA_AGE_SECONDS
      || Math.abs(previous.longitude - flight.longitude) > 180)
  ) trail = [];
  const last = trail.at(-1);
  if (
    last
    && (last.lastPosition === point.lastPosition
      || (last.latitude === point.latitude && last.longitude === point.longitude))
  ) trail[trail.length - 1] = point;
  else trail.push(point);
  trails.set(selected, trail.slice(-MAX_TRAIL_POINTS));
}
export function ageLabel(value) {
  if (!Number.isFinite(value)) return 'Unknown';
  const seconds = Math.max(0, Math.floor(value));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
export function filterFlights(
  flights,
  query = '',
  filter = 'all',
  sort = 'callsign',
) {
  const term = query.trim().toLowerCase();
  return flights
    .filter((flight) => {
      if (
        (filter === 'airborne' && flight.onGround)
        || (filter === 'ground' && !flight.onGround)
      ) return false;
      return (
        !term
        || [flight.callsign, flight.icao24, flight.country].some(
          (value) => value?.toLowerCase().includes(term),
        )
      );
    })
    .sort((a, b) => {
      if (sort === 'altitude') {
        return (
          (b.altitude ?? -Infinity) - (a.altitude ?? -Infinity)
          || flightName(a).localeCompare(flightName(b))
        );
      }
      if (sort === 'speed') {
        return (
          (b.velocity ?? -Infinity) - (a.velocity ?? -Infinity)
          || flightName(a).localeCompare(flightName(b))
        );
      }
      return flightName(a).localeCompare(flightName(b));
    });
}
export function bboxForBounds(bounds) {
  return {
    lamin: Math.max(-85, Math.min(84, Math.floor(bounds.getSouth()))),
    lamax: Math.min(85, Math.max(-84, Math.ceil(bounds.getNorth()))),
    lomin: Math.max(-180, Math.min(179, Math.floor(bounds.getWest()))),
    lomax: Math.min(180, Math.max(-179, Math.ceil(bounds.getEast()))),
  };
}
