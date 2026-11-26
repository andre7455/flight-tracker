export { escapeHtml } from './flight-utils.mjs';

export const MMSI_PATTERN = /^\d{9}$/;
export const MAX_POSITION_AGE = 180;
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

export function isFreshVessel(vessel, now = Date.now() / 1000) {
  return Boolean(
    vessel
      && MMSI_PATTERN.test(vessel.mmsi)
      && finite(vessel.latitude)
      && Math.abs(vessel.latitude) <= 90
      && finite(vessel.longitude)
      && Math.abs(vessel.longitude) <= 180
      && finite(vessel.observedAt)
      && now - vessel.observedAt < MAX_POSITION_AGE
      && vessel.observedAt <= now + 5,
  );
}

export function matchesVessel(vessel, query) {
  const needle = String(query).trim().toLowerCase();
  return (
    !needle
    || [vessel?.name, vessel?.mmsi, vessel?.callsign, vessel?.destination].some(
      (value) => String(value ?? '')
        .toLowerCase()
        .includes(needle),
    )
  );
}

// AIS supplies no year. Keep the month/day and UTC clock exactly as reported.
export function formatEta(eta) {
  if (!eta) return 'Not reported';
  const {
    month, day, hour, minute,
  } = eta;
  if (
    ![month, day, hour, minute].every(Number.isInteger)
    || month < 1
    || month > 12
    || day < 1
    || day > [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    || hour < 0
    || hour > 23
    || minute < 0
    || minute > 59
  ) return 'Not reported';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(month)}/${pad(day)} ${pad(hour)}:${pad(minute)} UTC (year not supplied)`;
}

export function shipTypeLabel(code) {
  if (!Number.isInteger(code) || code === 0) return 'Not reported';
  const category = {
    2: 'Wing in ground',
    4: 'High-speed craft',
    6: 'Passenger',
    7: 'Cargo',
    8: 'Tanker',
    9: 'Other vessel',
  }[Math.floor(code / 10)];
  return `${
    {
      30: 'Fishing',
      31: 'Towing',
      32: 'Towing',
      33: 'Dredging / underwater work',
      34: 'Diving',
      35: 'Military',
      36: 'Sailing',
      37: 'Pleasure craft',
      50: 'Pilot vessel',
      51: 'Search and rescue',
      52: 'Tug',
      53: 'Port tender',
      54: 'Anti-pollution',
      55: 'Law enforcement',
      58: 'Medical transport',
      59: 'Special craft',
    }[code]
    || category
    || 'Other / reserved'
  } (AIS ${code})`;
}

export function navigationLabel(code) {
  return (
    {
      0: 'Under way using engine',
      1: 'At anchor',
      2: 'Not under command',
      3: 'Restricted manoeuvrability',
      4: 'Constrained by draught',
      5: 'Moored',
      6: 'Aground',
      7: 'Fishing',
      8: 'Under way sailing',
      9: 'Reserved (HSC)',
      10: 'Reserved (WIG)',
      11: 'Towing astern',
      12: 'Pushing / towing alongside',
      14: 'AIS-SART',
      15: 'Not defined',
    }[code] || 'Not reported'
  );
}

// Do not join missing reports, explicit backend breaks, or an antimeridian crossing.
export function trailSegments(trail = []) {
  const segments = [];
  let segment = [];
  let previous = null;
  const flush = () => {
    if (segment.length > 1) segments.push(segment);
    segment = [];
  };
  trail.forEach((point) => {
    if (
      !point
      || !finite(point.latitude)
      || Math.abs(point.latitude) > 90
      || !finite(point.longitude)
      || Math.abs(point.longitude) > 180
      || !finite(point.time)
    ) {
      flush();
      previous = null;
      return;
    }
    if (
      previous
      && (point.breakBefore
        || point.time <= previous.time
        || point.time - previous.time >= MAX_POSITION_AGE
        || Math.abs(point.longitude - previous.longitude) > 180)
    ) flush();
    segment.push([point.latitude, point.longitude]);
    previous = point;
  });
  flush();
  return segments;
}

export function timestamp(value) {
  if (!finite(value)) return 'Not available';
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime())
    ? 'Not available'
    : date.toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}
