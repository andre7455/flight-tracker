import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWeatherLookup,
  WeatherError,
} from '../../backend/providers/weather.mjs';

const TIME = 1793460000;
const report = (overrides = {}) => ({
  icaoId: 'EGLL',
  obsTime: TIME,
  temp: 15,
  dewp: 9,
  wdir: 80,
  wspd: 6,
  visib: '6+',
  altim: 1031,
  metarType: 'METAR',
  rawOb: 'METAR EGLL 311800Z 08006KT 9999 FEW040 15/09 Q1031',
  clouds: [{ cover: 'FEW', base: 4000 }],
  fltCat: 'VFR',
  ...overrides,
});
const lookupFor = (records) => createWeatherLookup({
  now: () => TIME * 1000,
  fetchImpl: async () => Response.json(records),
});
const fails = (promise, status, code) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof WeatherError);
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  assert.equal(error.observation, undefined);
  return true;
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('METAR normalization preserves units, lower-bound visibility, provenance and observed time', async () => {
  const lookup = createWeatherLookup({
    now: () => TIME * 1000,
    fetchImpl: async (url, options) => {
      assert.equal(
        String(url),
        'https://aviationweather.gov/api/data/metar?ids=EGLL&format=json',
      );
      assert.equal(options.method, 'GET');
      assert.deepEqual(options.headers, {
        Accept: 'application/json',
        'User-Agent': 'WaypointFlightTracker/1.0 (airport METAR viewer)',
      });
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json([report()]);
    },
  });
  const result = await lookup('EGLL');
  assert.deepEqual(result, {
    airport: 'EGLL',
    source: 'NOAA Aviation Weather Center',
    sourceUrl: 'https://aviationweather.gov/',
    available: true,
    observation: {
      station: 'EGLL',
      observedAt: TIME,
      temperatureC: 15,
      dewpointC: 9,
      windDirectionDegrees: 80,
      windVariable: false,
      windSpeedKt: 6,
      windGustKt: null,
      visibilitySm: 6,
      visibilityAtLeast: true,
      pressureHpa: 1031,
      flightCategory: 'VFR',
      weather: null,
      clouds: [{ cover: 'FEW', baseFt: 4000 }],
      ceilingFt: null,
      rawMetar: report().rawOb,
      reportType: 'METAR',
    },
    retrievedAt: TIME,
    maxAgeSeconds: 5400,
    refreshInterval: 300000,
    cached: false,
    message:
      'Latest reported METAR observation; not instantaneous conditions or a forecast. For exploration only, not operational weather guidance.',
  });
});

test('missing and invalid optional fields stay unknown, while VRB and zero wind are preserved', async () => {
  const result = await lookupFor([
    report({
      temp: '15',
      dewp: -200,
      wdir: 'VRB',
      wspd: 0,
      wgst: -1,
      visib: 'unknown',
      altim: 29.92,
      fltCat: 'unknown',
      wxString: '',
      metarType: 'TAF',
      clouds: null,
    }),
  ])('EGLL');
  [
    'temperatureC',
    'dewpointC',
    'windDirectionDegrees',
    'windGustKt',
    'visibilitySm',
    'pressureHpa',
    'flightCategory',
    'weather',
    'reportType',
    'ceilingFt',
  ].forEach((iterationValue) => {
    const field = iterationValue;
    assert.equal(result.observation[field], null, field);
  });
  assert.equal(result.observation.windVariable, true);
  assert.equal(result.observation.windSpeedKt, 0);
  assert.equal(result.observation.visibilityAtLeast, false);
  assert.deepEqual(result.observation.clouds, []);
  const calm = (await lookupFor([report({ wdir: 0, temp: 0, dewp: 0 })])('EGLL'))
    .observation;
  assert.equal(calm.windDirectionDegrees, 0);
  assert.equal(calm.windVariable, false);
  assert.equal(calm.temperatureC, 0);
});

test('visibility numeric values and plus strings are not converted or conflated', async () => {
  await [
    [10, 10, false],
    ['10+', 10, true],
    ['6+', 6, true],
    ['0.25', 0.25, false],
    [null, null, false],
    [-1, null, false],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [visib, value, atLeast] = iterationValue;

    const { observation } = await lookupFor([report({ visib })])('EGLL');
    assert.equal(observation.visibilitySm, value);
    assert.equal(observation.visibilityAtLeast, atLeast);
  }, Promise.resolve());
});

test('ceiling uses only the lowest known BKN/OVC/VV base, not scattered or clear sky', async () => {
  const { observation } = await lookupFor([
    report({
      clouds: [
        { cover: 'FEW', base: 100 },
        { cover: 'SCT', base: 200 },
        { cover: 'BKN', base: 2000 },
        { cover: 'OVC', base: 3000 },
        { cover: 'VV', base: 500 },
        { cover: 'BKN', base: null },
        { cover: 'BAD', base: 1 },
        null,
      ],
    }),
  ])('EGLL');
  assert.equal(observation.ceilingFt, 500);
  assert.deepEqual(observation.clouds.at(-1), { cover: 'BKN', baseFt: null });
  await [[], [{ cover: 'CLR' }], [{ cover: 'OVC', base: '100' }]].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const clouds = iterationValue;

      assert.equal(
        (await lookupFor([report({ clouds })])('EGLL')).observation.ceilingFt,
        null,
      );
    },
    Promise.resolve(),
  );
});

test('only newest matching station is selected, regardless of array order or receipt time', async () => {
  const result = await lookupFor([
    report({ obsTime: TIME - 10 }),
    report({ icaoId: 'LFPG', obsTime: TIME + 100 }),
    report({ temp: 20, receiptTime: '2099-01-01' }),
  ])('EGLL');
  assert.equal(result.observation.temperatureC, 20);
  assert.equal(result.observation.observedAt, TIME);
  assert.equal(
    (await lookupFor([report({ icaoId: 'LFPG' })])('EGLL')).available,
    false,
  );
});

test('ICAO validation is exact and happens before fetch', async () => {
  const lookup = createWeatherLookup({
    fetchImpl: () => assert.fail('must not fetch'),
  });
  await ['', 'egll', 'EG1L', ' EGLL', 'EGLL\n', null, ['EGLL'], 'EGLLL'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const code = iterationValue;
      await fails(lookup(code), 400, 'INVALID_AIRPORT');
    },
    Promise.resolve(),
  );
});

test('malformed envelopes, rows, timestamps and raw reports fail safely', async () => {
  await [
    {},
    null,
    [null],
    [[]],
    [{}],
    [report({ obsTime: null })],
    [report({ obsTime: String(TIME) })],
    [report({ obsTime: 0 })],
    [report({ obsTime: TIME + 0.5 })],
    [report({ rawOb: '' })],
    [report({ rawOb: 'x'.repeat(2049) })],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const records = iterationValue;

    await fails(lookupFor(records)('EGLL'), 502, 'WEATHER_INVALID_RESPONSE');
  }, Promise.resolve());
});

test('freshness uses observation time with strict 90 minute and inclusive 5 minute boundaries', async () => {
  await [TIME - 5399, TIME + 300].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const obsTime = iterationValue;
      assert.equal((await lookupFor([report({ obsTime })])('EGLL')).available, true);
    },
    Promise.resolve(),
  );
  await fails(
    lookupFor([report({ obsTime: TIME - 5400, receiptTime: TIME })])('EGLL'),
    503,
    'WEATHER_STALE',
  );
  await fails(
    lookupFor([report({ obsTime: TIME + 301 })])('EGLL'),
    503,
    'WEATHER_FUTURE',
  );
  await fails(
    lookupFor([report(), report({ obsTime: TIME + 301 })])('EGLL'),
    503,
    'WEATHER_FUTURE',
  );
});

test('204, 404, empty arrays and station mismatch are no-report results cached only 60 seconds', async () => {
  await [
    () => new Response(null, { status: 204 }),
    () => new Response(null, { status: 404 }),
    () => Response.json([]),
    () => Response.json([report({ icaoId: 'LFPG' })]),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    let clock = TIME * 1000;
    let calls = 0;
    const lookup = createWeatherLookup({
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return response();
      },
    });
    const first = await lookup('EGLL');
    assert.equal(first.available, false);
    assert.equal(first.observation, null);
    assert.equal(
      first.message,
      'No current METAR report is available for this airport.',
    );
    clock += 59999;
    assert.equal((await lookup('EGLL')).cached, true);
    assert.equal(calls, 1);
    clock += 1;
    assert.equal((await lookup('EGLL')).cached, false);
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('success TTL is exactly 5 minutes and expired cache never masks a failed refresh', async () => {
  let clock = TIME * 1000;
  let calls = 0;
  const lookup = createWeatherLookup({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? Response.json([report()])
        : new Response('private upstream details', { status: 500 });
    },
  });
  const first = await lookup('EGLL');
  first.observation.temperatureC = 999;
  clock += 299999;
  const cached = await lookup('EGLL');
  assert.equal(cached.cached, true);
  assert.equal(cached.observation.temperatureC, 15);
  assert.equal(cached.retrievedAt, TIME);
  clock += 1;
  await fails(lookup('EGLL'), 502, 'WEATHER_UNAVAILABLE');
  assert.equal(calls, 2);
});

test('cache hits revalidate age and future skew before returning observations', async () => {
  let clock = TIME * 1000;
  const lookup = createWeatherLookup({
    now: () => clock,
    fetchImpl: async () => Response.json([report({ obsTime: TIME - 5399 })]),
  });
  await lookup('EGLL');
  clock += 1000;
  await fails(lookup('EGLL'), 503, 'WEATHER_STALE');
  const future = createWeatherLookup({
    now: () => clock,
    fetchImpl: async () => Response.json([report({ obsTime: TIME + 301 })]),
  });
  await future('EGLL');
  clock -= 1;
  await fails(future('EGLL'), 503, 'WEATHER_FUTURE');
});

test('same-station requests coalesce and global interval/concurrency reject without queuing', async () => {
  let clock = TIME * 1000;
  let calls = 0;
  const release = deferred();
  const lookup = createWeatherLookup({
    now: () => clock,
    fetchImpl: async (url) => {
      calls += 1;
      await release.promise;
      return Response.json([report({ icaoId: url.searchParams.get('ids') })]);
    },
  });
  const first = lookup('EGLL');
  const shared = lookup('EGLL');
  await fails(lookup('LFPG'), 429, 'WEATHER_RATE_LIMITED');
  clock += 1000;
  const second = lookup('LFPG');
  clock += 1000;
  await fails(lookup('KJFK'), 429, 'WEATHER_RATE_LIMITED');
  release.resolve();
  const results = await Promise.all([first, shared, second]);
  assert.equal(calls, 2);
  assert.deepEqual(results[0], results[1]);
});

test('429 cooldown is global, honors Retry-After and allows only fresh cache hits', async () => {
  let clock = TIME * 1000;
  let calls = 0;
  const lookup = createWeatherLookup({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? Response.json([report()])
        : new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
    },
  });
  await lookup('EGLL');
  clock += 1000;
  await assert.rejects(lookup('LFPG'), { status: 429, retryAfter: 600 });
  assert.equal((await lookup('EGLL')).cached, true);
  await fails(lookup('KJFK'), 429, 'WEATHER_RATE_LIMITED');
  clock += 299000;
  await fails(lookup('EGLL'), 429, 'WEATHER_RATE_LIMITED');
  assert.equal(calls, 2);
  clock += 301000;
  await fails(lookup('EGLL'), 429, 'WEATHER_RATE_LIMITED');
  assert.equal(calls, 3);
});

test('Retry-After supports dates, fractions and safe defaults', async () => {
  await [
    [new Date((TIME + 90) * 1000).toUTCString(), 90],
    ['2.5', 3],
    ['nonsense', 60],
    ['Infinity', 60],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [header, seconds] = iterationValue;

    const lookup = createWeatherLookup({
      now: () => TIME * 1000,
      fetchImpl: async () => new Response(null, {
        status: 429,
        headers: { 'Retry-After': header },
      }),
    });
    await assert.rejects(lookup('EGLL'), { status: 429, retryAfter: seconds });
  }, Promise.resolve());
});

test('network, JSON and timeout errors are sanitized, uncached and retryable', async () => {
  await [
    [
      () => {
        throw new Error('secret');
      },
      502,
      'WEATHER_UNAVAILABLE',
    ],
    [async () => new Response('{secret'), 502, 'WEATHER_INVALID_RESPONSE'],
    [
      (_url, { signal }) => new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(signal.reason);
          },
          { once: true },
        );
      }),
      504,
      'WEATHER_TIMEOUT',
    ],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [fetchImpl, status, code] = iterationValue;

    let clock = TIME * 1000;
    let calls = 0;
    const lookup = createWeatherLookup({
      now: () => clock,
      timeoutMs: 5,
      fetchImpl: (...args) => {
        calls += 1;
        return fetchImpl(...args);
      },
    });
    // Keep the event loop alive while AbortSignal's unref'ed deadline fires.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await fails(lookup('EGLL'), status, code);
      clock += 1000;
      await fails(lookup('EGLL'), status, code);
      assert.equal(calls, 2);
    } finally {
      clearTimeout(keepAlive);
    }
  }, Promise.resolve());
});

test('cache is bounded to 200 stations with least-recently-used eviction', async () => {
  let clock = TIME * 1000;
  let calls = 0;
  const lookup = createWeatherLookup({
    now: () => clock,
    fetchImpl: async (url) => {
      calls += 1;
      return Response.json([report({ icaoId: url.searchParams.get('ids') })]);
    },
  });
  const station = (n) => `KA${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n % 26))}`;
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, n) => {
    await previousIteration;

    await lookup(station(n));
    clock += 1000;
  }, Promise.resolve());
  assert.equal((await lookup(station(0))).cached, true);
  await lookup(station(200));
  clock += 1000;
  assert.equal((await lookup(station(0))).cached, true);
  assert.equal((await lookup(station(1))).cached, false);
  assert.equal(calls, 202);
});
