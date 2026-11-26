import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TripError,
  createRouteLookup,
  createTargetLookup,
} from '../../backend/providers/trip.mjs';

const TIME = 1_700_000_000_000;
const MESSAGE = 'Recorded route only; not a verified itinerary, schedule, aircraft assignment or current destination.';
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const errorIs = (status, code, retryAfter) => (error) => {
  assert.ok(error instanceof TripError);
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  if (retryAfter !== undefined) assert.equal(error.retryAfter, retryAfter);
  assert.doesNotMatch(error.message, /secret/);
  return true;
};
const airport = {
  icao_code: 'EGLL',
  iata_code: 'LHR',
  name: 'Heathrow',
  municipality: 'London',
};
const route = (extra = {}) => ({
  response: {
    flightroute: {
      callsign: 'BA123',
      callsign_icao: 'BAW123',
      callsign_iata: 'BA123',
      airline: {
        name: 'British Airways',
        icao: 'BAW',
        iata: 'BA',
        country: 'ignored',
      },
      origin: airport,
      destination: null,
      ...extra,
    },
  },
});
const aircraft = (extra = {}) => ({
  hex: 'abc123',
  flight: ' BAW123 ',
  r: 'G-TEST',
  lat: 51,
  lon: -1,
  alt_baro: 10000,
  gs: 360,
  track: 90,
  baro_rate: 1000,
  seen: 1,
  seen_pos: 2,
  squawk: '1234',
  ...extra,
});
const snapshot = (ac = [aircraft()], time = TIME) => ({ now: time, ac });
const CALLSIGN = { kind: 'callsign', value: 'baw123' };
function setup(factory, body, options = {}) {
  let time = TIME;
  const calls = [];
  const lookup = factory({
    airportCatalog: { isNearby: async () => true },
    now: () => time,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return typeof body === 'function'
        ? body(url, init, time)
        : Response.json(body);
    },
    ...options,
  });
  return {
    lookup,
    calls,
    advance: (ms) => {
      time += ms;
    },
  };
}

[
  [4000, 15], [3000, 10], [1000, 5], [100, 1], [-10, 1], [null, 15], ['ground', 15],
].forEach(([altitudeFeet, interval]) => {
  test(`target cache near an airport at ${altitudeFeet}ft expires after ${interval}s`, async () => {
    const { lookup, calls, advance } = setup(createTargetLookup, (url, init, time) => (
      Response.json(snapshot([aircraft({ alt_baro: altitudeFeet })], time))
    ));
    const first = await lookup(CALLSIGN);
    advance(interval * 1000 - 1);
    const cached = await lookup(CALLSIGN);
    assert.equal(calls.length, 1);
    assert.equal(cached.time, first.time);
    advance(1);
    const refreshed = await Promise.all([lookup(CALLSIGN), lookup(CALLSIGN)]);
    assert.equal(calls.length, 2);
    assert.equal(refreshed[0].time, (TIME + interval * 1000) / 1000);
    assert.deepEqual(refreshed[0], refreshed[1]);
  });
});

test('low-altitude target cache expiry never bypasses provider Retry-After', async () => {
  let limited = false;
  const { lookup, calls, advance } = setup(createTargetLookup, (url, init, time) => {
    if (limited) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    return Response.json(snapshot([aircraft({ alt_baro: 100 })], time));
  });
  await lookup(CALLSIGN);
  advance(1000);
  limited = true;
  await assert.rejects(lookup(CALLSIGN), errorIs(429, 'UPSTREAM_RATE_LIMITED', 120));
  advance(1000);
  await assert.rejects(lookup(CALLSIGN), errorIs(429, 'UPSTREAM_RATE_LIMITED', 119));
  assert.equal(calls.length, 2);
  advance(119_000);
  limited = false;
  await lookup(CALLSIGN);
  assert.equal(calls.length, 3);
});

test('target cache uses fifteen seconds far from airports and accelerates on arrival', async () => {
  let nearby = false;
  const { lookup, calls, advance } = setup(createTargetLookup, (url, init, time) => (
    Response.json(snapshot([aircraft({ alt_baro: 100 })], time))
  ), { airportCatalog: { isNearby: async () => nearby } });
  await lookup(CALLSIGN);
  advance(1000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 1);
  nearby = true;
  advance(14_000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 2);
  advance(1000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 3);
  nearby = false;
  advance(1000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 4);
  advance(1000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 4);
});

test('target cache falls back without hiding live data when airport reference data fails', async () => {
  const { lookup, calls, advance } = setup(createTargetLookup, (url, init, time) => (
    Response.json(snapshot([aircraft({ alt_baro: 100 })], time))
  ), { airportCatalog: { isNearby: async () => { throw new Error('Unavailable'); } } });
  const first = await lookup(CALLSIGN);
  assert.equal(first.flights.length, 1);
  advance(1000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 1);
  advance(14_000);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 2);
});

test('TripError exposes the public safe error contract', () => {
  const error = new TripError(429, 'TEST', 'Try later', 60);
  assert.ok(error instanceof Error);
  assert.deepEqual(
    [error.name, error.status, error.code, error.message, error.retryAfter],
    ['TripError', 429, 'TEST', 'Try later', 60],
  );
});

test('route exact normalization, reference envelope and fixed GET URL', async () => {
  const { lookup, calls } = setup(createRouteLookup, route());
  const result = await lookup(' ba 123 ');
  assert.deepEqual(result, {
    route: {
      callsign: 'BAW123',
      flightNumber: 'BA123',
      airline: { name: 'British Airways', icao: 'BAW', iata: 'BA' },
      origin: {
        icao: 'EGLL',
        iata: 'LHR',
        name: 'Heathrow',
        municipality: 'London',
      },
      destination: null,
    },
    query: 'BA123',
    source: 'ADSBDB',
    referenceData: true,
    retrievedAt: TIME / 1000,
    message: MESSAGE,
  });
  assert.equal(calls[0].url, 'https://api.adsbdb.com/v0/callsign/BA123');
  assert.equal(calls[0].init.method, 'GET');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  result.route.airline.name = 'mutated';
  assert.equal((await lookup('BA123')).route.airline.name, 'British Airways');
});

test('each returned callsign field may establish an exact match; optional reference fields are null', async () => {
  await ['callsign', 'callsign_icao', 'callsign_iata'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const field = iterationValue;

      const data = {
        callsign: null,
        callsign_icao: null,
        callsign_iata: null,
        airline: null,
        origin: null,
        destination: null,
        [field]: 'BA123',
      };
      const { lookup } = setup(createRouteLookup, route(data));
      const result = await lookup('BA123');
      assert.equal(result.route.callsign, data.callsign_icao);
      assert.equal(result.route.flightNumber, data.callsign_iata);
      assert.equal(result.route.airline, null);
    },
    Promise.resolve(),
  );
});

test('404 and explicit unknown callsign are negative cached for exactly 60 seconds', async () => {
  await [
    () => new Response(null, { status: 404 }),
    { response: 'unknown callsign' },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const { lookup, calls, advance } = setup(createRouteLookup, body);
    const result = await lookup('BA123');
    assert.equal(result.route, null);
    assert.equal(result.message, MESSAGE);
    advance(59_999);
    assert.deepEqual(await lookup('BA123'), result);
    assert.equal(calls.length, 1);
    advance(1);
    await lookup('BA123');
    assert.equal(calls.length, 2);
  }, Promise.resolve());
});

test('route positive TTL is 15 minutes and does not slide on access', async () => {
  const { lookup, calls, advance } = setup(createRouteLookup, route());
  await lookup('BA123');
  advance(899_999);
  await lookup('BA123');
  assert.equal(calls.length, 1);
  advance(1);
  await lookup('BA123');
  assert.equal(calls.length, 2);
});

test('route mismatch, malformed envelope and unsafe fields fail rather than become unknown', async () => {
  await [
    null,
    [],
    {},
    { response: null },
    { response: 'unknown aircraft' },
    { response: { flightroute: null } },
    route({ callsign: 'BA124', callsign_icao: 'BAW124', callsign_iata: 'BA124' }),
    route({ airline: [] }),
    route({ origin: { name: 'secret\nvalue' } }),
    route({ destination: { name: 'x'.repeat(201) } }),
    route({ callsign_icao: 123 }),
    route({ origin: { icao_code: 'EGLLL' } }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const { lookup } = setup(createRouteLookup, body);
    await assert.rejects(
      lookup('BA123'),
      errorIs(502, 'INVALID_UPSTREAM_RESPONSE', 15),
    );
  }, Promise.resolve());
});

test('invalid parameters and configuration never fetch', async () => {
  [createRouteLookup, createTargetLookup].forEach((iterationValue) => {
    const factory = iterationValue;

    [
      { fetchImpl: null },
      { now: 1 },
      { timeoutMs: 0 },
      { timeoutMs: Infinity },
    ].forEach((iterationValueLocal) => {
      const config = iterationValueLocal;

      assert.throws(() => factory(config), TypeError);
    });
  });
  const routes = setup(createRouteLookup, route());
  await [
    undefined,
    null,
    {},
    [],
    123,
    '',
    'AB',
    '1234',
    'A1/../../x',
    'AB-123',
    'ABCDEFGHI1',
    'A1\0',
    ' '.repeat(101),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const value = iterationValue;

    await assert.rejects(routes.lookup(value), errorIs(400, 'INVALID_INPUT'));
  }, Promise.resolve());
  const targets = setup(createTargetLookup, snapshot());
  await [
    null,
    [],
    {},
    { kind: {}, value: 'A1' },
    { kind: ['hex'], value: 'abc123' },
    { kind: 'toString', value: 'A1' },
    { kind: '__proto__', value: 'A1' },
    { kind: 'hex', value: 'abc12' },
    { kind: 'hex', value: 'abc12g' },
    { kind: 'callsign', value: 'A' },
    { kind: 'callsign', value: 'BA W123' },
    { kind: 'callsign', value: 'ABCDEFGHI' },
    { kind: 'registration', value: 'G/TEST' },
    { kind: 'registration', value: 'A'.repeat(13) },
    { kind: 'hex', value: 123456 },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    await assert.rejects(targets.lookup(input), errorIs(400, 'INVALID_INPUT'));
  }, Promise.resolve());
  assert.equal(routes.calls.length + targets.calls.length, 0);
});

test('target exact matching across all kinds, aircraft fields and units', async () => {
  await [
    ['callsign', ' baw123 ', 'BAW123'],
    ['hex', 'ABC123', 'abc123'],
    ['registration', 'g-test', 'G-TEST'],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [kind, value, suffix] = iterationValue;

    const { lookup, calls } = setup(
      createTargetLookup,
      snapshot([
        aircraft({ hex: 'ffffff', flight: 'OTHER1', r: 'N123' }),
        aircraft(),
      ]),
    );
    assert.deepEqual(await lookup({ kind, value }), {
      flights: [
        {
          icao24: 'abc123',
          callsign: 'BAW123',
          country: null,
          latitude: 51,
          longitude: -1,
          altitude: 3048,
          velocity: 185.2,
          heading: 90,
          verticalRate: (1000 * 0.3048) / 60,
          onGround: false,
          lastPosition: TIME / 1000 - 2,
          lastContact: TIME / 1000 - 1,
          squawk: '1234',
        },
      ],
      time: TIME / 1000,
      source: 'ADSB.lol',
      stale: false,
      cached: false,
    });
    assert.equal(calls[0].url, `https://api.adsb.lol/v2/${kind}/${suffix}`);
  }, Promise.resolve());
});

test('target ground altitude and absent optional telemetry stay null', async () => {
  const { lookup } = setup(
    createTargetLookup,
    snapshot([
      aircraft({
        alt_baro: 'ground',
        gs: null,
        track: 360,
        baro_rate: '12',
        squawk: '9999',
        flight: undefined,
      }),
    ]),
  );
  const result = await lookup({ kind: 'hex', value: 'abc123' });
  assert.equal(result.flights[0].onGround, true);
  assert.equal(result.flights[0].callsign, '');
  ['altitude', 'velocity', 'heading', 'verticalRate', 'squawk'].forEach(
    (iterationValue) => {
      const key = iterationValue;
      assert.equal(result.flights[0][key], null);
    },
  );
});

test('target nonmatches return empty; multiple exact matches are never silently selected', async () => {
  const { lookup } = setup(
    createTargetLookup,
    snapshot([aircraft({ flight: 'BAW1234' })]),
  );
  assert.deepEqual((await lookup(CALLSIGN)).flights, []);
  await [
    CALLSIGN,
    { kind: 'hex', value: 'abc123' },
    { kind: 'registration', value: 'G-TEST' },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    const duplicate = setup(
      createTargetLookup,
      snapshot([aircraft(), aircraft({ seen: 60 })]),
    );
    await assert.rejects(
      duplicate.lookup(input),
      errorIs(502, 'AMBIGUOUS_TARGET', 15),
    );
  }, Promise.resolve());
});

test('strict snapshot freshness and bounded upstream envelope', async () => {
  await [
    null,
    {},
    { now: TIME, ac: {} },
    snapshot(Array(101).fill(aircraft())),
    snapshot([], TIME - 30_000),
    snapshot([], TIME + 5001),
    snapshot([], String(TIME)),
    snapshot([], null),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const { lookup } = setup(createTargetLookup, body);
    await assert.rejects(
      lookup(CALLSIGN),
      errorIs(502, 'INVALID_UPSTREAM_RESPONSE', 15),
    );
  }, Promise.resolve());
  await [TIME - 29_999, TIME + 5000].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const timestamp = iterationValue;

      const { lookup } = setup(createTargetLookup, snapshot([], timestamp));
      assert.equal((await lookup(CALLSIGN)).time, timestamp / 1000);
    },
    Promise.resolve(),
  );
});

test('drops missing coordinates, stale observations and malformed identity without coercion', async () => {
  await [
    { lat: null },
    { lon: '1' },
    { lat: 91 },
    { lon: -181 },
    { hex: '~abc123' },
    { hex: ' abc123 ' },
    { r: 'G/TEST' },
    { seen: -1 },
    { seen_pos: -1 },
    { seen: '1' },
    { seen_pos: null },
    { seen: 30 },
    { seen_pos: 30 },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const extra = iterationValue;

    const { lookup } = setup(createTargetLookup, snapshot([aircraft(extra)]));
    assert.deepEqual((await lookup(CALLSIGN)).flights, [], JSON.stringify(extra));
  }, Promise.resolve());
  await [123, 'TOO-LONG-CALLSIGN'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const flight = iterationValue;

      const { lookup } = setup(createTargetLookup, snapshot([aircraft({ flight })]));
      assert.deepEqual((await lookup({ kind: 'hex', value: 'abc123' })).flights, []);
    },
    Promise.resolve(),
  );
  const future = setup(
    createTargetLookup,
    snapshot([aircraft({ seen: 0, seen_pos: 0 })], TIME + 5000),
  );
  assert.equal((await future.lookup(CALLSIGN)).flights.length, 1);
});

test('target original TTL is 15 seconds, copies are isolated, cached aircraft freshness is revalidated', async () => {
  const { lookup, calls, advance } = setup(
    createTargetLookup,
    snapshot([aircraft({ seen_pos: 25 })]),
  );
  const result = await lookup(CALLSIGN);
  result.flights[0].latitude = 0;
  advance(4999);
  assert.equal((await lookup(CALLSIGN)).flights[0].latitude, 51);
  advance(1);
  assert.deepEqual((await lookup(CALLSIGN)).flights, []);
  advance(9999);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 1);
  advance(1);
  await lookup(CALLSIGN);
  assert.equal(calls.length, 2);
});

test('cache snapshot freshness invalidation triggers fetch, and never falls back on error', async () => {
  let broken = false;
  const { lookup, calls, advance } = setup(createTargetLookup, () => (broken
    ? new Response(null, { status: 500 })
    : Response.json(snapshot([], TIME - 25_000))));
  await lookup(CALLSIGN);
  advance(5000);
  broken = true;
  await assert.rejects(lookup(CALLSIGN), errorIs(502, 'UPSTREAM_ERROR', 15));
  await assert.rejects(lookup(CALLSIGN), errorIs(503, 'UPSTREAM_PAUSED', 15));
  assert.equal(calls.length, 2);
});

[
  ['route', createRouteLookup, 'BA123', 'BA124', route()],
  [
    'target',
    createTargetLookup,
    CALLSIGN,
    { kind: 'hex', value: 'abc123' },
    snapshot(),
  ],
].forEach((iterationValue) => {
  const [name, factory, input, other, body] = iterationValue;

  test(`${name}: coalescing, provider-wide 1 second pacing and max 2 concurrent requests`, async () => {
    const gate = deferred();
    const { lookup, calls, advance } = setup(factory, async () => {
      await gate.promise;
      return Response.json(body);
    });
    const first = lookup(input);
    const shared = lookup(input);
    assert.equal(calls.length, 1);
    await assert.rejects(lookup(other), errorIs(429, 'LOOKUP_PACED', 1));
    advance(999);
    await assert.rejects(lookup(other), errorIs(429, 'LOOKUP_PACED', 1));
    advance(1);
    const second = lookup(other).catch((error) => error);
    assert.equal(calls.length, 2);
    advance(1000);
    const third = name === 'route' ? 'BA125' : { kind: 'registration', value: 'G-TEST' };
    await assert.rejects(lookup(third), errorIs(503, 'LOOKUP_BUSY', 1));
    gate.resolve();
    const [a, b] = await Promise.all([first, shared]);
    assert.deepEqual(a, b);
    assert.notEqual(a, b);
    await second;
  });

  test(`${name}: Retry-After seconds/date, minimum 60 seconds and provider-wide cooldown`, async () => {
    await [
      [undefined, 60],
      ['2', 60],
      ['90', 90],
      [new Date(TIME + 120_000).toUTCString(), 120],
      ['bad', 60],
    ].reduce(async (previousIteration, iterationValueLocal) => {
      await previousIteration;
      const [header, seconds] = iterationValueLocal;

      let limited = true;
      const { lookup, calls, advance } = setup(factory, (_url, _init, time) => (limited
        ? new Response(null, {
          status: 429,
          headers: header === undefined ? {} : { 'Retry-After': header },
        })
        : Response.json(name === 'target' ? snapshot([], time) : body)));
      await assert.rejects(
        lookup(input),
        errorIs(429, 'UPSTREAM_RATE_LIMITED', seconds),
      );
      advance(seconds * 1000 - 1);
      await assert.rejects(lookup(other), errorIs(429, 'UPSTREAM_RATE_LIMITED', 1));
      assert.equal(calls.length, 1);
      advance(1);
      limited = false;
      await lookup(input);
      assert.equal(calls.length, 2);
    }, Promise.resolve());
  });

  test(`${name}: upstream/network/JSON failures pause 15 seconds, no retries or leaked errors`, async () => {
    await [
      [
        () => {
          throw Object.assign(new Error('secret'), { status: 418 });
        },
        'UPSTREAM_ERROR',
      ],
      [() => new Response('secret', { status: 503 }), 'UPSTREAM_ERROR'],
      [() => new Response('not json'), 'INVALID_UPSTREAM_RESPONSE'],
    ].reduce(async (previousIteration, iterationValueLocal) => {
      await previousIteration;
      const [fail, code] = iterationValueLocal;

      let broken = true;
      const { lookup, calls, advance } = setup(
        factory,
        () => (broken ? fail() : Response.json(body)),
      );
      await assert.rejects(lookup(input), errorIs(502, code, 15));
      await assert.rejects(lookup(other), errorIs(503, 'UPSTREAM_PAUSED', 15));
      advance(14_999);
      await assert.rejects(lookup(input), errorIs(503, 'UPSTREAM_PAUSED', 1));
      advance(1);
      broken = false;
      await lookup(input);
      assert.equal(calls.length, 2);
    }, Promise.resolve());
  });

  test(`${name}: deadline covers fetch and JSON parsing even when abort is ignored`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await [false, true].reduce(async (previousIteration, iterationValueLocal) => {
      await previousIteration;
      const parsing = iterationValueLocal;

      let signal;
      const { lookup, calls } = setup(
        factory,
        async (_url, init) => {
          signal = init.signal;
          if (parsing) return { ok: true, status: 200, json: () => new Promise(() => {}) };
          return new Promise(() => {});
        },
        { timeoutMs: 100 },
      );
      const work = lookup(input);
      const rejected = assert.rejects(work, errorIs(504, 'UPSTREAM_TIMEOUT', 15));
      await Promise.resolve();
      t.mock.timers.tick(100);
      await rejected;
      assert.equal(signal.aborted, true);
      await assert.rejects(lookup(other), errorIs(503, 'UPSTREAM_PAUSED', 15));
      assert.equal(calls.length, 1);
    }, Promise.resolve());
  });
});

test('route cache is bounded to 200 entries with least-recently-used eviction', async () => {
  const { lookup, calls, advance } = setup(createRouteLookup, (url) => Response.json(
    route({
      callsign: url.split('/').at(-1),
      callsign_icao: null,
      callsign_iata: null,
    }),
  ));
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;

    await lookup(`A${i}`);
    advance(1000);
  }, Promise.resolve());
  await lookup('A0'); // Keep the oldest entry; A1 is now the eviction candidate.
  await lookup('A200');
  assert.equal(calls.length, 201);
  await lookup('A0');
  advance(1000);
  await lookup('A1');
  assert.equal(calls.length, 202);
});

test('a concurrent generic failure cannot shorten a provider rate-limit cooldown', async () => {
  const gate = deferred();
  const { lookup, advance, calls } = setup(createRouteLookup, async (url) => {
    if (url.endsWith('BA123')) {
      await gate.promise;
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
  });
  const first = lookup('BA123');
  const rejected = assert.rejects(first, errorIs(502, 'UPSTREAM_ERROR', 120));
  advance(1000);
  await assert.rejects(lookup('BA124'), errorIs(429, 'UPSTREAM_RATE_LIMITED', 120));
  gate.resolve();
  await rejected;
  advance(60_000);
  await assert.rejects(lookup('BA125'), errorIs(429, 'UPSTREAM_RATE_LIMITED', 60));
  assert.equal(calls.length, 2);
});

test('expired route data is never served after an upstream failure', async () => {
  let broken = false;
  const { lookup, advance, calls } = setup(
    createRouteLookup,
    () => (broken ? new Response(null, { status: 500 }) : Response.json(route())),
  );
  await lookup('BA123');
  advance(900_000);
  broken = true;
  await assert.rejects(lookup('BA123'), errorIs(502, 'UPSTREAM_ERROR', 15));
  await assert.rejects(lookup('BA123'), errorIs(503, 'UPSTREAM_PAUSED', 15));
  assert.equal(calls.length, 2);
});

test('timeout releases capacity and a late response cannot install a cooldown or cache entry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred();
  let first = true;
  const { lookup, advance, calls } = setup(
    createRouteLookup,
    async () => {
      if (first) {
        first = false;
        return gate.promise;
      }
      return Response.json(route());
    },
    { timeoutMs: 100 },
  );
  const rejected = assert.rejects(
    lookup('BA123'),
    errorIs(504, 'UPSTREAM_TIMEOUT', 15),
  );
  t.mock.timers.tick(100);
  await rejected;
  advance(15_000);
  await lookup('BA123');
  gate.resolve(
    new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
  );
  await Promise.resolve();
  await Promise.resolve();
  advance(1000);
  // A different key confirms the late 429 did not change the provider budget.
  await assert.rejects(
    lookup('BA124'),
    errorIs(502, 'INVALID_UPSTREAM_RESPONSE', 15),
  );
  assert.equal(calls.length, 3);
});

test('a new failure after an expired rate limit creates an ordinary 15-second pause', async () => {
  let limited = true;
  const { lookup, advance } = setup(
    createRouteLookup,
    () => new Response(null, { status: limited ? 429 : 500 }),
  );
  await assert.rejects(lookup('BA123'), errorIs(429, 'UPSTREAM_RATE_LIMITED', 60));
  advance(60_000);
  limited = false;
  await assert.rejects(lookup('BA123'), errorIs(502, 'UPSTREAM_ERROR', 15));
  await assert.rejects(lookup('BA124'), errorIs(503, 'UPSTREAM_PAUSED', 15));
});

test('target 404 is an upstream failure, not cached successful no-data', async () => {
  const { lookup, calls } = setup(
    createTargetLookup,
    () => new Response(null, { status: 404 }),
  );
  await assert.rejects(lookup(CALLSIGN), errorIs(502, 'UPSTREAM_ERROR', 15));
  await assert.rejects(lookup(CALLSIGN), errorIs(503, 'UPSTREAM_PAUSED', 15));
  assert.equal(calls.length, 1);
});
