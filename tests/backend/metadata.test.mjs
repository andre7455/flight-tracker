import test from 'node:test';
import assert from 'node:assert/strict';
import { createAircraftLookup } from '../../backend/providers/metadata.mjs';

// Contract: successful lookups resolve to reference payloads; fatal failures reject
// with status/code/message/retryAfter (seconds). Airline-only failures stay partial.
const TIME = 1_700_000_000_000;
const INPUT = { icao24: 'abc123', callsign: 'BAW123' };
const MESSAGE = 'Reference aircraft and callsign-operator data, not live flight status or a confirmed destination.';
const aircraft = (modeS = 'ABC123', extra = {}) => ({
  response: {
    aircraft: {
      mode_s: modeS,
      registration: 'G-TEST',
      type: 'Airbus A320',
      icao_type: 'A320',
      manufacturer: 'Airbus',
      registered_owner: 'Example Owner',
      registered_owner_country_name: 'United Kingdom',
      registered_owner_country_iso_name: 'GB',
      registered_owner_operator_flag_code: 'BAW',
      url_photo: 'https://example.org/photo',
      url_photo_thumbnail: 'https://example.org/thumb',
      ...extra,
    },
  },
});
const operator = (icao = 'BAW') => ({
  name: 'British Airways',
  icao,
  iata: 'BA',
  country: 'United Kingdom',
  country_iso: 'GB',
  callsign: 'SPEEDBIRD',
});
const airline = () => ({ response: [operator('ZZZ'), operator()] });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const expectedError = (status, code) => (error) => {
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  return true;
};

// Normalization and exact output schema.
test('normalizes identifiers and returns only verified reference fields', async () => {
  const urls = [];
  const lookup = createAircraftLookup({
    now: () => TIME,
    fetchImpl: async (url, options) => {
      urls.push(url);
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json(url.includes('/aircraft/') ? aircraft() : airline());
    },
  });
  assert.deepEqual(await lookup({ icao24: ' ABC123 ', callsign: ' baw123 ' }), {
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
    retrievedAt: TIME / 1000,
    referenceData: true,
    message: MESSAGE,
  });
  assert.deepEqual(urls, [
    'https://api.adsbdb.com/v0/aircraft/abc123',
    'https://api.adsbdb.com/v0/airline/BAW',
  ]);
});

test('rejects invalid inputs before any fetch', async () => {
  let requests = 0;
  const lookup = createAircraftLookup({
    fetchImpl: async () => {
      requests += 1;
      throw new Error('must not fetch');
    },
  });
  await [
    undefined,
    null,
    [],
    {},
    { icao24: 123456 },
    { icao24: 'abc12' },
    { icao24: 'abc1234' },
    { icao24: 'abc12g' },
    ...['', 'A B', 'BAW-12', 'ABCDEFGHI', 123, {}, []].map((callsign) => ({
      icao24: 'abc123',
      callsign,
    })),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    await assert.rejects(lookup(input), expectedError(400, 'INVALID_INPUT'));
  }, Promise.resolve());
  assert.equal(requests, 0);
});

test('only unambiguous ICAO-prefix callsigns trigger airline requests', async () => {
  await [undefined, null, 'BA123', 'BAW', '123456', 'A', '12BAW'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const callsign = iterationValue;

      let requests = 0;
      const lookup = createAircraftLookup({
        fetchImpl: async (url) => {
          requests += 1;
          assert.ok(url.includes('/aircraft/'));
          return Response.json(aircraft());
        },
      });
      const payload = await lookup({ icao24: 'abc123', callsign });
      assert.equal(payload.airline, null);
      assert.match(payload.airlineMessage, /unambiguous/);
      assert.equal(requests, 1);
    },
    Promise.resolve(),
  );
});

test('rejects mismatched mode_s and malformed aircraft envelopes or fields', async () => {
  await [
    null,
    [],
    {},
    { response: [] },
    { response: { aircraft: null } },
    aircraft('ffffff'),
    aircraft(null),
    aircraft('ABC12Z'),
    aircraft('ABC123', { type: {} }),
    aircraft('ABC123', { registered_owner: 'x'.repeat(201) }),
    aircraft('ABC123', { registration: 'bad\nvalue' }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const lookup = createAircraftLookup({
      fetchImpl: async () => Response.json(body),
    });
    await assert.rejects(
      lookup({ icao24: 'abc123' }),
      expectedError(502, 'INVALID_UPSTREAM_RESPONSE'),
    );
  }, Promise.resolve());
});

test('404s are unknown reference data, with negative results cached', async () => {
  let requests = 0;
  const lookup = createAircraftLookup({
    fetchImpl: async () => {
      requests += 1;
      return new Response(null, { status: 404 });
    },
  });
  const payload = await lookup(INPUT);
  assert.equal(payload.aircraft, null);
  assert.equal(payload.airline, null);
  assert.match(payload.aircraftMessage, /No reference/);
  assert.match(payload.airlineMessage, /No matching/);
  assert.equal(payload.message, MESSAGE);
  assert.deepEqual(await lookup(INPUT), payload);
  assert.equal(requests, 2);
});

test('unknown operators never guess from nonmatching ICAO entries', async () => {
  await [[], [operator('ZZZ')], [operator('baw')]].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const response = iterationValue;

      const lookup = createAircraftLookup({
        fetchImpl: async (url) => Response.json(url.includes('/aircraft/') ? aircraft() : { response }),
      });
      const payload = await lookup(INPUT);
      assert.equal(payload.airline, null);
      assert.match(payload.airlineMessage, /No matching/);
    },
    Promise.resolve(),
  );
});

test('invalid airline envelopes and fields retain aircraft and are not cached', async () => {
  await [
    null,
    {},
    { response: {} },
    { response: [null] },
    { response: [operator(), { icao: 123 }] },
    { response: [{ ...operator(), name: 'x'.repeat(201) }] },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    let requests = 0;
    const lookup = createAircraftLookup({
      fetchImpl: async (url) => {
        requests += 1;
        return Response.json(url.includes('/aircraft/') ? aircraft() : body);
      },
    });
    const payload = await lookup(INPUT);
    assert.equal(payload.aircraft.registration, 'G-TEST');
    assert.equal(payload.airline, null);
    assert.match(payload.airlineMessage, /invalid data/);
    await lookup(INPUT);
    assert.equal(requests, 4);
  }, Promise.resolve());
});

test('airline service failures retain aircraft; fatal aircraft errors do not cache or leak upstream details', async () => {
  const lookup = createAircraftLookup({
    fetchImpl: async (url) => (url.includes('/aircraft/')
      ? Response.json(aircraft())
      : new Response('secret', { status: 500 })),
  });
  assert.match((await lookup(INPUT)).airlineMessage, /temporarily unavailable/);
  let requests = 0;
  const broken = createAircraftLookup({
    fetchImpl: async () => {
      requests += 1;
      throw Object.assign(new Error('secret credential'), {
        code: 'UPSTREAM_ERROR',
        status: 418,
      });
    },
  });
  await Array.from(
    { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration) => {
    await previousIteration;

    await assert.rejects(broken({ icao24: 'abc123' }), (error) => {
      expectedError(502, 'UPSTREAM_ERROR')(error);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }, Promise.resolve());
  assert.equal(requests, 2);
});

test('invalid JSON is a safe upstream error', async () => {
  const lookup = createAircraftLookup({
    fetchImpl: async () => new Response('not JSON'),
  });
  await assert.rejects(
    lookup({ icao24: 'abc123' }),
    expectedError(502, 'INVALID_UPSTREAM_RESPONSE'),
  );
});

test('timeouts abort requests, cover body parsing, and release capacity', async () => {
  let signal;
  let hang = true;
  const lookup = createAircraftLookup({
    timeoutMs: 10,
    fetchImpl: async (url, options) => {
      signal = options.signal;
      if (hang) return { status: 200, ok: true, json: () => new Promise(() => {}) };
      return Response.json(aircraft());
    },
  });
  await assert.rejects(
    lookup({ icao24: 'abc123' }),
    expectedError(504, 'UPSTREAM_TIMEOUT'),
  );
  assert.equal(signal.aborted, true);
  hang = false;
  assert.ok((await lookup({ icao24: 'abc123' })).aircraft);
});

test('airline timeout is partial even when fetch ignores abort', async () => {
  const lookup = createAircraftLookup({
    timeoutMs: 10,
    fetchImpl: async (url) => {
      if (url.includes('/aircraft/')) return Response.json(aircraft());
      return new Promise(() => {});
    },
  });
  const payload = await lookup(INPUT);
  assert.ok(payload.aircraft);
  assert.match(payload.airlineMessage, /timed out/);
});

test('429 cooldown is global across aircraft keys and honors Retry-After seconds', async () => {
  let time = TIME;
  let requests = 0;
  const lookup = createAircraftLookup({
    now: () => time,
    fetchImpl: async (url) => {
      requests += 1;
      if (requests === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
      return Response.json(aircraft(url.split('/').at(-1)));
    },
  });
  await assert.rejects(lookup({ icao24: 'abc123' }), (error) => {
    expectedError(429, 'UPSTREAM_RATE_LIMITED')(error);
    assert.equal(error.retryAfter, 30);
    return true;
  });
  time += 1001;
  await assert.rejects(
    lookup({ icao24: 'def456' }),
    (error) => error.status === 429 && error.retryAfter === 29,
  );
  assert.equal(requests, 1);
  time = TIME + 30_000;
  assert.ok((await lookup({ icao24: 'def456' })).aircraft);
  assert.equal(requests, 2);
});

test('airline cooldown spans prefixes, honors HTTP dates, and does not block aircraft', async () => {
  let time = TIME;
  let airlineRequests = 0;
  let aircraftRequests = 0;
  const lookup = createAircraftLookup({
    now: () => time,
    fetchImpl: async (url) => {
      if (url.includes('/aircraft/')) {
        aircraftRequests += 1;
        return Response.json(aircraft(url.split('/').at(-1)));
      }
      airlineRequests += 1;
      return new Response(null, {
        status: 429,
        headers: { 'Retry-After': new Date(TIME + 20_000).toUTCString() },
      });
    },
  });
  assert.match((await lookup(INPUT)).airlineMessage, /rate limited/);
  assert.match(
    (await lookup({ icao24: 'def456', callsign: 'UAL12' })).airlineMessage,
    /rate limited/,
  );
  assert.equal(airlineRequests, 1);
  assert.equal(aircraftRequests, 2);
  time += 20_000;
  await lookup(INPUT);
  assert.equal(airlineRequests, 2);
});

test('missing or invalid Retry-After uses a safe default cooldown', async () => {
  await [null, 'invalid', '9'.repeat(308)].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const header = iterationValue;

      const lookup = createAircraftLookup({
        now: () => TIME,
        fetchImpl: async () => new Response(null, {
          status: 429,
          headers: header === null ? {} : { 'Retry-After': header },
        }),
      });
      await assert.rejects(
        lookup({ icao24: 'abc123' }),
        (error) => error.status === 429 && error.retryAfter === 60,
      );
    },
    Promise.resolve(),
  );
});

test('combined cache expires at fifteen minutes, isolates callsigns and caller mutations', async () => {
  let time = TIME;
  let requests = 0;
  const lookup = createAircraftLookup({
    now: () => time,
    fetchImpl: async (url) => {
      requests += 1;
      return Response.json(url.includes('/aircraft/') ? aircraft() : airline());
    },
  });
  const first = await lookup(INPUT);
  first.aircraft.registration = 'MUTATED';
  time += 899_999;
  assert.equal((await lookup(INPUT)).aircraft.registration, 'G-TEST');
  assert.equal(requests, 2);
  time += 1;
  assert.equal((await lookup(INPUT)).retrievedAt, Math.floor(time / 1000));
  assert.equal(requests, 4);
  await lookup({ ...INPUT, callsign: 'BAW456' });
  assert.equal(requests, 6);
});

test('coalesces normalized simultaneous lookups, runs endpoints in parallel, isolates returned objects', async () => {
  const gate = deferred();
  const urls = [];
  const lookup = createAircraftLookup({
    fetchImpl: async (url) => {
      urls.push(url);
      await gate.promise;
      return Response.json(url.includes('/aircraft/') ? aircraft() : airline());
    },
  });
  const a = lookup(INPUT);
  const b = lookup({ icao24: 'ABC123', callsign: 'baw123' });
  assert.equal(urls.length, 2);
  gate.resolve();
  const [one, two] = await Promise.all([a, b]);
  assert.deepEqual(one, two);
  one.aircraft.owner = 'changed';
  assert.equal(two.aircraft.owner, 'Example Owner');
});

test('expired success never masks an upstream failure and failed coalesced work can retry', async () => {
  let time = TIME;
  let broken = false;
  let requests = 0;
  const gate = deferred();
  const lookup = createAircraftLookup({
    now: () => time,
    fetchImpl: async () => {
      requests += 1;
      if (broken) {
        await gate.promise;
        return new Response(null, { status: 500 });
      }
      return Response.json(aircraft());
    },
  });
  await lookup({ icao24: 'abc123' });
  time += 900_000;
  broken = true;
  const one = lookup({ icao24: 'abc123' });
  const two = lookup({ icao24: 'ABC123' });
  gate.resolve();
  await Promise.all(
    [one, two].map((promise) => assert.rejects(promise, expectedError(502, 'UPSTREAM_ERROR'))),
  );
  assert.equal(requests, 2);
  broken = false;
  assert.ok((await lookup({ icao24: 'abc123' })).aircraft);
  assert.equal(requests, 3);
});

test('combined cache is bounded to 200 entries with least-recently-used eviction', async () => {
  let requests = 0;
  const lookup = createAircraftLookup({
    now: () => TIME,
    fetchImpl: async (url) => {
      requests += 1;
      return Response.json(aircraft(url.split('/').at(-1)));
    },
  });
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;
    await lookup({ icao24: i.toString(16).padStart(6, '0') });
  }, Promise.resolve());
  await lookup({ icao24: '000000' });
  await lookup({ icao24: '0000c8' });
  await lookup({ icao24: '000000' });
  assert.equal(requests, 201);
  await lookup({ icao24: '000001' });
  assert.equal(requests, 202);
});

test('caps concurrent upstream requests at four and rejects overflow with 503', async () => {
  const gate = deferred();
  let requests = 0;
  const lookup = createAircraftLookup({
    fetchImpl: async (url) => {
      requests += 1;
      await gate.promise;
      return Response.json(aircraft(url.split('/').at(-1)));
    },
  });
  const pending = ['000001', '000002', '000003', '000004'].map((icao24) => lookup({ icao24 }));
  assert.equal(requests, 4);
  await assert.rejects(
    lookup({ icao24: '000005' }),
    expectedError(503, 'METADATA_BUSY'),
  );
  assert.equal(requests, 4);
  gate.resolve();
  await Promise.all(pending);
  await lookup({ icao24: '000005' });
  assert.equal(requests, 5);
});
