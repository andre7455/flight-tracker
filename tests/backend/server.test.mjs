import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  mkdtemp, mkdir, writeFile, symlink, rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createServer,
  DEFAULT_BBOX,
  normalizeStates,
  parseBbox,
  parseRetryAfter,
} from '../../backend/server.mjs';

const REFERENCE_TIME = 1700000001;
const state = [
  'abc123',
  ' BA123  ',
  'United Kingdom',
  1699999999,
  1700000000,
  -0.12,
  51.5,
  1000,
  false,
  220,
  180,
  -2,
  null,
  1100,
  '1234',
];

const upstream = (states, referenceTime = REFERENCE_TIME) => Response.json({
  time: referenceTime,
  states:
      states === undefined
        ? [
          [
            ...state.slice(0, 3),
            referenceTime - 2,
            referenceTime - 1,
            ...state.slice(5),
          ],
        ]
        : states,
});
const areaQuery = (lamin, lamax, lomin, lomax) => `/api/flights?lamin=${lamin}&lamax=${lamax}&lomin=${lomin}&lomax=${lomax}`;
const wideArea = areaQuery(40, 60, -10, 10);
const nestedArea = areaQuery(51, 52, -1, 0);
const box = (n) => `lamin=${n}&lamax=${n + 1}&lomin=0&lomax=1`;
const quiet = { warn() {}, error() {} };

const airportFixtures = [
  {
    icao: 'EGLL',
    iata: 'LHR',
    name: 'London Heathrow Airport',
    latitude: 51.47,
    longitude: -0.45,
    country: 'GB',
    municipality: 'London',
    type: 'large_airport',
    scheduledService: true,
  },
  {
    icao: 'LFPG',
    iata: 'CDG',
    name: 'Charles de Gaulle Airport',
    latitude: 49.01,
    longitude: 2.55,
    country: 'FR',
    municipality: 'Paris',
    type: 'large_airport',
    scheduledService: true,
  },
  {
    icao: 'EGTF',
    iata: null,
    name: 'Synthetic Test Airport',
    latitude: 51.35,
    longitude: -0.56,
    country: 'GB',
    municipality: 'Test Municipality',
    type: 'medium_airport',
    scheduledService: false,
  },
];

async function start(t, options = {}) {
  const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'airport-api-test-'));
  t.after(() => rm(fixtureDir, { recursive: true, force: true }));
  const airportDataPath = path.join(fixtureDir, 'airports.json');
  await writeFile(
    airportDataPath,
    JSON.stringify({
      source: 'OurAirports',
      updatedAt: '2026-10-31',
      airports: airportFixtures,
    }),
  );
  const server = createServer({
    clientId: '',
    clientSecret: '',
    aisApiKey: '',
    logger: quiet,
    now: () => REFERENCE_TIME * 1000,
    airportDataPath,
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    server.closeAllConnections();
    await closed;
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    base,
    get: (url = '/api/flights', init = undefined) => fetch(base + url, init),
  };
}

test('personal lookup endpoints reject duplicate, missing and unexpected parameters without provider calls', async (t) => {
  const { get } = await start(t, {
    fetchImpl() {
      assert.fail('Unexpected provider call');
    },
  });
  await [
    '/api/route',
    '/api/route?flight=BA123&flight=BA123',
    '/api/route?flight=BA123&token=secret',
    '/api/route?flight=123',
    '/api/target',
    '/api/target?kind=hex&value=abc123&value=abc124',
    '/api/target?kind=url&value=anything',
    '/api/target?kind=hex&value=zzzzzz',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const url = iterationValue;

    assert.equal((await get(url)).status, 400, url);
  }, Promise.resolve());
});

test('route lookup is key-free, shared and clearly reference-only', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    clientId: 'secret-id',
    clientSecret: 'secret',
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.headers?.Authorization, undefined);
      return Response.json({
        response: {
          flightroute: {
            callsign: 'BA123',
            callsign_icao: 'BAW123',
            callsign_iata: 'BA123',
            airline: { name: 'British Airways', icao: 'BAW', iata: 'BA' },
            origin: { icao_code: 'EGLL', iata_code: 'LHR', name: 'Heathrow' },
            destination: { icao_code: 'OTHH', iata_code: 'DOH', name: 'Hamad' },
          },
        },
      });
    },
  });
  const result = await (await get('/api/route?flight=BA123')).json();
  assert.equal(result.referenceData, true);
  assert.equal(result.route.callsign, 'BAW123');
  assert.equal(result.route.destination.iata, 'DOH');
  assert.match(result.message, /not a verified itinerary/);
  assert.equal((await get('/api/route?flight=ba123')).status, 200);
  assert.deepEqual(calls, ['https://api.adsbdb.com/v0/callsign/BA123']);
});

test('target lookups bypass OpenSky, share cache and preserve provider attribution', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    clientId: 'secret-id',
    clientSecret: 'secret',
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.headers?.Authorization, undefined);
      return Response.json({
        now: REFERENCE_TIME * 1000,
        ac: [
          {
            hex: 'abc123',
            flight: 'BAW123  ',
            lat: 50,
            lon: 8,
            seen: 0,
            seen_pos: 1,
            alt_baro: 30000,
            gs: 400,
          },
        ],
      });
    },
  });
  const result = await (await get('/api/target?kind=callsign&value=BAW123')).json();
  assert.equal(result.source, 'ADSB.lol');
  assert.equal(result.flights.length, 1);
  assert.equal(result.flights[0].icao24, 'abc123');
  assert.equal((await get('/api/target?kind=callsign&value=BAW123')).status, 200);
  assert.deepEqual(calls, ['https://api.adsb.lol/v2/callsign/BAW123']);
});

test('target provider cooldown spans viewers and target keys, with safe retry headers', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
    },
  });
  await ['abc123', 'abc124'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const value = iterationValue;

    const response = await get(`/api/target?kind=hex&value=${value}`);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '90');
    assert.equal((await response.json()).code, 'UPSTREAM_RATE_LIMITED');
  }, Promise.resolve());
  assert.equal(calls, 1);
});

test('photos validate exactly one ICAO before any provider request', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      throw Error('must not fetch');
    },
  });
  await [
    '',
    '?icao24=',
    '?icao24=abc12',
    '?icao24=abc123&icao24=abc123',
    '?icao24=abc123%20',
    '?icao24=zzzzzz',
    '?callsign=BA123',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const res = await get(`/api/photos${query}`);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_ICAO24');
  }, Promise.resolve());
  assert.equal(calls, 0);
});

test('photos are key-free, catalog independent, metadata-only and do not forward authorization', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    airportDataPath: '/nonexistent/photo-test-airports.json',
    clientId: 'private-client',
    clientSecret: 'private-secret',
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.headers.authorization, undefined);
      assert.equal(
        init.headers['User-Agent'],
        'WaypointFlightTracker/1.0 (aircraft reference thumbnails)',
      );
      return Response.json({
        status: 200,
        count: 1,
        data: [
          {
            image:
              'https://airport-data.com/images/aircraft/thumbnails/001/939/001939596.jpg',
            link: 'https://airport-data.com/aircraft/photo/001939596',
            photographer: 'MarkPasqualino',
          },
        ],
      });
    },
  });
  const res = await get('/api/photos?icao24=3C675A&callsign=IGNORED&type=A320', {
    headers: { Authorization: 'Bearer browser-secret' },
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.icao24, '3c675a');
  assert.equal(result.referenceData, true);
  assert.equal(result.available, true);
  assert.equal(result.source, 'Airport-Data.com');
  assert.deepEqual(calls, [
    'https://airport-data.com/api/ac_thumb.json?m=3c675a&n=1',
  ]);
  assert.equal((await get('/api/health')).status, 200);
});

test('photo failures are sanitized and independent of weather/OpenSky admission and credentials', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async (url) => {
      if (String(url).startsWith('https://airport-data.com/')) return Response.json({ status: 404 });
      throw Error('private upstream credentials');
    },
  });
  assert.equal((await get('/api/flights')).status, 502);
  assert.equal((await get('/api/weather?airport=EGLL')).status, 502);
  const result = await (await get('/api/photos?icao24=abc123')).json();
  assert.equal(result.available, false);
  assert.equal(result.photo, null);
  clock += 1000;
  assert.equal((await get('/api/photos?icao24=abc124')).status, 200);
  const failing = await start(t, {
    fetchImpl: async () => {
      throw Object.assign(Error('private token'), { status: 418, code: 'SECRET' });
    },
  });
  const failure = await failing.get('/api/photos?icao24=abc123');
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), {
    code: 'PHOTOS_UNAVAILABLE',
    message: 'The photograph provider is temporarily unavailable.',
  });
});

test('photo HTTP errors include safe retry headers and timeouts', async (t) => {
  const limited = await start(t, {
    fetchImpl: async () => new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
  });
  const res = await limited.get('/api/photos?icao24=abc123');
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '7');
  assert.equal((await res.json()).retryAfter, 7);
  const timeout = await start(t, {
    timeoutMs: 10,
    fetchImpl: async () => new Promise(() => {}),
  });
  assert.equal((await timeout.get('/api/photos?icao24=abc123')).status, 504);
});

// Use raw HTTP here: fetch/URL would normalize traversal paths before sending them.
async function raw(base, requestPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(base, { path: requestPath, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString(),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Pure helpers also document units and the treatment of missing OpenSky values.
test('API-only mode never resolves static directories and keeps API routes available', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    serveStatic: false,
    // Invalid path types would cause a 500 if static resolution were attempted.
    publicDir: {},
    leafletDir: {},
    fetchImpl: async () => {
      calls += 1;
      return upstream();
    },
  });
  assert.deepEqual(await (await get('/api/health')).json(), { status: 'ok' });
  assert.equal(
    (await (await get('/api/config')).json()).provider,
    'OpenSky Network',
  );
  await [
    '/',
    '/index.html',
    '/js/app.js',
    '/css/styles.css',
    '/assets/favicon.svg',
    '/vendor/leaflet/leaflet.js',
    '/unknown',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const route = iterationValue;

    await ['GET', 'HEAD', 'POST'].reduce(
      async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const method = iterationValueLocal;

        assert.equal(
          (await get(route, { method })).status,
          404,
          `${method} ${route}`,
        );
      },
      Promise.resolve(),
    );
  }, Promise.resolve());
  assert.equal(calls, 0);
  assert.equal((await get('/api/airports?q=Heathrow')).status, 200);
  assert.equal((await get('/api/atc?airport=EGLL')).status, 200);
  assert.equal((await get('/api/history?icao24=abc123')).status, 503);
  assert.equal((await get('/api/missing')).status, 404);
  assert.equal((await get('/api/flights', { method: 'POST' })).status, 405);
  assert.equal((await get()).status, 200);
  assert.equal(calls, 1);
});

test('SERVE_STATIC=false is the default API-only setting and explicit true overrides it', async (t) => {
  const previous = process.env.SERVE_STATIC;
  process.env.SERVE_STATIC = 'false';
  try {
    const disabled = await start(t);
    assert.equal((await disabled.get('/')).status, 404);
    const enabled = await start(t, { serveStatic: true });
    assert.equal((await enabled.get('/')).status, 200);
  } finally {
    if (previous === undefined) delete process.env.SERVE_STATIC;
    else process.env.SERVE_STATIC = previous;
  }
});

test('different clients and nested views share an area snapshot with inclusive bounds filtering', async (t) => {
  const calls = [];
  const outside = [...state];
  outside[0] = 'abc124';
  outside[6] = 55;
  const boundary = [...state];
  boundary[0] = 'abc125';
  boundary[5] = -1;
  boundary[6] = 51;
  const { get } = await start(t, {
    fetchImpl: async (url) => {
      calls.push(String(url));
      return upstream([state, outside, boundary]);
    },
  });
  const original = await (
    await get(wideArea, { headers: { 'X-Client': 'one' } })
  ).json();
  const nested = await (
    await get(nestedArea, { headers: { 'X-Client': 'two' } })
  ).json();
  assert.equal(original.cached, false);
  assert.equal(nested.cached, true);
  assert.equal(nested.time, original.time);
  assert.deepEqual(
    nested.flights.map((f) => f.icao24),
    ['abc123', 'abc125'],
  );
  assert.equal(
    (await (await get(areaQuery(51.4, 51.6, -0.2, -0.1))).json()).flights.length,
    1,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.fromEntries(new URL(calls[0]).searchParams), {
    lamin: '40',
    lamax: '60',
    lomin: '-10',
    lomax: '10',
  });
});

test('focused aircraft reuse fresh regional presence but missing aircraft still use native targeted lookup', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    minRequestIntervalMs: 0,
    fetchImpl: async (url) => {
      calls.push(String(url));
      return upstream();
    },
  });
  await get(wideArea);
  const present = await (await get('/api/flights?icao24=ABC123')).json();
  assert.equal(present.cached, true);
  assert.deepEqual(
    present.flights.map((f) => f.icao24),
    ['abc123'],
  );
  assert.equal(calls.length, 1);
  const missing = await (await get('/api/flights?icao24=abc124')).json();
  assert.equal(missing.cached, false);
  assert.deepEqual(missing.flights, []);
  assert.deepEqual(Object.fromEntries(new URL(calls[1]).searchParams), {
    icao24: 'abc124',
  });
});

test('disjoint, partially overlapping and larger areas keep their native provider bounds', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    minRequestIntervalMs: 0,
    fetchImpl: async (url) => {
      calls.push(String(url));
      return upstream();
    },
  });
  await [
    wideArea,
    areaQuery(61, 62, -1, 0),
    areaQuery(59, 61, -1, 0),
    areaQuery(39, 63, -11, 11),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const body = await (await get(query)).json();
    assert.equal(body.cached, false);
    assert.equal(
      new URL(calls.at(-1)).search,
      new URL(query, 'http://local').search,
    );
  }, Promise.resolve());
  assert.equal(calls.length, 4);
});

test('nested and focused reuse never extend the original 15-second area TTL', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return upstream(undefined, clock / 1000);
    },
  });
  await get(wideArea);
  clock += 14000;
  await [nestedArea, '/api/flights?icao24=abc123'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      const body = await (await get(query)).json();
      assert.equal(body.cached, true);
      assert.equal(body.time, REFERENCE_TIME);
    },
    Promise.resolve(),
  );
  clock += 1000;
  assert.equal((await (await get(nestedArea)).json()).cached, false);
  assert.equal(calls, 2);
});

test('covering cache skips old snapshots and selects another fresh valid covering entry', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    minRequestIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return upstream(undefined, calls === 1 ? REFERENCE_TIME - 20 : clock / 1000);
    },
  });
  await get(wideArea);
  clock += 10000;
  assert.equal((await (await get(areaQuery(41, 59, -9, 9))).json()).cached, false);
  const body = await (await get(nestedArea)).json();
  assert.equal(body.cached, true);
  assert.equal(body.time, clock / 1000);
  assert.equal(calls, 2);
});

test('reused regional responses recheck each position and contact, including focused lookup absence', async (t) => {
  await [3, 4].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const index = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    const aircraft = [...state];
    aircraft[index] = REFERENCE_TIME - 20;
    let calls = 0;
    const { get } = await start(t, {
      now: () => clock,
      minRequestIntervalMs: 0,
      fetchImpl: async () => {
        calls += 1;
        return upstream([aircraft]);
      },
    });
    await get(wideArea);
    clock += 10000;
    const body = await (await get(nestedArea)).json();
    assert.equal(body.cached, true);
    assert.deepEqual(body.flights, []);
    assert.equal(
      (await (await get('/api/flights?icao24=abc123')).json()).cached,
      false,
    );
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('nested in-flight views await one covering request and filter at completion', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const oldPosition = [...state];
  oldPosition[0] = 'abc124';
  oldPosition[3] = REFERENCE_TIME - 20;
  const outside = [...state];
  outside[0] = 'abc125';
  outside[6] = 55;
  const { get } = await start(t, {
    now: () => clock,
    maxConcurrent: 1,
    fetchImpl: async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return upstream([state, oldPosition, outside]);
    },
  });
  const first = get(wideArea);
  await entered.promise;
  const nested = get(nestedArea);
  // A health round-trip lets the nested request reach the server before release.
  await get('/api/health');
  clock += 10000;
  release.resolve();
  assert.equal((await first).status, 200);
  const response = await nested;
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.cached, true);
  assert.equal(body.time, REFERENCE_TIME);
  assert.deepEqual(
    body.flights.map((f) => f.icao24),
    ['abc123'],
  );
  assert.equal(calls, 1);
});

test('partially overlapping and disjoint requests do not join an in-flight region', async (t) => {
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return upstream();
    },
  });
  const first = get(wideArea);
  await entered.promise;
  await [areaQuery(59, 61, -1, 0), areaQuery(70, 71, -1, 0)].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      const response = await get(query);
      assert.equal(response.status, 429);
      assert.equal((await response.json()).code, 'SERVER_RATE_LIMITED');
    },
    Promise.resolve(),
  );
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal(calls, 1);
});

test('covering in-flight errors propagate without stale fallback and stale completion fails closed', async (t) => {
  await ['network', 'snapshot'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const failure = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    const entered = deferred();
    const release = deferred();
    let calls = 0;
    const { get } = await start(t, {
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return upstream();
        entered.resolve();
        await release.promise;
        if (failure === 'network') throw Error('private upstream error');
        return upstream();
      },
    });
    await get(wideArea);
    clock += 15000;
    const first = get(wideArea);
    await entered.promise;
    const nested = get(nestedArea);
    await get('/api/health');
    if (failure === 'snapshot') clock += 15000;
    release.resolve();
    await (
      await Promise.all([first, nested])
    ).reduce(async (previousIterationLocal, iterationValueLocal) => {
      await previousIterationLocal;
      const response = iterationValueLocal;

      assert.equal(response.status, failure === 'network' ? 502 : 503);
      assert.equal((await response.json()).flights, undefined);
    }, Promise.resolve());
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('fresh covering cache works during global cooldown only until its original TTL expires', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    minRequestIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? upstream()
        : new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    },
  });
  await get(wideArea);
  assert.equal((await get(areaQuery(70, 71, 20, 21))).status, 429);
  assert.equal((await (await get(nestedArea)).json()).cached, true);
  assert.equal(
    (await (await get('/api/flights?icao24=abc123')).json()).cached,
    true,
  );
  clock += 15000;
  const blocked = await get(nestedArea);
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).flights, undefined);
  assert.equal(calls, 2);
});

test('normalization trims callsigns, uses geometric altitude, and drops unmappable aircraft', () => {
  const barometric = [...state];
  barometric[13] = null;
  barometric[8] = true;
  barometric[9] = null;
  const missing = [...state];
  missing[5] = null;
  const invalid = [...state];
  invalid[6] = 91;
  const result = normalizeStates(
    [state, barometric, missing, invalid, null],
    REFERENCE_TIME,
  );
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], {
    icao24: 'abc123',
    callsign: 'BA123',
    country: 'United Kingdom',
    longitude: -0.12,
    latitude: 51.5,
    altitude: 1100,
    velocity: 220,
    heading: 180,
    verticalRate: -2,
    onGround: false,
    lastPosition: 1699999999,
    lastContact: 1700000000,
    squawk: '1234',
  });
  assert.equal(result[1].altitude, 1000);
  assert.equal(result[1].velocity, null);
  assert.equal(result[1].onGround, true);
  assert.deepEqual(normalizeStates(null), []);
});

test('normalization requires fresh numeric position and contact timestamps, including boundaries', () => {
  [3, 4].forEach((iterationValue) => {
    const index = iterationValue;

    [
      undefined,
      null,
      '1700000000',
      NaN,
      Infinity,
      REFERENCE_TIME - 30,
      REFERENCE_TIME - 31,
      REFERENCE_TIME + 5.001,
    ].forEach((iterationValueLocal) => {
      const timestamp = iterationValueLocal;

      const aircraft = [...state];
      aircraft[index] = timestamp;
      assert.deepEqual(
        normalizeStates([aircraft], REFERENCE_TIME),
        [],
        `field ${index}: ${timestamp}`,
      );
    });
    [REFERENCE_TIME - 29.999, REFERENCE_TIME + 5].forEach((iterationValueLocal) => {
      const timestamp = iterationValueLocal;

      const aircraft = [...state];
      aircraft[index] = timestamp;
      assert.equal(normalizeStates([aircraft], REFERENCE_TIME).length, 1);
    });
  });
  const current = [...state];
  current[4] = Date.now() / 1000;
  [, , , , current[3]] = current;
  assert.equal(normalizeStates([current]).length, 1);
});

test('old, future, missing and nonnumeric snapshot times fail closed with 503', async (t) => {
  await [
    REFERENCE_TIME - 30,
    REFERENCE_TIME - 31,
    REFERENCE_TIME + 5.001,
    undefined,
    null,
    String(REFERENCE_TIME),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const time = iterationValue;

    let calls = 0;
    const { get } = await start(t, {
      minRequestIntervalMs: 0,
      fetchImpl: async () => {
        calls += 1;
        return Response.json({ time, states: [state] });
      },
    });
    await Array.from(
      { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
      (_, iterationIndex) => 0 + iterationIndex * 1,
    ).reduce(async (previousIterationLocal) => {
      await previousIterationLocal;

      const response = await get();
      assert.equal(response.status, 503, String(time));
      const body = await response.json();
      assert.equal(body.code, 'STALE_UPSTREAM_DATA');
      assert.match(body.message, /30 seconds.*5 seconds/);
      assert.equal(body.flights, undefined);
    }, Promise.resolve());
    assert.equal(calls, 2, 'Invalid snapshots must not be cached');
  }, Promise.resolve());
});

test('snapshot freshness accepts just under 30 seconds old and exactly 5 seconds ahead', async (t) => {
  await [REFERENCE_TIME - 29.999, REFERENCE_TIME + 5].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const time = iterationValue;

      const { get } = await start(t, {
        fetchImpl: async () => upstream([state], time),
      });
      const response = await get();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).flights.length, 1);
    },
    Promise.resolve(),
  );
});

test('live responses filter missing, old and future aircraft positions and contacts', async (t) => {
  const invalid = [];
  [3, 4].forEach((iterationValue) => {
    const index = iterationValue;

    [null, undefined, REFERENCE_TIME - 30, REFERENCE_TIME + 6].forEach(
      (iterationValueLocal) => {
        const timestamp = iterationValueLocal;

        const aircraft = [...state];
        aircraft[index] = timestamp;
        invalid.push(aircraft);
      },
    );
  });
  const { get } = await start(t, {
    fetchImpl: async () => upstream([...invalid, state]),
  });
  const body = await (await get()).json();
  assert.equal(body.flights.length, 1);
  assert.equal(body.flights[0].lastPosition, state[3]);
  assert.equal(typeof body.flights[0].lastPosition, 'number');
});

test('cache hits discard aircraft exactly when either timestamp reaches 30 seconds', async (t) => {
  await [3, 4].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const index = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    let calls = 0;
    const aircraft = [...state];
    aircraft[index] = REFERENCE_TIME - 20;
    const { get } = await start(t, {
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return upstream([aircraft]);
      },
    });
    assert.equal((await (await get()).json()).flights.length, 1);
    clock += 9999;
    const before = await (await get()).json();
    assert.equal(before.cached, true);
    assert.equal(before.flights.length, 1);
    clock += 1;
    const boundary = await (await get()).json();
    assert.equal(boundary.cached, true);
    assert.deepEqual(boundary.flights, []);
    assert.equal(calls, 1);
  }, Promise.resolve());
});

test('cached snapshots are rejected at the freshness boundary before the 15-second cache TTL', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return upstream(undefined, clock / 1000 - 20);
    },
  });
  assert.equal((await get()).status, 200);
  clock += 9999;
  assert.equal((await (await get()).json()).cached, true);
  clock += 1;
  const expired = await get();
  assert.equal(expired.status, 503);
  const body = await expired.json();
  assert.equal(body.code, 'STALE_UPSTREAM_DATA');
  assert.equal(body.flights, undefined);
  assert.equal(calls, 1);
  clock += 5000;
  assert.equal((await (await get()).json()).cached, false);
  assert.equal(calls, 2);
});

test('cache hits recheck future skew after the server clock moves backwards', async (t) => {
  await ['snapshot', 3, 4].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const target = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    const aircraft = [...state];
    if (target !== 'snapshot') aircraft[target] = REFERENCE_TIME + 5;
    const { get } = await start(t, {
      now: () => clock,
      fetchImpl: async () => upstream(
        [aircraft],
        target === 'snapshot' ? REFERENCE_TIME + 5 : REFERENCE_TIME,
      ),
    });
    assert.equal((await (await get()).json()).flights.length, 1);
    clock -= 1;
    const response = await get();
    const body = await response.json();
    if (target === 'snapshot') {
      assert.equal(response.status, 503);
      assert.equal(body.code, 'STALE_UPSTREAM_DATA');
      assert.equal(body.flights, undefined);
    } else {
      assert.equal(response.status, 200);
      assert.equal(body.cached, true);
      assert.deepEqual(body.flights, []);
    }
  }, Promise.resolve());
});

test('an expired cache cannot mask a stale upstream snapshot', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => upstream(),
  });
  assert.equal((await get()).status, 200);
  clock += 30000;
  const response = await get();
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'STALE_UPSTREAM_DATA');
  assert.equal(body.flights, undefined);
});

test('bbox defaults, finite numeric syntax and geographic bounds', () => {
  assert.deepEqual(parseBbox(new URLSearchParams()), DEFAULT_BBOX);
  assert.deepEqual(
    parseBbox(new URLSearchParams('lamin=-90&lamax=90&lomin=-180&lomax=180')),
    {
      lamin: -90,
      lamax: 90,
      lomin: -180,
      lomax: 180,
    },
  );
  assert.equal(
    parseBbox(new URLSearchParams('lamin=1e1&lamax=11&lomin=0&lomax=1')).lamin,
    10,
  );
  [
    'lamin=1',
    'lamin=&lamax=2&lomin=0&lomax=1',
    'lamin=NaN&lamax=2&lomin=0&lomax=1',
    'lamin=Infinity&lamax=2&lomin=0&lomax=1',
    'lamin=1e999&lamax=2&lomin=0&lomax=1',
    'lamin=0x10&lamax=20&lomin=0&lomax=1',
    'lamin=1oops&lamax=2&lomin=0&lomax=1',
    'lamin=91&lamax=92&lomin=0&lomax=1',
    'lamin=1&lamax=1&lomin=0&lomax=1',
    'lamin=2&lamax=1&lomin=0&lomax=1',
    'lamin=1&lamax=2&lomin=180&lomax=-180',
    'lamin=1&lamax=2&lomin=0&lomax=181',
    'lamin=1&lamin=2&lamax=3&lomin=0&lomax=1',
  ].forEach((iterationValue) => {
    const query = iterationValue;

    assert.throws(
      () => parseBbox(new URLSearchParams(query)),
      { code: 'INVALID_BBOX', status: 400 },
      query,
    );
  });
});

test('health and config never call upstream and never expose credentials', async (t) => {
  const { get } = await start(t, {
    clientId: 'private-id',
    clientSecret: 'private-secret',
    fetchImpl() {
      assert.fail('Unexpected external call');
    },
  });
  assert.deepEqual(await (await get('/api/health')).json(), { status: 'ok' });
  assert.deepEqual(await (await get('/api/config')).json(), {
    refreshInterval: 15000,
    maxDataAgeSeconds: 30,
    provider: 'OpenSky Network',
    personalTrackingDefault: true,
    followedFlightsEnabled: true,
    boats: {
      configured: false,
      provider: 'AISStream',
      maxDataAgeSeconds: 180,
      targetLimit: 200,
    },
    authenticated: true,
    historyEnabled: true,
    airportHistoryEnabled: true,
  });
});

test('invalid bbox is rejected before fetch; GET-only API and unknown routes are explicit', async (t) => {
  const { get } = await start(t, {
    fetchImpl() {
      assert.fail('Unexpected external call');
    },
  });
  const response = await get('/api/flights?lamin=abc');
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'INVALID_BBOX');
  assert.equal((await get('/api/nope')).status, 404);
  const post = await get('/api/flights', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
});

test('proxy normalizes data and caches for exactly 15 seconds with canonical bbox keys', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  const calls = [];
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return upstream(undefined, clock / 1000);
    },
  });
  const first = await (await get()).json();
  assert.equal(first.cached, false);
  assert.equal(first.stale, false);
  assert.equal(first.source, 'OpenSky Network');
  assert.equal(first.time, 1700000001);
  assert.equal(first.flights[0].altitude, 1100);
  assert.deepEqual(
    Object.fromEntries(calls[0].url.searchParams),
    Object.fromEntries(
      Object.entries(DEFAULT_BBOX).map(([key, value]) => [key, String(value)]),
    ),
  );
  assert.equal(calls[0].url.origin, 'https://opensky-network.org');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  clock += 14999;
  const cached = await get('/api/flights?lamin=34.0&lamax=72&lomin=-25&lomax=45');
  assert.equal((await cached.json()).cached, true);
  assert.equal(cached.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  clock += 1;
  assert.equal((await (await get()).json()).cached, false);
  assert.equal(calls.length, 2);
});

test('targeted flights forward only the canonical address and defensively filter provider results', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    minRequestIntervalMs: 0,
    fetchImpl: async (url) => {
      calls.push(new URL(url));
      return upstream([state, ['def456', ...state.slice(1)]]);
    },
  });
  const response = await get('/api/flights?icao24=AbC123');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    flights: normalizeStates([state], REFERENCE_TIME),
    time: REFERENCE_TIME,
    source: 'OpenSky Network',
    cached: false,
    stale: false,
  });
  assert.equal(
    calls[0].origin + calls[0].pathname,
    'https://opensky-network.org/api/states/all',
  );
  assert.deepEqual([...calls[0].searchParams], [['icao24', 'abc123']]);
  const absent = await get('/api/flights?icao24=000000');
  assert.deepEqual((await absent.json()).flights, []);
  const bbox = await (await get()).json();
  assert.equal(bbox.cached, false);
  assert.equal(bbox.flights.length, 2);
  const regionalHit = await (await get('/api/flights?icao24=DEF456')).json();
  assert.equal(regionalHit.flights[0].icao24, 'def456');
  assert.equal(regionalHit.cached, true);
  assert.equal(
    (await (await get('/api/flights?icao24=ABC123')).json()).cached,
    true,
  );
  assert.equal(calls.length, 3);
});

test('targeted flights reject missing, invalid, duplicate and mixed addresses before fetch', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl() {
      calls += 1;
      assert.fail('Unexpected external call');
    },
  });
  await [
    'icao24',
    'icao24=',
    'icao24=abc12',
    'icao24=abc1234',
    'icao24=ghijkl',
    'icao24=%20abc123',
    'icao24=abc123%20',
    'icao24=abc%0A12',
    'icao24=abc123%0A',
    'icao24=abc123%0D',
    'icao24=abc123&icao24=ABC123',
    'icao24=&icao24=abc123',
    ...Object.keys(DEFAULT_BBOX).map((name) => `icao24=abc123&${name}=`),
    `icao24=abc123&${box(0)}`,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await get(`/api/flights?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).flights, undefined, query);
  }, Promise.resolve());
  assert.equal(calls, 0);
});

test('targeted flights coalesce canonical case variants and cache for exactly 15 seconds', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const entered = deferred();
  const release = deferred();
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return upstream(undefined, clock / 1000);
    },
  });
  const first = get('/api/flights?icao24=ABC123');
  await entered.promise;
  const second = get('/api/flights?icao24=aBc123');
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  release.resolve();
  await (
    await Promise.all([first, second])
  ).reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.cached, false);
    assert.equal(body.flights[0].icao24, 'abc123');
  }, Promise.resolve());
  assert.equal(calls, 1);
  clock += 14999;
  assert.equal(
    (await (await get('/api/flights?icao24=abc123')).json()).cached,
    true,
  );
  assert.equal(calls, 1);
  clock += 1;
  assert.equal(
    (await (await get('/api/flights?icao24=AbC123')).json()).cached,
    false,
  );
  assert.equal(calls, 2);
});

test('targeted flights reject stale, future, missing and nonnumeric snapshots without caching failures', async (t) => {
  await [
    REFERENCE_TIME - 30,
    REFERENCE_TIME + 5.001,
    null,
    undefined,
    String(REFERENCE_TIME),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const time = iterationValue;

    let calls = 0;
    const { get } = await start(t, {
      minRequestIntervalMs: 0,
      fetchImpl: async () => {
        calls += 1;
        return Response.json({ time, states: [state] });
      },
    });
    await ['abc123', 'ABC123'].reduce(
      async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const address = iterationValueLocal;

        const response = await get(`/api/flights?icao24=${address}`);
        assert.equal(response.status, 503);
        const body = await response.json();
        assert.equal(body.code, 'STALE_UPSTREAM_DATA');
        assert.equal(body.flights, undefined);
      },
      Promise.resolve(),
    );
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('targeted flights enforce position and contact freshness on loads and cache hits', async (t) => {
  await [3, 4].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const index = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    let calls = 0;
    const aircraft = [...state];
    aircraft[index] = REFERENCE_TIME - 20;
    const invalid = [
      null,
      undefined,
      String(REFERENCE_TIME),
      REFERENCE_TIME - 30,
      REFERENCE_TIME + 5.001,
    ].map((time) => {
      const row = [...state];
      row[index] = time;
      return row;
    });
    const { get } = await start(t, {
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return upstream([aircraft, ...invalid]);
      },
    });
    assert.equal(
      (await (await get('/api/flights?icao24=abc123')).json()).flights.length,
      1,
    );
    clock += 9999;
    assert.equal(
      (await (await get('/api/flights?icao24=ABC123')).json()).flights.length,
      1,
    );
    clock += 1;
    const body = await (await get('/api/flights?icao24=abc123')).json();
    assert.equal(body.cached, true);
    assert.deepEqual(body.flights, []);
    assert.equal(calls, 1);
  }, Promise.resolve());
});

test('targeted cached snapshots fail closed at the freshness boundary and never fall back after expiry', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return upstream([state], REFERENCE_TIME - 20);
    },
  });
  assert.equal((await get('/api/flights?icao24=abc123')).status, 200);
  clock += 9999;
  assert.equal(
    (await (await get('/api/flights?icao24=ABC123')).json()).cached,
    true,
  );
  clock += 1;
  await [0, 5000].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const elapsed = iterationValue;

    clock += elapsed;
    const response = await get('/api/flights?icao24=abc123');
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, 'STALE_UPSTREAM_DATA');
    assert.equal(body.flights, undefined);
    assert.equal(calls, elapsed === 0 ? 1 : 2);
  }, Promise.resolve());
});

test('same-key concurrent requests share one upstream request', async (t) => {
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return upstream();
    },
  });
  const a = get();
  await entered.promise;
  const b = get();
  // Keep the first request pending while the second is admitted by the HTTP server.
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  release.resolve();
  const results = await Promise.all([a, b]);
  assert.equal(calls, 1);
  await results.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    const body = await response.json();
    assert.equal(body.flights.length, 1);
    assert.equal(body.cached, false);
  }, Promise.resolve());
});

test('expired cache fails closed on upstream failure and a successful refresh recovers', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let broken = false;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => (broken
      ? new Response('unavailable', { status: 503 })
      : upstream(undefined, clock / 1000)),
  });
  await (await get()).json();
  clock += 15000;
  broken = true;
  const failed = await get();
  assert.equal(failed.status, 502);
  const body = await failed.json();
  assert.equal(body.code, 'UPSTREAM_ERROR');
  assert.equal(body.flights, undefined);
  assert.match(body.message, /503/);
  clock += 15000;
  broken = false;
  const fresh = await (await get()).json();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.cached, false);
  assert.equal(fresh.message, undefined);
});

test('429 Retry-After is respected globally across different bounding boxes', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response('', { status: 429, headers: { 'Retry-After': '120' } })
        : upstream(undefined, clock / 1000);
    },
  });
  const limited = await get();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '120');
  assert.deepEqual(await limited.json(), {
    code: 'UPSTREAM_RATE_LIMITED',
    message: 'OpenSky rate limit reached. Please retry after the cooldown.',
    retryAfter: 120,
  });
  clock += 30000;
  const anotherBox = await get(`/api/flights?${box(1)}`);
  assert.equal(anotherBox.status, 429);
  assert.equal((await anotherBox.json()).retryAfter, 90);
  assert.equal(calls, 1);
  clock += 90000;
  assert.equal((await get()).status, 200);
  assert.equal(calls, 2);
});

test('OpenSky retry header takes precedence, with standard and safe-default fallbacks', async (t) => {
  await [
    [{ 'X-Rate-Limit-Retry-After-Seconds': '120', 'Retry-After': '300' }, 120],
    [{ 'X-Rate-Limit-Retry-After-Seconds': '120' }, 120],
    [{ 'Retry-After': '120' }, 120],
    [{ 'X-Rate-Limit-Retry-After-Seconds': '', 'Retry-After': '120' }, 120],
    [{ 'X-Rate-Limit-Retry-After-Seconds': 'invalid', 'Retry-After': '120' }, 120],
    [
      { 'X-Rate-Limit-Retry-After-Seconds': '9'.repeat(400), 'Retry-After': '120' },
      120,
    ],
    [{}, 60],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [headers, expected] = iterationValue;

    let clock = REFERENCE_TIME * 1000;
    let calls = 0;
    const { get } = await start(t, {
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? new Response('', { status: 429, headers })
          : upstream(undefined, clock / 1000);
      },
    });
    const limited = await get();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), String(expected));
    assert.equal((await limited.json()).retryAfter, expected);
    clock += (expected - 1) * 1000;
    const blocked = await get(`/api/flights?${box(1)}`);
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).retryAfter, 1);
    assert.equal(calls, 1);
    clock += 1000;
    assert.equal((await get()).status, 200);
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('concurrent 429 responses advertise the longest remaining global cooldown', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstRelease = deferred();
  const secondRelease = deferred();
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    minRequestIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1;
      const first = calls === 1;
      (first ? firstEntered : secondEntered).resolve();
      await (first ? firstRelease : secondRelease).promise;
      return new Response('', {
        status: 429,
        headers: { 'X-Rate-Limit-Retry-After-Seconds': first ? '120' : '30' },
      });
    },
  });
  const first = get();
  await firstEntered.promise;
  const second = get(`/api/flights?${box(1)}`);
  await secondEntered.promise;
  firstRelease.resolve();
  assert.equal((await (await first).json()).retryAfter, 120);
  clock += 10000;
  secondRelease.resolve();
  const response = await second;
  assert.equal(response.headers.get('retry-after'), '110');
  assert.equal((await response.json()).retryAfter, 110);
  const blocked = await get(`/api/flights?${box(2)}`);
  assert.equal((await blocked.json()).retryAfter, 110);
  assert.equal(calls, 2);
});

test('a rate-limited refresh returns errors without flights throughout the global cooldown', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let calls = 0;
  const { get } = await start(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? upstream(undefined, clock / 1000)
        : new Response('', { status: 429, headers: { 'Retry-After': '120' } });
    },
  });
  await (await get()).json();
  clock += 15000;
  const response = await get();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '120');
  const body = await response.json();
  assert.equal(body.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(body.flights, undefined);
  clock += 30000;
  const blocked = await get();
  assert.equal(blocked.status, 429);
  const duringCooldown = await blocked.json();
  assert.equal(duringCooldown.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(duringCooldown.flights, undefined);
  assert.equal(duringCooldown.retryAfter, 90);
  assert.equal(calls, 2);
});

test('Retry-After helper supports dates, fractions and a safe fallback', () => {
  const clock = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:02:00 GMT', clock), 120);
  assert.equal(parseRetryAfter('1.5', clock), 2);
  assert.equal(parseRetryAfter('0', clock), 1);
  assert.equal(parseRetryAfter(null, clock), 60);
  assert.equal(parseRetryAfter('not-a-date', clock), 60);
  assert.equal(parseRetryAfter('9'.repeat(400), clock), 60);
});

test('minimum interval and concurrency cap protect upstream across distinct boxes', async (t) => {
  let calls = 0;
  const interval = await start(t, {
    now: () => REFERENCE_TIME * 1000,
    fetchImpl: async () => {
      calls += 1;
      return upstream();
    },
  });
  assert.equal((await interval.get()).status, 200);
  const limited = await interval.get(`/api/flights?${box(1)}`);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, 'SERVER_RATE_LIMITED');
  assert.equal(calls, 1);

  const release = deferred();
  const entered = deferred();
  let active = 0;
  const concurrent = await start(t, {
    minRequestIntervalMs: 0,
    maxConcurrent: 2,
    fetchImpl: async () => {
      active += 1;
      if (active === 2) entered.resolve();
      await release.promise;
      return upstream();
    },
  });
  const pending = [
    concurrent.get(`/api/flights?${box(1)}`),
    concurrent.get(`/api/flights?${box(2)}`),
  ];
  await entered.promise;
  const busy = await concurrent.get(`/api/flights?${box(3)}`);
  assert.equal(busy.status, 429);
  assert.equal(active, 2);
  release.resolve();
  await Promise.all(pending);
});

test('cache is LRU-bounded to 100 keys', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    minRequestIntervalMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return upstream();
    },
  });
  // Vary longitude, retaining valid latitude bounds for all 101 entries.
  const query = (n) => `/api/flights?lamin=0&lamax=1&lomin=${n}&lomax=${n + 1}`;
  await Array.from(
    { length: Math.max(0, Math.ceil((100 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, n) => {
    await previousIteration;
    assert.equal((await get(query(n))).status, 200);
  }, Promise.resolve());
  assert.equal((await (await get(query(0))).json()).cached, true);
  await get(query(100));
  assert.equal((await (await get(query(0))).json()).cached, true);
  assert.equal((await (await get(query(1))).json()).cached, false);
  assert.equal(calls, 102);
});

test('network failures, invalid payloads and timeouts return safe informative errors', async (t) => {
  await [
    [
      async () => {
        throw new Error('private-secret in upstream error');
      },
      502,
      'UPSTREAM_ERROR',
    ],
    [
      async () => Response.json({ unexpected: true }),
      502,
      'INVALID_UPSTREAM_RESPONSE',
    ],
    [async () => new Response('not json'), 502, 'UPSTREAM_ERROR'],
    [
      async (_url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
      504,
      'UPSTREAM_TIMEOUT',
    ],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [fetchImpl, status, code] = iterationValue;

    const { get } = await start(t, { fetchImpl, timeoutMs: 20 });
    const response = await get();
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.equal(body.retryAfter, 15);
    assert.doesNotMatch(JSON.stringify(body), /private-secret/);
  }, Promise.resolve());
});

test('null states is a valid empty snapshot, not an upstream failure', async (t) => {
  const { get } = await start(t, { fetchImpl: async () => upstream(null) });
  const response = await get();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).flights, []);
});

test('OAuth uses client credentials server-side, coalesces tokens and reuses them until expiry', async (t) => {
  let clock = REFERENCE_TIME * 1000;
  let tokens = 0;
  let snapshots = 0;
  const tokenEntered = deferred();
  const releaseToken = deferred();
  const { get } = await start(t, {
    now: () => clock,
    minRequestIntervalMs: 0,
    clientId: 'private-id',
    clientSecret: 'private-secret',
    fetchImpl: async (url, options) => {
      if (String(url).includes('/token')) {
        tokens += 1;
        assert.equal(options.method, 'POST');
        assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
          grant_type: 'client_credentials',
          client_id: 'private-id',
          client_secret: 'private-secret',
        });
        tokenEntered.resolve();
        await releaseToken.promise;
        return Response.json({ access_token: 'private-bearer', expires_in: 300 });
      }
      snapshots += 1;
      assert.equal(options.headers.Authorization, 'Bearer private-bearer');
      return upstream(undefined, clock / 1000);
    },
  });
  const first = get();
  await tokenEntered.promise;
  const second = get(`/api/flights?${box(1)}`);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  releaseToken.resolve();
  await (
    await Promise.all([first, second])
  ).reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /private-/);
  }, Promise.resolve());
  assert.equal(tokens, 1);
  assert.equal(snapshots, 2);
  clock += 15000;
  await get();
  assert.equal(tokens, 1);
  clock += 300000;
  await get();
  assert.equal(tokens, 2);
});

test('OAuth errors are sanitized and incomplete credentials use anonymous mode', async (t) => {
  const auth = await start(t, {
    clientId: 'private-id',
    clientSecret: 'private-secret',
    fetchImpl: async () => new Response('private-secret', { status: 401 }),
  });
  const failed = await auth.get();
  assert.equal(failed.status, 502);
  const body = await failed.json();
  assert.equal(body.code, 'UPSTREAM_AUTH_ERROR');
  assert.doesNotMatch(JSON.stringify(body), /private-/);
  const anonymous = await start(t, {
    clientId: 'id-only',
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, undefined);
      return upstream();
    },
  });
  assert.equal(
    (await (await anonymous.get('/api/config')).json()).authenticated,
    false,
  );
  assert.equal((await anonymous.get()).status, 200);
});

const historyRecord = {
  icao24: 'abc123',
  callsign: ' BA123 ',
  firstSeen: 1700000000,
  lastSeen: 1700001000,
  estDepartureAirport: ' EGLL ',
  estArrivalAirport: 'LFPG',
};
const historyOptions = { clientId: 'private-id', clientSecret: 'private-secret' };
const withToken = (fetchData) => async (url, options) => {
  if (String(url).endsWith('/token')) return Response.json({ access_token: 'private-token', expires_in: 3600 });
  assert.equal(options.headers.Authorization, 'Bearer private-token');
  return fetchData(new URL(url), options);
};

test('history requires both credentials and config indicates configuration, not permission', async (t) => {
  await [{}, { clientId: 'id-only' }, { clientSecret: 'secret-only' }].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const credentials = iterationValue;

      const { get } = await start(t, {
        ...credentials,
        fetchImpl() {
          assert.fail('History must not make anonymous requests');
        },
      });
      assert.equal((await (await get('/api/config')).json()).historyEnabled, false);
      const response = await get('/api/history?icao24=abc123');
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.code, 'HISTORY_NOT_CONFIGURED');
      assert.match(
        body.message,
        /^Recent flight history requires OpenSky API credentials/,
      );
      assert.match(body.message, /permissions/);
    },
    Promise.resolve(),
  );
});

test('history validates a single six-hex ICAO address before any upstream call', async (t) => {
  const { get } = await start(t, {
    ...historyOptions,
    fetchImpl() {
      assert.fail('Invalid history query called upstream');
    },
  });
  await [
    '',
    '?icao24=',
    '?icao24=abc12',
    '?icao24=abc1234',
    '?icao24=ghijkl',
    '?icao24=%20abc123',
    '?icao24=abc123&icao24=abc123',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await get(`/api/history${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, 'INVALID_ICAO24');
  }, Promise.resolve());
  const post = await get('/api/history?icao24=abc123', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
});

test('history uses exact 48-hour interval, OAuth, normalized rows and newest-first order', async (t) => {
  const clock = 1700100000123;
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    now: () => clock,
    fetchImpl: withToken(async (url) => {
      calls += 1;
      assert.equal(
        url.origin + url.pathname,
        'https://opensky-network.org/api/flights/aircraft',
      );
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        icao24: 'abc123',
        begin: '1699927200',
        end: '1700100000',
      });
      return Response.json([
        historyRecord,
        {
          ...historyRecord,
          icao24: 'ABC123',
          firstSeen: 1700002000,
          lastSeen: 1700003000,
          callsign: null,
          estDepartureAirport: null,
          estArrivalAirport: ' ',
        },
        null,
        [],
        'bad row',
        {},
        { ...historyRecord, icao24: 'def456' },
        { ...historyRecord, firstSeen: '1700000000' },
        { ...historyRecord, firstSeen: -1 },
        { ...historyRecord, lastSeen: 1699999999 },
      ]);
    }),
  });
  const response = await get('/api/history?icao24=ABC123');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.flights, [
    {
      icao24: 'abc123',
      callsign: '',
      departureAirport: null,
      arrivalAirport: null,
      departureTime: 1700002000,
      arrivalTime: 1700003000,
    },
    {
      icao24: 'abc123',
      callsign: 'BA123',
      departureAirport: 'EGLL',
      arrivalAirport: 'LFPG',
      departureTime: 1700000000,
      arrivalTime: 1700001000,
    },
  ]);
  assert.equal(body.end - body.begin, 48 * 60 * 60);
  assert.equal(body.source, 'OpenSky Network');
  assert.equal(body.cached, false);
  assert.match(body.message, /History.*delayed/);
  assert.match(body.message, /nightly batch/);
  assert.match(
    body.message,
    /only flights from the previous day or earlier are available/,
  );
  assert.match(body.message, /does not infer scheduled flights/);
  assert.match(body.message, /account permissions/);
  assert.doesNotMatch(JSON.stringify(body), /private-/);
  assert.equal(
    (await (await get('/api/history?icao24=abc123')).json()).cached,
    true,
  );
  assert.equal(calls, 1);
});

test('history cache coalesces per aircraft, expires after ten minutes and preserves query window on hits', async (t) => {
  let clock = 1700100000000;
  let calls = 0;
  const entered = deferred();
  const release = deferred();
  const { get } = await start(t, {
    ...historyOptions,
    now: () => clock,
    fetchImpl: withToken(async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return Response.json([historyRecord]);
    }),
  });
  const first = get('/api/history?icao24=abc123');
  await entered.promise;
  const second = get('/api/history?icao24=ABC123');
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  release.resolve();
  await (
    await Promise.all([first, second])
  ).reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    assert.equal(response.status, 200);
    assert.equal((await response.json()).cached, false);
  }, Promise.resolve());
  assert.equal(calls, 1);
  clock += 599999;
  const cached = await (await get('/api/history?icao24=abc123')).json();
  assert.equal(cached.cached, true);
  assert.equal(cached.end, 1700100000);
  assert.equal(calls, 1);
  clock += 1;
  const refreshed = await (await get('/api/history?icao24=abc123')).json();
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.end, 1700100600);
  assert.equal(calls, 2);
});

test('history LRU cache is bounded to 100 aircraft', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    minRequestIntervalMs: 0,
    fetchImpl: withToken(async () => {
      calls += 1;
      return Response.json([]);
    }),
  });
  const query = (n) => `/api/history?icao24=${n.toString(16).padStart(6, '0')}`;
  await Array.from(
    { length: Math.max(0, Math.ceil((100 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, n) => {
    await previousIteration;
    assert.equal((await get(query(n))).status, 200);
  }, Promise.resolve());
  assert.equal((await (await get(query(0))).json()).cached, true);
  await get(query(100));
  assert.equal((await (await get(query(0))).json()).cached, true);
  assert.equal((await (await get(query(1))).json()).cached, false);
  assert.equal(calls, 102);
});

test('history empty arrays and 404 become friendly cached no-data results', async (t) => {
  await [
    () => Response.json([]),
    () => new Response('No flights found', { status: 404 }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const noData = iterationValue;

    let calls = 0;
    const { get } = await start(t, {
      ...historyOptions,
      fetchImpl: withToken(async () => {
        calls += 1;
        return noData();
      }),
    });
    const response = await get('/api/history?icao24=abc123');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.flights, []);
    assert.equal(body.cached, false);
    assert.match(body.message, /No recent flights were reported/);
    assert.match(body.message, /delayed or incomplete/);
    assert.match(body.message, /nightly batch/);
    assert.match(body.message, /previous day or earlier/);
    assert.equal(
      (await (await get('/api/history?icao24=abc123')).json()).cached,
      true,
    );
    assert.equal(calls, 1);
  }, Promise.resolve());
});

test('history rejects invalid array envelopes and does not cache upstream failures', async (t) => {
  await [null, {}, { flights: [] }, 'unexpected', 42].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const value = iterationValue;

      let calls = 0;
      const { get } = await start(t, {
        ...historyOptions,
        minRequestIntervalMs: 0,
        fetchImpl: withToken(async () => {
          calls += 1;
          return Response.json(value);
        }),
      });
      await Array.from(
        { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
        (_, iterationIndex) => 0 + iterationIndex * 1,
      ).reduce(async (previousIterationLocal) => {
        await previousIterationLocal;

        const response = await get('/api/history?icao24=abc123');
        assert.equal(response.status, 502);
        assert.equal((await response.json()).code, 'INVALID_UPSTREAM_RESPONSE');
      }, Promise.resolve());
      assert.equal(calls, 2);
    },
    Promise.resolve(),
  );
});

test('history permission denial is not presented as no data or promised access', async (t) => {
  const { get } = await start(t, {
    ...historyOptions,
    fetchImpl: withToken(
      async () => new Response('private upstream details', { status: 403 }),
    ),
  });
  const response = await get('/api/history?icao24=abc123');
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.code, 'HISTORY_ACCESS_DENIED');
  assert.match(body.message, /credentials do not guarantee access/);
  assert.match(body.message, /account permissions/);
  assert.doesNotMatch(JSON.stringify(body), /private/);
  // Enabled means configured, not that an account's permissions have been verified.
  assert.equal((await (await get('/api/config')).json()).historyEnabled, true);
});

test('history uses shared upstream timeout and sanitized network errors', async (t) => {
  await [
    [
      async () => {
        throw new Error('private-token');
      },
      502,
      'UPSTREAM_ERROR',
    ],
    [
      async () => new Response('private response', { status: 503 }),
      502,
      'UPSTREAM_ERROR',
    ],
    [
      async (_url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
      504,
      'UPSTREAM_TIMEOUT',
    ],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [fetchData, status, code] = iterationValue;

    const { get } = await start(t, {
      ...historyOptions,
      timeoutMs: 20,
      fetchImpl: withToken(fetchData),
    });
    const response = await get('/api/history?icao24=abc123');
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.equal(body.retryAfter, 15);
    assert.doesNotMatch(JSON.stringify(body), /private/);
  }, Promise.resolve());
});

test('history and live flights share the global minimum upstream interval', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    now: () => 1700100000000,
    fetchImpl: withToken(async (url) => {
      calls += 1;
      return url.pathname.endsWith('/aircraft')
        ? Response.json([])
        : upstream(undefined, 1700100000);
    }),
  });
  assert.equal((await get()).status, 200);
  const history = await get('/api/history?icao24=abc123');
  assert.equal(history.status, 429);
  assert.equal((await history.json()).code, 'SERVER_RATE_LIMITED');
  assert.equal(calls, 1);
});

test('history and live flights share global concurrency capacity', async (t) => {
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    minRequestIntervalMs: 0,
    maxConcurrent: 1,
    fetchImpl: withToken(async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return Response.json([]);
    }),
  });
  const pending = get('/api/history?icao24=abc123');
  await entered.promise;
  const live = await get();
  assert.equal(live.status, 429);
  assert.equal((await live.json()).code, 'SERVER_RATE_LIMITED');
  assert.equal(calls, 1);
  release.resolve();
  assert.equal((await pending).status, 200);
});

test('429 cooldown is shared in both directions and cached history stays available', async (t) => {
  await ['/api/history?icao24=def456', '/api/flights'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const rateLimitedRoute = iterationValue;

      let clock = 1700100000000;
      let calls = 0;
      const { get } = await start(t, {
        ...historyOptions,
        minRequestIntervalMs: 0,
        now: () => clock,
        fetchImpl: withToken(async () => {
          calls += 1;
          return calls === 1
            ? Response.json([historyRecord])
            : new Response('', {
              status: 429,
              headers: {
                'X-Rate-Limit-Retry-After-Seconds': '120',
                'Retry-After': '30',
              },
            });
        }),
      });
      await get('/api/history?icao24=abc123');
      const limited = await get(rateLimitedRoute);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '120');
      clock += 30000;
      const otherRoute = rateLimitedRoute.startsWith('/api/history')
        ? '/api/flights'
        : '/api/history?icao24=def456';
      const blocked = await get(otherRoute);
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).retryAfter, 90);
      const cached = await (await get('/api/history?icao24=abc123')).json();
      assert.equal(cached.cached, true);
      assert.equal(calls, 2);
      clock += 90000;
      await get(otherRoute);
      assert.equal(calls, 3);
    },
    Promise.resolve(),
  );
});

test('static GET/HEAD, MIME, vendor assets and traversal/symlink protection', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'flight-tracker-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publicDir = path.join(root, 'public');
  const leafletDir = path.join(root, 'leaflet');
  await mkdir(path.join(publicDir, 'js'), { recursive: true });
  await mkdir(path.join(leafletDir, 'images'), { recursive: true });
  await writeFile(path.join(publicDir, 'index.html'), '<h1>Flights</h1>');
  await writeFile(path.join(publicDir, 'js/app.js'), 'export const app = true;');
  await writeFile(path.join(publicDir, '.env'), 'secret');
  await writeFile(path.join(root, 'secret.txt'), 'secret');
  await writeFile(path.join(leafletDir, 'leaflet.css'), '/* leaflet */');
  await writeFile(
    path.join(leafletDir, 'images/marker-icon.png'),
    Buffer.from([137, 80, 78, 71]),
  );
  await symlink(path.join(root, 'secret.txt'), path.join(publicDir, 'escape.txt'));
  await symlink(path.join(root, 'secret.txt'), path.join(leafletDir, 'escape.txt'));
  const { get, base } = await start(t, {
    publicDir,
    leafletDir,
    fetchImpl() {
      assert.fail('Static request called fetch');
    },
  });
  const index = await get('/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html/);
  assert.equal(await index.text(), '<h1>Flights</h1>');
  const head = await get('/js/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /^text\/javascript/);
  assert.equal(
    Number(head.headers.get('content-length')),
    Buffer.byteLength('export const app = true;'),
  );
  assert.equal(await head.text(), '');
  assert.equal(
    (await get('/vendor/leaflet/leaflet.css')).headers.get('content-type'),
    'text/css; charset=utf-8',
  );
  assert.equal(
    (await get('/vendor/leaflet/images/marker-icon.png')).headers.get(
      'content-type',
    ),
    'image/png',
  );
  assert.equal((await get('/missing.txt')).status, 404);
  await [
    '/../secret.txt',
    '/%2e%2e/secret.txt',
    '/vendor/leaflet/../secret.txt',
    '/vendor/leaflet/%2e%2e/secret.txt',
    '/%5c..%5csecret.txt',
    '/.env',
    '/escape.txt',
    '/vendor/leaflet/escape.txt',
    '/%00index.html',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const name = iterationValue;
    assert.equal((await raw(base, name)).status, 403, name);
  }, Promise.resolve());
  assert.equal((await raw(base, '/%zz')).status, 400);
  assert.equal((await raw(base, '/', 'PUT')).status, 405);
});

const metadataAircraft = () => ({
  response: {
    aircraft: {
      mode_s: 'ABC123',
      registration: 'G-TEST',
      type: 'Airbus A320',
      icao_type: 'A320',
      manufacturer: 'Airbus',
      registered_owner: 'Example Owner',
      registered_owner_country_name: 'United Kingdom',
      url_photo: 'https://example.org/photo',
      url_photo_thumbnail: 'https://example.org/thumbnail',
    },
  },
});
const metadataMessage = 'Reference aircraft and callsign-operator data, not live flight status or a confirmed destination.';

test('aircraft endpoint normalizes metadata identifiers and exposes reference data only', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    fetchImpl: async (url) => {
      calls.push(String(url));
      return Response.json(
        String(url).includes('/aircraft/')
          ? metadataAircraft()
          : {
            response: [
              { name: 'Not the operator', icao: 'ZZZ' },
              {
                name: 'British Airways',
                icao: 'BAW',
                iata: 'BA',
                country: 'United Kingdom',
                callsign: 'SPEEDBIRD',
              },
            ],
          },
      );
    },
  });
  const response = await get('/api/aircraft?icao24=ABC123&callsign=baw123');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  const body = await response.json();
  assert.deepEqual(body, {
    icao24: 'abc123',
    callsign: 'BAW123',
    aircraft: {
      registration: 'G-TEST',
      type: 'Airbus A320',
      icaoType: 'A320',
      manufacturer: 'Airbus',
      owner: 'Example Owner',
      country: 'United Kingdom',
    },
    airline: {
      name: 'British Airways',
      icao: 'BAW',
      iata: 'BA',
      country: 'United Kingdom',
      callsign: 'SPEEDBIRD',
    },
    source: 'ADSBDB',
    retrievedAt: REFERENCE_TIME,
    referenceData: true,
    message: metadataMessage,
  });
  assert.deepEqual(calls.sort(), [
    'https://api.adsbdb.com/v0/aircraft/abc123',
    'https://api.adsbdb.com/v0/airline/BAW',
  ]);
  assert.deepEqual(
    await (await get('/api/aircraft?icao24=abc123&callsign=BAW123')).json(),
    body,
  );
  assert.equal(calls.length, 2);
});

test('aircraft endpoint returns unknown reference results as 200 without inventing flight data', async (t) => {
  await [
    () => new Response(null, { status: 404 }),
    () => Response.json({ response: [{ name: 'Other operator', icao: 'ZZZ' }] }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const unknownAirline = iterationValue;

    const { get } = await start(t, {
      fetchImpl: async (url) => (String(url).includes('/aircraft/')
        ? new Response(null, { status: 404 })
        : unknownAirline()),
    });
    const response = await get('/api/aircraft?icao24=abc123&callsign=BAW123');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.aircraft, null);
    assert.equal(body.airline, null);
    assert.equal(body.referenceData, true);
    assert.equal(body.source, 'ADSBDB');
    assert.equal(body.message, metadataMessage);
    assert.match(body.aircraftMessage, /No reference aircraft data/);
    assert.match(body.airlineMessage, /No matching reference callsign operator/);
    [
      'flights',
      'states',
      'destination',
      'route',
      'departureAirport',
      'arrivalAirport',
    ].forEach((iterationValueLocal) => {
      const field = iterationValueLocal;
      assert.equal(Object.hasOwn(body, field), false, field);
    });
  }, Promise.resolve());
});

test('aircraft endpoint rejects invalid and duplicate query arguments before fetching', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    fetchImpl: async () => {
      calls += 1;
      throw new Error('Unexpected upstream request');
    },
  });
  await [
    '',
    '?icao24=',
    '?icao24=abc12',
    '?icao24=abc1234',
    '?icao24=ghijkl',
    '?icao24=abc123&icao24=abc123',
    '?icao24=abc123&icao24=def456',
    '?icao24=abc123&callsign=',
    '?icao24=abc123&callsign=BAW-123',
    '?icao24=abc123&callsign=BAW%20123',
    '?icao24=abc123&callsign=BAW123456',
    '?icao24=abc123&callsign=BAW123&callsign=BAW123',
    '?callsign=BAW123',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await get(`/api/aircraft${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, 'INVALID_INPUT', query);
  }, Promise.resolve());
  assert.equal(calls, 0);
});

test('aircraft failures and cooldown do not poison fresh live flight responses', async (t) => {
  await [
    [503, 'UPSTREAM_ERROR'],
    [429, 'UPSTREAM_RATE_LIMITED'],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [status, code] = iterationValue;

    let metadataCalls = 0;
    let liveCalls = 0;
    const { get } = await start(t, {
      minRequestIntervalMs: 0,
      fetchImpl: async (url) => {
        const target = new URL(url);
        if (target.hostname === 'api.adsbdb.com') {
          metadataCalls += 1;
          return new Response('private provider details', {
            status,
            headers: { 'Retry-After': '30' },
          });
        }
        assert.equal(
          target.origin + target.pathname,
          'https://opensky-network.org/api/states/all',
        );
        liveCalls += 1;
        return upstream();
      },
    });
    const failed = await get('/api/aircraft?icao24=abc123');
    assert.equal(failed.status, status === 429 ? 429 : 502);
    const error = await failed.json();
    assert.equal(error.code, code);
    assert.doesNotMatch(JSON.stringify(error), /private provider details/);
    assert.equal(error.flights, undefined);
    if (status === 429) {
      assert.equal(error.retryAfter, 30);
      assert.equal(failed.headers.get('retry-after'), '30');
      assert.equal((await get('/api/aircraft?icao24=def456')).status, 429);
      assert.equal(metadataCalls, 1);
    }
    const live = await get('/api/flights?icao24=abc123');
    assert.equal(live.status, 200);
    const body = await live.json();
    assert.equal(body.stale, false);
    assert.equal(body.cached, false);
    assert.equal(body.flights.length, 1);
    assert.equal(body.flights[0].icao24, 'abc123');
    assert.equal(body.source, 'OpenSky Network');
    assert.equal(body.aircraft, undefined);
    assert.equal(body.referenceData, undefined);
    assert.equal(liveCalls, 1);
  }, Promise.resolve());
});

test('aircraft requests never receive configured OAuth credentials and history stays a separate API', async (t) => {
  const calls = [];
  const { get } = await start(t, {
    ...historyOptions,
    minRequestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      const target = new URL(url);
      calls.push({
        url: target.href,
        headers: Object.fromEntries(new Headers(options.headers)),
        body: options.body,
      });
      if (target.hostname === 'api.adsbdb.com') {
        return Response.json(
          target.pathname.includes('/aircraft/')
            ? metadataAircraft()
            : { response: [] },
        );
      }
      if (target.pathname.endsWith('/token')) return Response.json({ access_token: 'private-token', expires_in: 3600 });
      assert.equal(options.headers.Authorization, 'Bearer private-token');
      if (target.pathname === '/api/flights/aircraft') return Response.json([historyRecord]);
      assert.equal(target.pathname, '/api/states/all');
      return upstream();
    },
  });
  const live = await get('/api/flights');
  assert.equal(live.status, 200);
  await live.json();
  assert.equal(
    calls.filter((call) => new URL(call.url).pathname.endsWith('/token')).length,
    1,
  );
  const metadata = await get('/api/aircraft?icao24=abc123&callsign=BAW123');
  assert.equal(metadata.status, 200);
  const metadataBody = await metadata.json();
  assert.equal(metadataBody.source, 'ADSBDB');
  assert.equal(metadataBody.flights, undefined);
  assert.equal(calls.length, 4);
  const history = await get('/api/history?icao24=ABC123');
  assert.equal(history.status, 200);
  const historyBody = await history.json();
  assert.equal(historyBody.source, 'OpenSky Network');
  assert.equal(historyBody.cached, false);
  assert.equal(historyBody.flights[0].arrivalAirport, 'LFPG');
  assert.equal(historyBody.aircraft, undefined);
  assert.equal(historyBody.referenceData, undefined);
  assert.match(historyBody.message, /nightly batch/);
  const adsbCalls = calls.filter(
    (call) => new URL(call.url).hostname === 'api.adsbdb.com',
  );
  assert.equal(adsbCalls.length, 2);
  adsbCalls.forEach((iterationValue) => {
    const call = iterationValue;

    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.body, undefined);
    assert.doesNotMatch(
      JSON.stringify(call),
      /private-id|private-secret|private-token|client_id|client_secret/,
    );
  });
  const tokenCall = calls.find((call) => new URL(call.url).pathname.endsWith('/token'));
  assert.equal(
    new URLSearchParams(tokenCall.body).get('client_id'),
    historyOptions.clientId,
  );
  assert.equal(
    new URLSearchParams(tokenCall.body).get('client_secret'),
    historyOptions.clientSecret,
  );
  assert.equal(
    calls.filter((call) => new URL(call.url).pathname === '/api/flights/aircraft')
      .length,
    1,
  );
  assert.equal(calls.length, 5);
  assert.equal(
    (await (await get('/api/history?icao24=abc123')).json()).cached,
    true,
  );
  assert.deepEqual(
    await (await get('/api/aircraft?icao24=ABC123&callsign=baw123')).json(),
    metadataBody,
  );
  assert.equal(calls.length, 5);
});

const airportQuery = '/api/airport-flights?airport=EGLL&direction=arrivals';
const airportClock = Date.parse('2024-03-01T00:00:00.001Z');
const airportBegin = Date.parse('2024-02-29T00:00:00Z') / 1000;
const airportRecord = {
  icao24: 'ABC123',
  callsign: ' BA123 ',
  estDepartureAirport: ' lfpg ',
  estArrivalAirport: ' egll ',
  firstSeen: airportBegin + 100,
  lastSeen: airportBegin + 200,
};

test('airport catalog API uses injected reference data, bbox, search and zoom without upstream', async (t) => {
  const { get } = await start(t, {
    fetchImpl() {
      assert.fail('Catalog must stay local');
    },
  });
  const body = await (await get('/api/airports?zoom=12')).json();
  assert.equal(body.source, 'OurAirports');
  assert.equal(body.total, 3);
  assert.equal(body.truncated, false);
  assert.ok(body.updatedAt);
  assert.deepEqual(
    body.airports.find((airport) => airport.icao === 'EGLL'),
    airportFixtures[0],
  );
  await ['lhr', 'HEATHROW', 'london', 'egll'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      const result = await (await get(`/api/airports?zoom=12&q=${query}`)).json();
      assert.deepEqual(
        result.airports.map((airport) => airport.icao),
        ['EGLL'],
      );
    },
    Promise.resolve(),
  );
  const bounded = await (
    await get('/api/airports?zoom=12&lamin=50&lamax=52&lomin=-1&lomax=0')
  ).json();
  assert.deepEqual(bounded.airports.map((airport) => airport.icao).sort(), [
    'EGLL',
    'EGTF',
  ]);
  const empty = await (await get('/api/airports?q=not-a-real-airport')).json();
  assert.deepEqual(empty.airports, []);
  await [
    'zoom=',
    'zoom=NaN',
    'zoom=Infinity',
    'zoom=1.9',
    'zoom=12.1',
    'zoom=5&zoom=5',
    'q=a&q=b',
    `q=${'a'.repeat(101)}`,
    'lamin=50',
    'lamin=51&lamax=50&lomin=0&lomax=1',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    assert.equal((await get(`/api/airports?${query}`)).status, 400, query);
  }, Promise.resolve());
  await [2, 5, 12, 5.5].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const zoom = iterationValue;
    assert.equal((await get(`/api/airports?zoom=${zoom}`)).status, 200);
  }, Promise.resolve());
  assert.equal((await get('/api/airports', { method: 'POST' })).status, 405);
});

test('airport catalog failures are safe 503 responses on both airport APIs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'airport-unavailable-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const brokenPath = path.join(root, 'private-broken.json');
  await writeFile(brokenPath, '{private-secret');
  const invalidPath = path.join(root, 'private-invalid.json');
  await writeFile(
    invalidPath,
    JSON.stringify({
      source: 'OurAirports',
      updatedAt: '2026-10-31',
      airports: [{ ...airportFixtures[0], type: 'small_airport' }],
    }),
  );
  await [path.join(root, 'private-missing.json'), brokenPath, invalidPath].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const airportDataPath = iterationValue;

      const { get } = await start(t, {
        ...historyOptions,
        airportDataPath,
        now: () => airportClock,
        fetchImpl() {
          assert.fail('Unavailable catalog must not call OpenSky');
        },
      });
      await ['/api/airports', airportQuery].reduce(
        async (previousIterationLocal, iterationValueLocal) => {
          await previousIterationLocal;
          const route = iterationValueLocal;

          const response = await get(route);
          assert.equal(response.status, 503);
          const body = await response.json();
          assert.deepEqual(body, {
            code: 'AIRPORTS_UNAVAILABLE',
            message: 'The airport catalog is temporarily unavailable.',
          });
          assert.doesNotMatch(JSON.stringify(body), /private-|ENOENT|SyntaxError/);
        },
        Promise.resolve(),
      );
    },
    Promise.resolve(),
  );
});

test('airport history requires complete OAuth configuration and never invents a live board', async (t) => {
  await [{}, { clientId: 'id-only' }, { clientSecret: 'secret-only' }].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const credentials = iterationValue;

      const { get } = await start(t, {
        ...credentials,
        now: () => airportClock,
        fetchImpl() {
          assert.fail('No anonymous board requests');
        },
      });
      assert.equal(
        (await (await get('/api/config')).json()).airportHistoryEnabled,
        false,
      );
      const response = await get(airportQuery);
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.code, 'AIRPORT_HISTORY_NOT_CONFIGURED');
      assert.match(
        body.message,
        /Airport arrival\/departure history requires OpenSky API credentials/,
      );
      assert.match(body.message, /historical.*not a live board/);
      assert.equal(body.flights, undefined);
    },
    Promise.resolve(),
  );
});

test('airport history validates single parameters, calendar dates and completed UTC window', async (t) => {
  const { get } = await start(t, {
    ...historyOptions,
    now: () => airportClock,
    minRequestIntervalMs: 0,
    fetchImpl: withToken(() => Response.json([])),
  });
  const invalid = [
    '',
    '?airport=EGLL',
    '?direction=arrivals',
    '?airport=LHR&direction=arrivals',
    '?airport=%20EGLL&direction=arrivals',
    '?airport=EG-L&direction=arrivals',
    '?airport=EGLL&airport=EGLL&direction=arrivals',
    '?airport=EGLL&direction=ARRIVALS',
    '?airport=EGLL&direction=arrivals&direction=arrivals',
  ];
  await invalid.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;
    assert.equal((await get(`/api/airport-flights${query}`)).status, 400, query);
  }, Promise.resolve());
  await [
    '',
    '2024-02-30',
    '2023-02-29',
    '2024-2-29',
    '2024-03-01',
    '2024-03-02',
    '2024-01-30',
    'nope',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const date = iterationValue;

    assert.equal((await get(`${airportQuery}&date=${date}`)).status, 400, date);
  }, Promise.resolve());
  assert.equal(
    (await get(`${airportQuery}&date=2024-02-29&date=2024-02-29`)).status,
    400,
  );
  await ['2024-02-29', '2024-01-31'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const date = iterationValue;

      const response = await get(`${airportQuery}&date=${date}`);
      assert.equal(response.status, 200, date);
      const body = await response.json();
      assert.equal(body.date, date);
      assert.equal(body.end - body.begin, 86400);
    },
    Promise.resolve(),
  );
  assert.equal(
    (await get('/api/airport-flights?airport=ZZZZ&direction=arrivals')).status,
    404,
  );
  assert.equal((await get(airportQuery, { method: 'POST' })).status, 405);
});

test('airport history default date follows UTC, including month and year boundaries', async (t) => {
  await [
    ['2024-03-01T01:00:00+09:00', '2024-02-28'],
    ['2025-01-01T00:00:00Z', '2024-12-31'],
    ['2024-03-01T23:59:59Z', '2024-02-29'],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [instant, expected] = iterationValue;

    const { get } = await start(t, {
      ...historyOptions,
      now: () => Date.parse(instant),
      fetchImpl: withToken(() => Response.json([])),
    });
    const body = await (await get(airportQuery)).json();
    assert.equal(body.date, expected);
    assert.equal(body.begin, Date.parse(`${expected}T00:00:00Z`) / 1000);
    assert.equal(body.end, body.begin + 86400);
  }, Promise.resolve());
});

test('airport history forwards canonical ICAO and UTC interval and normalizes only matching safe rows', async (t) => {
  await ['arrivals', 'departures'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const direction = iterationValue;

      let calls = 0;
      const record = direction === 'arrivals'
        ? airportRecord
        : {
          ...airportRecord,
          estDepartureAirport: 'egll',
          estArrivalAirport: null,
        };
      const { get } = await start(t, {
        ...historyOptions,
        now: () => airportClock,
        fetchImpl: withToken((url) => {
          calls += 1;
          assert.equal(
            url.origin + url.pathname,
            `https://opensky-network.org/api/flights/${direction === 'arrivals' ? 'arrival' : 'departure'}`,
          );
          assert.deepEqual(Object.fromEntries(url.searchParams), {
            airport: 'EGLL',
            begin: String(airportBegin),
            end: String(airportBegin + 86400),
          });
          return Response.json([
            record,
            null,
            [],
            {},
            { ...record, icao24: 'nothex' },
            { ...record, icao24: 'abc1234' },
            { ...record, firstSeen: '1709164900' },
            { ...record, firstSeen: -1 },
            { ...record, lastSeen: record.firstSeen - 1 },
            { ...record, lastSeen: Number.MAX_SAFE_INTEGER + 1 },
            {
              ...record,
              firstSeen: airportBegin + 86400,
              lastSeen: airportBegin + 86401,
            },
            { ...record, estArrivalAirport: 'ZZZZ', estDepartureAirport: 'ZZZZ' },
            { ...record, estArrivalAirport: null, estDepartureAirport: null },
          ]);
        }),
      });
      const body = await (
        await get(`/api/airport-flights?airport=egll&direction=${direction}`)
      ).json();
      assert.deepEqual(body.airport, airportFixtures[0]);
      assert.equal(body.direction, direction);
      assert.equal(body.date, '2024-02-29');
      assert.deepEqual(body.flights, [
        {
          icao24: 'abc123',
          callsign: 'BA123',
          departureAirport: direction === 'arrivals' ? 'LFPG' : 'EGLL',
          arrivalAirport: direction === 'arrivals' ? 'EGLL' : null,
          departureTime: record.firstSeen,
          arrivalTime: record.lastSeen,
        },
      ]);
      assert.equal(body.historical, true);
      assert.equal(body.source, 'OpenSky Network');
      assert.equal(body.cached, false);
      assert.match(
        body.message,
        /Historical completed-flight records.*nightly batch/,
      );
      assert.match(body.message, /not a live schedule/);
      assert.match(
        body.message,
        /first\/last observed, not confirmed gate or runway times/,
      );
      assert.doesNotMatch(JSON.stringify(body), /private-/);
      assert.equal(calls, 1);
    },
    Promise.resolve(),
  );
});

test('airport history coalesces canonical keys, caches ten minutes and never serves stale failures', async (t) => {
  let clock = airportClock;
  let calls = 0;
  let broken = false;
  const entered = deferred();
  const release = deferred();
  const { get } = await start(t, {
    ...historyOptions,
    now: () => clock,
    minRequestIntervalMs: 0,
    fetchImpl: withToken(async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return broken
        ? new Response('private-secret', { status: 500 })
        : Response.json([airportRecord]);
    }),
  });
  const first = get(airportQuery);
  await entered.promise;
  const second = get(airportQuery.replace('EGLL', 'egll'));
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  assert.equal(calls, 1);
  release.resolve();
  assert.equal((await (await first).json()).cached, false);
  assert.equal((await (await second).json()).flights.length, 1);
  clock += 599999;
  assert.equal((await (await get(airportQuery)).json()).cached, true);
  assert.equal(calls, 1);
  clock += 1;
  broken = true;
  const failed = await get(airportQuery);
  assert.equal(failed.status, 502);
  const error = await failed.json();
  assert.equal(error.flights, undefined);
  assert.doesNotMatch(JSON.stringify(error), /private-/);
  broken = false;
  assert.equal((await (await get(airportQuery)).json()).cached, false);
  assert.equal(calls, 3);
});

test('airport history serves fresh cache through cooldown but expired records never mask 429', async (t) => {
  let clock = airportClock;
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    now: () => clock,
    minRequestIntervalMs: 0,
    fetchImpl: withToken(() => {
      calls += 1;
      return calls === 1
        ? Response.json([airportRecord])
        : new Response('', { status: 429, headers: { 'Retry-After': '60' } });
    }),
  });
  assert.equal((await get(airportQuery)).status, 200);
  assert.equal((await get('/api/history?icao24=abc123')).status, 429);
  assert.equal((await (await get(airportQuery)).json()).cached, true);
  clock += 600000;
  const expired = await get(airportQuery);
  assert.equal(expired.status, 429);
  const body = await expired.json();
  assert.equal(body.flights, undefined);
  assert.equal(body.airport, undefined);
  assert.equal((await get(airportQuery)).status, 429);
  assert.equal(calls, 3);
});

test('airport history LRU is bounded to 100 airport/date/direction keys', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    now: () => airportClock,
    minRequestIntervalMs: 0,
    fetchImpl: withToken(() => {
      calls += 1;
      return Response.json([]);
    }),
  });
  const queries = [];
  Array.from(
    { length: Math.max(0, Math.ceil((30 - 1 + 1) / 1)) },
    (_, iterationIndex) => 1 + iterationIndex * 1,
  ).forEach((day) => {
    const date = new Date(airportClock - day * 86400000).toISOString().slice(0, 10);
    ['EGLL', 'LFPG'].forEach((iterationValue) => {
      const airport = iterationValue;
      ['arrivals', 'departures'].forEach((iterationValueLocal) => {
        const direction = iterationValueLocal;
        queries.push(
          `/api/airport-flights?airport=${airport}&direction=${direction}&date=${date}`,
        );
      });
    });
  });
  await queries.slice(0, 100).reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;
    assert.equal((await get(query)).status, 200);
  }, Promise.resolve());
  assert.equal((await (await get(queries[0])).json()).cached, true);
  assert.equal((await get(queries[100])).status, 200);
  assert.equal((await (await get(queries[0])).json()).cached, true);
  assert.equal((await (await get(queries[1])).json()).cached, false);
  assert.equal(calls, 102);
});

test('airport history caches 404 as empty but not permissions, malformed payloads or unsafe failures', async (t) => {
  await ['empty', '404', '403', 'invalid', 'network'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const scenario = iterationValue;

      let calls = 0;
      const { get } = await start(t, {
        ...historyOptions,
        now: () => airportClock,
        minRequestIntervalMs: 0,
        fetchImpl: withToken(() => {
          calls += 1;
          if (scenario === 'network') throw new Error('private-secret');
          if (scenario === 'invalid') return Response.json({ flights: [] });
          if (scenario === 'empty') return Response.json([]);
          return new Response('private-secret', { status: Number(scenario) });
        }),
      });
      const response = await get(airportQuery);
      const body = await response.json();
      const empty = scenario === 'empty' || scenario === '404';
      assert.equal(response.status, empty ? 200 : 502, scenario);
      if (empty) {
        assert.deepEqual(body.flights, []);
        assert.equal((await (await get(airportQuery)).json()).cached, true);
        assert.equal(calls, 1);
      } else {
        assert.equal(body.flights, undefined);
        if (scenario === '403') assert.equal(body.code, 'HISTORY_ACCESS_DENIED');
        assert.equal((await get(airportQuery)).status, 502);
        assert.equal(calls, 2);
      }
      assert.doesNotMatch(JSON.stringify(body), /private-|demo/i);
    },
    Promise.resolve(),
  );
});

test('airport boards share OpenSky cooldown in both directions while local catalog stays isolated', async (t) => {
  await [airportQuery, '/api/history?icao24=abc123', '/api/flights'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const limitedRoute = iterationValue;

      let clock = airportClock;
      let calls = 0;
      const { get } = await start(t, {
        ...historyOptions,
        now: () => clock,
        minRequestIntervalMs: 0,
        fetchImpl: withToken(() => {
          calls += 1;
          return new Response('private-secret', {
            status: 429,
            headers: { 'X-Rate-Limit-Retry-After-Seconds': '60' },
          });
        }),
      });
      assert.equal((await get(limitedRoute)).status, 429);
      await [airportQuery, '/api/history?icao24=def456', '/api/flights'].reduce(
        async (previousIterationLocal, iterationValueLocal) => {
          await previousIterationLocal;
          const route = iterationValueLocal;

          const response = await get(route);
          assert.equal(response.status, 429);
          assert.equal(response.headers.get('retry-after'), '60');
          assert.equal((await response.json()).flights, undefined);
        },
        Promise.resolve(),
      );
      assert.equal((await get('/api/airports')).status, 200);
      assert.equal(calls, 1);
      clock += 60000;
      assert.equal((await get(airportQuery)).status, 429);
      assert.equal(calls, 2);
    },
    Promise.resolve(),
  );
});

test('airport history shares upstream throttle and concurrency with existing history and live requests', async (t) => {
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    now: () => airportClock,
    minRequestIntervalMs: 0,
    maxConcurrent: 1,
    fetchImpl: withToken(async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return Response.json([]);
    }),
  });
  const pending = get(airportQuery);
  await entered.promise;
  await [
    '/api/history?icao24=abc123',
    '/api/flights',
    airportQuery.replace('arrivals', 'departures'),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const route = iterationValue;

    const response = await get(route);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, 'SERVER_RATE_LIMITED');
  }, Promise.resolve());
  release.resolve();
  assert.equal((await pending).status, 200);
  assert.equal(calls, 1);
  const throttled = await start(t, {
    ...historyOptions,
    now: () => airportClock,
    fetchImpl: withToken(() => Response.json([])),
  });
  assert.equal((await throttled.get(airportQuery)).status, 200);
  assert.equal((await throttled.get('/api/history?icao24=abc123')).status, 429);
});

const weatherReport = (overrides = {}) => ({
  icaoId: 'EGLL',
  obsTime: REFERENCE_TIME,
  rawOb: 'METAR EGLL 142213Z 00000KT CAVOK',
  metarType: 'METAR',
  wspd: 0,
  ...overrides,
});

test('weather validates exactly one uppercase four-letter airport and local membership before fetch', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: () => {
      calls += 1;
      assert.fail('must not fetch');
    },
  });
  await [
    '',
    '?airport=',
    '?airport=egll',
    '?airport=EG1L',
    '?airport=EGLLL',
    '?airport=EGLL%0A',
    '?airport=EGLL&airport=EGLL',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await get(`/api/weather${query}`);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_AIRPORT');
  }, Promise.resolve());
  const unknown = await get('/api/weather?airport=ZZZZ');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, 'AIRPORT_NOT_FOUND');
  assert.equal(
    (await get('/api/weather?airport=EGLL', { method: 'POST' })).status,
    405,
  );
  assert.equal(calls, 0);
});

test('weather works without OpenSky credentials and returns the observation schema with no OAuth headers', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: async (url, options) => {
      calls += 1;
      assert.equal(
        String(url),
        'https://aviationweather.gov/api/data/metar?ids=EGLL&format=json',
      );
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(
        options.headers['User-Agent'],
        'WaypointFlightTracker/1.0 (airport METAR viewer)',
      );
      return Response.json([weatherReport()]);
    },
  });
  const response = await get('/api/weather?airport=EGLL');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.airport, 'EGLL');
  assert.equal(body.source, 'NOAA Aviation Weather Center');
  assert.equal(body.available, true);
  assert.equal(body.observation.observedAt, REFERENCE_TIME);
  assert.equal(body.observation.windSpeedKt, 0);
  assert.equal(body.observation.temperatureC, null);
  assert.equal(body.maxAgeSeconds, 5400);
  assert.equal(body.refreshInterval, 300000);
  assert.equal((await (await get('/api/weather?airport=EGLL')).json()).cached, true);
  assert.equal(calls, 1);
});

test('weather uses safe catalog-unavailable handling and never fetches for a broken catalog', async (t) => {
  const { get } = await start(t, {
    airportDataPath: '/nonexistent/weather-test-airports.json',
    fetchImpl: () => assert.fail('must not fetch'),
  });
  const response = await get('/api/weather?airport=EGLL');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: 'AIRPORTS_UNAVAILABLE',
    message: 'The airport catalog is temporarily unavailable.',
  });
});

test('weather no-report and stale reports are distinct, safe API results', async (t) => {
  await [
    [() => new Response(null, { status: 204 }), 200, null],
    [
      () => Response.json([weatherReport({ obsTime: REFERENCE_TIME - 5400 })]),
      503,
      'WEATHER_STALE',
    ],
    [
      () => Response.json([weatherReport({ obsTime: REFERENCE_TIME + 301 })]),
      503,
      'WEATHER_FUTURE',
    ],
    [
      () => {
        throw new Error('secret-token');
      },
      502,
      'WEATHER_UNAVAILABLE',
    ],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [responseFactory, status, code] = iterationValue;

    const { get } = await start(t, { fetchImpl: responseFactory });
    const response = await get('/api/weather?airport=EGLL');
    assert.equal(response.status, status);
    const body = await response.json();
    if (status === 200) {
      assert.equal(body.available, false);
      assert.equal(body.observation, null);
    } else {
      assert.equal(body.code, code);
      assert.equal(body.observation, undefined);
      assert.ok(!JSON.stringify(body).includes('secret-token'));
    }
  }, Promise.resolve());
});

test('weather cooldown does not affect OpenSky live or authenticated history, or receive credentials', async (t) => {
  let weatherCalls = 0;
  const { get } = await start(t, {
    ...historyOptions,
    minRequestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      const target = String(url);
      if (target.includes('aviationweather.gov')) {
        weatherCalls += 1;
        assert.equal(options.headers.Authorization, undefined);
        assert.equal(options.body, undefined);
        return new Response(null, {
          status: 429,
          headers: { 'Retry-After': '120' },
        });
      }
      if (target.includes('/token')) return Response.json({ access_token: 'private', expires_in: 3600 });
      if (target.includes('/flights/')) return Response.json([]);
      return upstream();
    },
  });
  const failed = await get('/api/weather?airport=EGLL');
  assert.equal(failed.status, 429);
  assert.equal(failed.headers.get('retry-after'), '120');
  assert.equal((await failed.json()).code, 'WEATHER_RATE_LIMITED');
  assert.equal((await get('/api/weather?airport=LFPG')).status, 429);
  assert.equal(weatherCalls, 1);
  assert.equal((await get('/api/flights')).status, 200);
  assert.equal((await get('/api/history?icao24=abc123')).status, 200);
});

async function atcFixture(t, contents) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'atc-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataPath = path.join(dir, 'atc-feeds.json');
  if (contents !== undefined) await writeFile(dataPath, contents);
  return dataPath;
}

test('ATC default is a truthful directory response without credentials or upstream calls', async (t) => {
  let calls = 0;
  const { get } = await start(t, {
    fetchImpl: () => {
      calls += 1;
      assert.fail('ATC must not fetch');
    },
  });
  await ['EGLL', 'LFPG', 'EGTF'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const airport = iterationValue;

      const response = await get(`/api/atc?airport=${airport}`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body, {
        airport,
        feeds: [],
        directory: {
          name: 'LiveATC',
          url: `https://www.liveatc.net/search/?icao=${airport}`,
          coverageVerified: false,
        },
        source: 'Local permitted-feed configuration',
        message:
          'No in-app ATC feeds are configured for this airport. Check LiveATC for directory listings; coverage and availability are unverified.',
        liveVerified: false,
      });
    },
    Promise.resolve(),
  );
  assert.equal(calls, 0);
});

test('ATC validates one uppercase ICAO, catalog membership and GET-only before reading config', async (t) => {
  const atcDataPath = await atcFixture(t);
  const { get } = await start(t, {
    atcDataPath,
    fetchImpl: () => assert.fail('must not fetch'),
  });
  await [
    '',
    '?airport=',
    '?airport=egll',
    '?airport=EG1L',
    '?airport=EGLLL',
    '?airport=EGLL%0A',
    '?airport=%20EGLL',
    '?airport=EGLL&airport=EGLL',
    '?airport=EGLL&airport=LFPG',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await get(`/api/atc${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, 'INVALID_AIRPORT');
  }, Promise.resolve());
  const unknown = await get('/api/atc?airport=ZZZZ');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, 'AIRPORT_NOT_FOUND');
  await ['POST', 'HEAD'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const method = iterationValue;

    const response = await get('/api/atc?airport=EGLL', { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
  }, Promise.resolve());
});

test('ATC serves injected permitted streams unchanged and never probes them or uses OAuth', async (t) => {
  const configured = {
    airport: 'EGLL',
    id: 'tower',
    label: 'Tower',
    frequency: '119.1 MHz',
    streamUrl: 'https://audio.station.example/Live%2FOne?sig=AbC%2B',
    provider: 'Station owner',
    providerUrl: 'https://station.example/Permission?A=B',
    mimeType: 'audio/mpeg',
    permissionConfirmed: true,
  };
  const atcDataPath = await atcFixture(t, JSON.stringify({ feeds: [configured] }));
  const { get } = await start(t, {
    atcDataPath,
    clientId: 'private-id',
    clientSecret: 'private-secret',
    fetchImpl: () => assert.fail('no token, directory or stream fetch permitted'),
  });
  const response = await get('/api/atc?airport=EGLL');
  assert.equal(response.status, 200);
  const body = await response.json();
  const { airport, permissionConfirmed, ...expected } = configured;
  assert.deepEqual(body.feeds, [expected]);
  assert.equal(body.liveVerified, false);
  assert.equal(body.directory.coverageVerified, false);
  assert.match(body.message, /unverified/);
  assert.doesNotMatch(JSON.stringify(body), /private-id|private-secret/);
  const other = await get('/api/atc?airport=LFPG');
  assert.equal(other.status, 200);
  assert.deepEqual((await other.json()).feeds, []);
});

test('missing and invalid ATC configs return sanitized 503 without poisoning health or other data', async (t) => {
  await [
    undefined,
    '{private-secret malformed',
    JSON.stringify({ feeds: [{}] }),
    JSON.stringify({}),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const contents = iterationValue;

    const atcDataPath = await atcFixture(t, contents);
    const { get } = await start(t, {
      atcDataPath,
      fetchImpl: async (url) => (String(url).includes('aviationweather.gov')
        ? Response.json([weatherReport()])
        : upstream()),
    });
    await Array.from(
      { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
      (_, iterationIndex) => 0 + iterationIndex * 1,
    ).reduce(async (previousIterationLocal) => {
      await previousIterationLocal;

      const response = await get('/api/atc?airport=EGLL');
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        code: 'ATC_CONFIG_UNAVAILABLE',
        message: 'The local ATC feed configuration is temporarily unavailable.',
      });
    }, Promise.resolve());
    assert.deepEqual(await (await get('/api/health')).json(), { status: 'ok' });
    assert.equal((await get('/api/config')).status, 200);
    assert.equal((await get('/api/airports')).status, 200);
    assert.equal((await get('/api/weather?airport=EGLL')).status, 200);
    assert.equal((await get('/api/flights')).status, 200);
  }, Promise.resolve());
});

test('ATC uses sanitized airport catalog errors independently of ATC configuration', async (t) => {
  const airportDataPath = await atcFixture(t, 'invalid airport catalog');
  const { get } = await start(t, {
    airportDataPath,
    fetchImpl: () => assert.fail('must not fetch'),
  });
  const response = await get('/api/atc?airport=EGLL');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: 'AIRPORTS_UNAVAILABLE',
    message: 'The airport catalog is temporarily unavailable.',
  });
  assert.equal((await get('/api/health')).status, 200);
});

test('OpenSky cooldown does not block weather requests', async (t) => {
  const { get } = await start(t, {
    fetchImpl: async (url) => (String(url).includes('aviationweather.gov')
      ? Response.json([weatherReport()])
      : new Response(null, { status: 429, headers: { 'Retry-After': '120' } })),
  });
  assert.equal((await get('/api/flights')).status, 429);
  const response = await get('/api/weather?airport=EGLL');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).available, true);
});
