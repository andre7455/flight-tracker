import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  feet,
  knots,
  kilometers,
  kilometersPerHour,
  verticalFeet,
  number,
  flightName,
  ageLabel,
  filterFlights,
  bboxForBounds,
  isFreshTimestamp,
  isCurrentFlight,
  updateSelectedTrail,
  MAX_TRAIL_POINTS,
  altitudeColor,
  altitudeTrailSegments,
  altitudeGradientStops,
  followedAircraft,
} from '../../public/js/flight-utils.mjs';

const flights = [
  {
    icao24: 'abc123',
    callsign: 'BAW12',
    country: 'United Kingdom',
    altitude: 10000,
    velocity: 200,
    onGround: false,
  },
  {
    icao24: 'def456',
    callsign: '',
    country: 'Germany',
    altitude: null,
    velocity: null,
    onGround: true,
  },
  {
    icao24: 'abc999',
    callsign: 'AFR5',
    country: 'France',
    altitude: 9000,
    velocity: 220,
    onGround: false,
  },
];
test('freshness rejects expired, missing and future data at strict boundaries', () => {
  assert.equal(isFreshTimestamp(100, 129.999), true);
  assert.equal(isFreshTimestamp(100, 130), false);
  assert.equal(isFreshTimestamp(null, 100), false);
  assert.equal(isFreshTimestamp(106, 100), false);
  assert.equal(isFreshTimestamp(105, 100), true);
  assert.equal(isCurrentFlight({ lastPosition: 100, lastContact: 120 }, 129), true);
  assert.equal(isCurrentFlight({ lastPosition: 99, lastContact: 120 }, 129), false);
  assert.equal(isCurrentFlight({ lastContact: 120 }, 129), false);
});
test('followed aircraft distinguish genuine live observations from last-known history', () => {
  const flight = {
    icao24: 'abc123',
    latitude: 50,
    longitude: 8,
    lastPosition: 100,
    lastContact: 100,
  };
  const watch = {
    id: 'saved',
    trackingTarget: { kind: 'hex', value: 'ABC123' },
    status: 'tracking',
    flight,
    time: 100,
    lastKnown: { flight, time: 100 },
  };
  assert.equal(followedAircraft([watch], true, 129)[0].stale, false);
  assert.equal(followedAircraft([watch], true, 130)[0].stale, true);
  assert.equal(followedAircraft([watch], false, 100)[0].stale, true);
  assert.equal(
    followedAircraft([{ ...watch, lastError: 'Missed update' }], true, 100)[0].stale,
    true,
  );
  const missing = { ...watch, flight: null, time: null };
  const historical = followedAircraft([missing], true, 200)[0];
  assert.equal(historical.stale, true);
  assert.equal(historical.lastPosition, 100);
  assert.equal(historical.latitude, 50);
  assert.equal(historical.watchId, 'saved');
  assert.equal(
    followedAircraft([{ ...missing, lastKnown: null }], true, 200).length,
    0,
  );
  assert.equal(
    followedAircraft([{ ...missing, status: 'landed' }], true, 200).length,
    0,
  );
  assert.equal(
    followedAircraft(
      [{ ...missing, trackingTarget: { kind: 'hex', value: 'DEF456' } }],
      true,
      200,
    ).length,
    0,
  );
  [
    { ...flight, latitude: 91 },
    { ...flight, longitude: Infinity },
    { ...flight, lastPosition: 206 },
  ].forEach((iterationValue) => {
    const bad = iterationValue;

    assert.equal(
      followedAircraft(
        [{ ...missing, lastKnown: { flight: bad, time: 100 } }],
        true,
        200,
      ).length,
      0,
    );
  });
  assert.equal(
    followedAircraft([{ ...missing, lastKnown: { flight, time: 206 } }], true, 200)
      .length,
    0,
  );
  const fresh = {
    ...watch,
    flight: { ...flight, lastPosition: 200, lastContact: 200 },
    time: 200,
  };
  assert.equal(followedAircraft([missing, fresh], true, 200).length, 1);
  assert.equal(followedAircraft([missing, fresh], true, 200)[0].stale, false);
  assert.equal(followedAircraft([fresh, missing], true, 200)[0].lastPosition, 200);
});
const trailFlight = (time, overrides = {}) => ({
  icao24: 'abc123',
  latitude: 50,
  longitude: 8,
  lastPosition: time,
  lastContact: time,
  onGround: false,
  ...overrides,
});
test('only the selected airborne aircraft retains at most 80 trail points', () => {
  const trails = new Map([['other', [{ latitude: 1, longitude: 1 }]]]);
  Array.from(
    { length: Math.max(0, Math.ceil((100 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach((i) => {
    const flight = trailFlight(1000 + i, { latitude: 50 + i / 1000 });
    updateSelectedTrail(
      trails,
      [flight, { ...flight, icao24: 'def456' }],
      'abc123',
      1000 + i,
    );
  });
  assert.deepEqual([...trails.keys()], ['abc123']);
  assert.equal(trails.get('abc123').length, MAX_TRAIL_POINTS);
  assert.equal(trails.get('abc123')[0].lastPosition, 1020);
  assert.equal(trails.get('abc123').at(-1).lastPosition, 1099);
  updateSelectedTrail(
    trails,
    [trailFlight(1099, { latitude: 50.099 })],
    'abc123',
    1099,
  );
  assert.equal(trails.get('abc123').length, MAX_TRAIL_POINTS);
});
test('landing immediately drops the entire path and takeoff starts a new one', () => {
  const trails = new Map();
  updateSelectedTrail(trails, [trailFlight(1000)], 'abc123', 1000);
  updateSelectedTrail(
    trails,
    [trailFlight(1015, { latitude: 50.1 })],
    'abc123',
    1015,
  );
  assert.equal(trails.get('abc123').length, 2);
  updateSelectedTrail(
    trails,
    [trailFlight(1020, { onGround: true })],
    'abc123',
    1020,
  );
  assert.equal(trails.size, 0);
  updateSelectedTrail(
    trails,
    [trailFlight(1025, { altitude: 0, velocity: 0 })],
    'abc123',
    1025,
  );
  assert.equal(trails.get('abc123').length, 1);
  assert.equal(trails.get('abc123')[0].lastPosition, 1025);
});
test('deselection, missing or expired reports and changing aircraft discard retained paths', () => {
  const trails = new Map();
  const seed = () => updateSelectedTrail(trails, [trailFlight(1000)], 'abc123', 1000);
  seed();
  updateSelectedTrail(
    trails,
    [trailFlight(1001, { icao24: 'def456' })],
    'def456',
    1001,
  );
  assert.deepEqual([...trails.keys()], ['def456']);
  updateSelectedTrail(trails, [], null, 1001);
  assert.equal(trails.size, 0);
  seed();
  updateSelectedTrail(trails, [], 'abc123', 1001);
  assert.equal(trails.size, 0);
  seed();
  updateSelectedTrail(trails, [trailFlight(1000)], 'abc123', 1030);
  assert.equal(trails.size, 0);
  seed();
  updateSelectedTrail(
    trails,
    [trailFlight(1001, { lastContact: 970 })],
    'abc123',
    1001,
  );
  assert.equal(trails.size, 0);
});
test('trails deduplicate stationary reports and do not join across gaps or the antimeridian', () => {
  const trails = new Map();
  updateSelectedTrail(trails, [trailFlight(1000)], 'abc123', 1000);
  updateSelectedTrail(trails, [trailFlight(1015)], 'abc123', 1015);
  assert.equal(trails.get('abc123').length, 1);
  assert.equal(trails.get('abc123')[0].lastPosition, 1015);
  updateSelectedTrail(
    trails,
    [trailFlight(1014, { latitude: 50.1 })],
    'abc123',
    1015,
  );
  assert.equal(trails.get('abc123')[0].lastPosition, 1015);
  updateSelectedTrail(
    trails,
    [trailFlight(1100, { longitude: 179 })],
    'abc123',
    1100,
  );
  assert.equal(trails.get('abc123').length, 1);
  updateSelectedTrail(
    trails,
    [trailFlight(1115, { longitude: -179 })],
    'abc123',
    1115,
  );
  assert.equal(trails.get('abc123').length, 1);
  updateSelectedTrail(
    trails,
    [trailFlight(1120, { longitude: 181 })],
    'abc123',
    1120,
  );
  assert.equal(trails.size, 0);
});
test('trail altitude colors use meters, clamp endpoints and leave unknown values neutral', () => {
  assert.equal(altitudeColor(0), 'rgb(34, 197, 94)');
  assert.equal(altitudeColor(-100), altitudeColor(0));
  assert.equal(altitudeColor(5000), 'rgb(250, 204, 21)');
  assert.equal(altitudeColor(10000), 'rgb(239, 68, 68)');
  assert.equal(altitudeColor(12500), 'rgb(120, 34, 34)');
  assert.equal(altitudeColor(15000), 'rgb(0, 0, 0)');
  assert.equal(altitudeColor(25000), altitudeColor(15000));
  [null, undefined, NaN, Infinity, '10000'].forEach((iterationValue) => {
    const unknown = iterationValue;
    assert.equal(altitudeColor(unknown), '#88929e');
  });
});
test('colored trail segments preserve gaps, endpoints and unknown altitude without mutating observations', () => {
  const points = [0, 1, 2, 3, 4, 5, 6].map((index) => ({
    latitude: 50 + index,
    longitude: 8 + index,
    altitude: [0, 0, 10000, 10000, null, 15000, 15000][index],
    breakBefore: index === 5,
  }));
  const original = structuredClone(points);
  const segments = altitudeTrailSegments(points);
  assert.deepEqual(segments, [
    {
      points: [
        [50, 8],
        [51, 9],
        [52, 10],
        [53, 11],
        [54, 12],
      ],
      altitudes: [0, 0, 10000, 10000, null],
    },
    {
      points: [
        [55, 13],
        [56, 14],
      ],
      altitudes: [15000, 15000],
    },
  ]);
  assert.deepEqual(points, original);
  assert.deepEqual(altitudeTrailSegments([]), []);
  assert.equal(
    altitudeTrailSegments([
      { latitude: 0, longitude: 179 },
      { latitude: 0, longitude: -179 },
    ]).length,
    2,
  );
});
test('altitude gradients blend the full scale in either direction and keep unknown edges neutral', () => {
  const ascending = [
    [0, altitudeColor(0)],
    [1 / 3, altitudeColor(5000)],
    [2 / 3, altitudeColor(10000)],
    [1, altitudeColor(15000)],
  ];
  assert.deepEqual(altitudeGradientStops(0, 15000), ascending);
  assert.deepEqual(altitudeGradientStops(15000, 0), [
    [0, altitudeColor(15000)],
    [1 / 3, altitudeColor(10000)],
    [2 / 3, altitudeColor(5000)],
    [1, altitudeColor(0)],
  ]);
  assert.deepEqual(altitudeGradientStops(5000, 5000), [
    [0, altitudeColor(5000)],
    [1, altitudeColor(5000)],
  ]);
  assert.deepEqual(altitudeGradientStops(-5000, 20000), [
    [0, altitudeColor(0)],
    [0.2, altitudeColor(0)],
    [0.4, altitudeColor(5000)],
    [0.6, altitudeColor(10000)],
    [0.8, altitudeColor(15000)],
    [1, altitudeColor(15000)],
  ]);
  [null, undefined, NaN, Infinity].forEach((iterationValue) => {
    const unknown = iterationValue;

    assert.deepEqual(altitudeGradientStops(unknown, 15000), [
      [0, altitudeColor(null)],
      [1, altitudeColor(null)],
    ]);
  });
});
test('preview paths retain actual per-observation altitude and preserve unknowns', () => {
  const trails = new Map();
  [0, 10000, null, undefined].entries().forEach((iterationValue) => {
    const [index, altitude] = iterationValue;

    updateSelectedTrail(
      trails,
      [trailFlight(1000 + index, { latitude: 50 + index, altitude })],
      'abc123',
      1000 + index,
    );
  });
  assert.deepEqual(
    trails.get('abc123').map((point) => point.altitude),
    [0, 10000, null, null],
  );
});
test('unit conversions retain unknowns and genuine zero values', () => {
  assert.equal(feet(10000), 32808);
  assert.equal(knots(200), 389);
  assert.equal(verticalFeet(-5), -984);
  assert.equal(feet(null), null);
  assert.equal(knots(null), null);
  assert.equal(feet(0), 0);
  assert.equal(number(null), '—');
  assert.equal(number(0), '0');
});
test('metric altitude and speed preserve zero and unknowns with appropriate precision', () => {
  assert.equal(kilometers(10000), 10);
  assert.equal(kilometers(12345), 12.35);
  assert.equal(kilometers(-430), -0.43);
  assert.equal(kilometersPerHour(200), 720);
  assert.equal(kilometersPerHour(123.45), 444);
  assert.equal(kilometers(0), 0);
  assert.equal(kilometersPerHour(0), 0);
  [null, undefined, NaN, Infinity, '10000'].forEach((iterationValue) => {
    const unknown = iterationValue;

    assert.equal(kilometers(unknown), null);
    assert.equal(kilometersPerHour(unknown), null);
  });
});
test('escaping prevents HTML injection from upstream fields', () => {
  assert.equal(
    escapeHtml('<img src="x" onerror=\'x\'>&'),
    '&lt;img src=&quot;x&quot; onerror=&#39;x&#39;&gt;&amp;',
  );
});
test('search supports callsign, address and registration country', () => {
  assert.equal(filterFlights(flights, ' baw ').length, 1);
  assert.equal(filterFlights(flights, 'ABC').length, 2);
  assert.equal(filterFlights(flights, 'germany')[0].icao24, 'def456');
  assert.equal(filterFlights(flights, 'missing').length, 0);
});
test('filters and sorts do not mutate original data', () => {
  assert.equal(filterFlights(flights, '', 'ground').length, 1);
  assert.equal(filterFlights(flights, '', 'airborne').length, 2);
  assert.deepEqual(
    filterFlights(flights, '', 'all', 'altitude').map((f) => f.icao24),
    ['abc123', 'abc999', 'def456'],
  );
  assert.equal(filterFlights(flights, '', 'all', 'speed')[0].icao24, 'abc999');
  assert.equal(flights[0].callsign, 'BAW12');
  assert.equal(flightName(flights[1]), 'DEF456');
});
test('age labels clamp future timestamps and handle missing contacts', () => {
  assert.equal(ageLabel(-10), '0s ago');
  assert.equal(ageLabel(90), '1m ago');
  assert.equal(ageLabel(7200), '2h ago');
  assert.equal(ageLabel(172800), '2d ago');
  assert.equal(ageLabel(NaN), 'Unknown');
});
test('map bounding boxes quantize to degrees and clamp world edges', () => {
  const bounds = (south, north, west, east) => ({
    getSouth: () => south,
    getNorth: () => north,
    getWest: () => west,
    getEast: () => east,
  });
  assert.deepEqual(bboxForBounds(bounds(35.2, 62.1, -12.9, 32.1)), {
    lamin: 35,
    lamax: 63,
    lomin: -13,
    lomax: 33,
  });
  assert.deepEqual(bboxForBounds(bounds(-90, 90, -230, 230)), {
    lamin: -85,
    lamax: 85,
    lomin: -180,
    lomax: 180,
  });
});
