import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, readFile, writeFile, rm, mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFollowedFlights,
  FollowedError,
} from '../../backend/tracking/followed.mjs';

const TIME = 1_800_000_000_000;
const CALLSIGN = { kind: 'callsign', value: 'BAW123' };
const HEX = { kind: 'hex', value: 'ABC123' };
const REG = { kind: 'registration', value: 'G-ABCD' };
const quiet = { error() {} };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const errorIs = (status, code) => (error) => error instanceof FollowedError
  && error.status === status
  && (!code || error.code === code);
function setup(options = {}) {
  let clock = TIME;
  function envelope(overrides = {}, time = clock / 1000) {
    return {
      time,
      source: 'ADSB.lol',
      flights: [
        {
          icao24: 'abc123',
          callsign: 'BAW123',
          country: null,
          latitude: 51,
          longitude: -1,
          altitude: 1000,
          velocity: 100,
          heading: 90,
          verticalRate: 0,
          onGround: false,
          lastPosition: time,
          lastContact: time,
          squawk: '1234',
          ...overrides,
        },
      ],
    };
  }

  let response = () => envelope();
  const calls = [];

  const service = createFollowedFlights({
    airportCatalog: { isNearby: async () => true },
    now: () => clock,
    logger: quiet,
    lookupTarget: async (input) => {
      calls.push(structuredClone(input));
      return response(input);
    },
    ...options,
  });
  return {
    service,
    calls,
    envelope,
    advance: (ms) => {
      clock += ms;
    },
    respond: (fn) => {
      response = fn;
    },
  };
}
[
  [1000, 15], [1001, 15], [999, 10], [500, 10], [499, 5], [100, 5], [99, 1],
  [0, 1], [-10, 1], [null, 15],
].forEach(([altitude, interval]) => {
  test(`airborne altitude ${altitude}m near an airport schedules a ${interval}s poll`, async () => {
    const {
      service, calls, respond, envelope, advance,
    } = setup();
    const watch = await service.add(HEX);
    respond(() => envelope({ altitude }));
    await service.tick();
    const first = await service.get(watch.id);
    assert.equal(first.nextPollAt - first.lastPollAt, interval);
    advance(interval * 1000 - 1);
    await service.tick();
    assert.equal(calls.length, 1);
    advance(1);
    await service.tick();
    assert.equal(calls.length, 2);
    assert.equal((await service.get(watch.id)).pointCount, 2);
  });
});

test('altitude cadence near an airport follows descent and climb without inferring landing', async () => {
  const {
    service, respond, envelope, advance,
  } = setup();
  const watch = await service.add(HEX);
  await [[900, 10], [400, 5], [99, 1], [100, 5], [500, 10], [1000, 15], [null, 15]]
    .reduce(async (previous, [altitude, interval]) => {
      await previous;
      respond(() => envelope({ altitude }));
      await service.tick();
      const result = await service.get(watch.id);
      assert.equal(result.status, 'tracking');
      assert.equal(result.nextPollAt - result.lastPollAt, interval);
      advance(interval * 1000);
    }, Promise.resolve());
  respond(() => envelope({ altitude: 0, onGround: true }));
  await service.tick();
  const landed = await service.get(watch.id);
  assert.equal(landed.status, 'landed');
  assert.equal(landed.nextPollAt, null);
  assert.equal(landed.expiresAt - landed.landedAt, 3600);
});

test('low-altitude watches retain missing, error and ground backoffs', async () => {
  const {
    service, calls, respond, envelope, advance,
  } = setup();
  const watch = await service.add(HEX);
  respond(() => envelope({ altitude: 0, onGround: true }));
  await service.tick();
  assert.equal((await service.get(watch.id)).nextPollAt, TIME / 1000 + 60);
  advance(60_000);
  respond(() => envelope({ altitude: 50 }));
  await service.tick();
  advance(1000);
  respond(() => ({ time: (TIME + 61_000) / 1000, flights: [] }));
  await service.tick();
  const missing = await service.get(watch.id);
  assert.equal(missing.nextPollAt - missing.lastPollAt, 60);
  assert.equal(missing.lastKnown.flight.altitude, 50);
  advance(60_000);
  respond(() => { throw new FollowedError(429, 'RATE_LIMITED', 'Wait', 120); });
  await service.tick();
  const failed = await service.get(watch.id);
  assert.equal(failed.nextPollAt - failed.lastPollAt, 120);
  const count = calls.length;
  advance(119_999);
  await service.tick();
  assert.equal(calls.length, count);
});

test('one-second low-altitude watches share the global provider pacing fairly', async () => {
  const {
    service, calls, respond, envelope, advance,
  } = setup();
  await service.add(HEX);
  await service.add({ kind: 'hex', value: 'DEF456' });
  respond((target) => envelope({ altitude: 50, icao24: target.value.toLowerCase() }));
  await service.tick();
  await service.tick();
  assert.equal(calls.length, 1);
  advance(999);
  await service.tick();
  assert.equal(calls.length, 1);
  advance(1);
  await service.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].value, 'DEF456');
  advance(1000);
  await service.tick();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].value, 'ABC123');
});

test('airport proximity gates each watch independently and follows movement', async () => {
  const positions = [];
  const {
    service, respond, envelope, advance,
  } = setup({
    airportCatalog: {
      isNearby: async (latitude, longitude) => {
        positions.push([latitude, longitude]);
        return latitude === 51;
      },
    },
  });
  const near = await service.add(HEX);
  respond(() => envelope({ altitude: 50 }));
  await service.tick();
  assert.equal((await service.get(near.id)).nextPollAt - TIME / 1000, 1);
  const far = await service.add({ kind: 'hex', value: 'DEF456' });
  advance(1000);
  respond(() => envelope({ icao24: 'def456', latitude: 52, altitude: 50 }));
  await service.tick();
  let record = await service.get(far.id);
  assert.equal(record.nextPollAt - record.lastPollAt, 15);
  advance(1000);
  respond(() => envelope({ latitude: 52, altitude: 50 }));
  await service.tick();
  record = await service.get(near.id);
  assert.equal(record.nextPollAt - record.lastPollAt, 15);
  assert.deepEqual(positions, [[51, -1], [52, -1], [52, -1]]);
  await service.remove(far.id);
  advance(15_000);
  respond(() => envelope({ altitude: 50 }));
  await service.tick();
  record = await service.get(near.id);
  assert.equal(record.nextPollAt - record.lastPollAt, 1);
});

test('unavailable airport data keeps valid low-altitude tracking at fifteen seconds', async () => {
  const { service, respond, envelope } = setup({
    airportCatalog: { isNearby: async () => { throw new Error('Catalog unavailable'); } },
  });
  const watch = await service.add(HEX);
  respond(() => envelope({ altitude: 50 }));
  await service.tick();
  const record = await service.get(watch.id);
  assert.equal(record.nextPollAt - record.lastPollAt, 15);
  assert.equal(record.status, 'tracking');
  assert.equal(record.lastError, null);
  assert.equal(record.flight.altitude, 50);
});

async function store(t) {
  const directory = await mkdtemp(join(tmpdir(), 'followed-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, dataPath: join(directory, 'watches.json') };
}

test('phase uses three distinct provider times and least-squares slopes, not verticalRate', async () => {
  const cases = [
    [[1000, 1007.5, 1015], 'cruising'],
    [[1000, 992.5, 985], 'cruising'],
    [[1000, 1007.6, 1015.2], 'climbing'],
    [[1000, 992.4, 984.8], 'descending'],
    [[1000, 1001, 1000], 'cruising'],
    // Unequal intervals: endpoint slope is 0.5, but all-three regression exceeds it.
    [[1000, 970, 1020], 'climbing'],
  ];
  await Promise.all(cases.map(async ([altitudes, expected]) => {
    const a = setup();
    const watch = await a.service.add(HEX);
    await [0, 1, 2].reduce(async (previous, i) => {
      await previous;
      if (i) {
        a.advance(i === 2 && altitudes[1] === 970 ? 25_000 : 15_000);
      }
      a.respond(() => a.envelope({ altitude: altitudes[i], verticalRate: -999 }));
      await a.service.tick();
      const detail = await a.service.get(watch.id);
      assert.equal(detail.phase, i < 2 ? null : expected);
      assert.equal(Object.hasOwn(detail, 'phaseHistory'), false);
      assert.equal((await a.service.list()).watches[0].phase, detail.phase);
    }, Promise.resolve());
  }));
});

test('cached timestamps cannot advance phase history, including after a missing poll', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  a.advance(15_000);
  a.respond(() => a.envelope({ lastPosition: TIME / 1000, altitude: 2000 }));
  await a.service.tick();
  assert.equal((await a.service.get(watch.id)).phase, null);
  let disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(disk.watches[0].phaseHistory.length, 1);
  a.advance(1000);
  a.respond(() => a.envelope({ altitude: 3000 }));
  // Wait until the existing polling deadline without changing provider observation time.
  a.advance(14_000);
  a.respond(() => a.envelope({ lastPosition: TIME / 1000 + 16, altitude: 3000 }));
  await a.service.tick();
  a.advance(15_000);
  a.respond(() => ({ time: TIME / 1000 + 45, flights: [] }));
  await a.service.tick();
  assert.equal((await a.service.get(watch.id)).phase, 'lost');
  disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.deepEqual(disk.watches[0].phaseHistory, []);
  assert.equal(disk.watches[0].trail.length, 2);
});

test('phase cannot cross unknown altitude, >30 second gaps, dateline breaks or errors', async () => {
  await Promise.all(['altitude', 'gap', 'dateline', 'error', 'missing'].map(async (interruption) => {
    const a = setup();
    const watch = await a.service.add(HEX);
    await [0, 1, 2].reduce(async (previous, i) => {
      await previous;
      if (i) a.advance(15_000);
      await a.service.tick();
    }, Promise.resolve());
    assert.equal((await a.service.get(watch.id)).phase, 'cruising');
    a.advance(interruption === 'gap' ? 31_000 : 15_000);
    a.respond(() => {
      if (interruption === 'error') throw new Error('offline');
      if (interruption === 'missing') return { time: TIME / 1000 + 45, flights: [] };
      return a.envelope({
        altitude: interruption === 'altitude' ? null : 1000,
        longitude: interruption === 'dateline' ? 180 : -1,
      });
    });
    await a.service.tick();
    assert.equal(
      (await a.service.get(watch.id)).phase,
      ['error', 'missing'].includes(interruption) ? 'lost' : null,
    );
    a.respond(() => a.envelope());
    await [0, 1, 2].reduce(async (previous, i) => {
      await previous;
      a.advance(i === 0 ? 60_000 : 15_000);
      await a.service.tick();
      assert.equal((await a.service.get(watch.id)).phase, i === 2 ? 'cruising' : null);
    }, Promise.resolve());
  }));
});

test('three persisted ground samples stay unknown and cannot seed an airborne trend', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  a.respond(() => a.envelope({ onGround: true, altitude: 0 }));
  await a.service.tick();
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.deepEqual(disk.watches[0].phaseHistory, []);
  // Reproduce recordings made before ground observations were excluded from trends.
  disk.watches[0].phaseHistory = [-2, -1, 0].map((offset) => ({
    time: TIME / 1000 + offset, altitude: 0, breakBefore: false,
  }));
  disk.watches[0].nextPollAt = TIME / 1000 + 15;
  await writeFile(dataPath, JSON.stringify(disk));
  const b = setup({ dataPath });
  assert.equal((await b.service.get(watch.id)).phase, null);
  assert.equal((await b.service.list()).watches[0].phase, null);
  const stale = setup({ dataPath, now: () => TIME + 30_000 });
  assert.equal((await stale.service.get(watch.id)).phase, 'lost');
  await [0, 1, 2].reduce(async (previous, i) => {
    await previous;
    b.advance(15_000);
    b.respond(() => b.envelope({ altitude: 1000 + i * 15 }));
    await b.service.tick();
    assert.equal((await b.service.get(watch.id)).phase, i === 2 ? 'climbing' : null);
    const saved = JSON.parse(await readFile(dataPath, 'utf8'));
    assert.equal(saved.watches[0].phaseHistory.length, i + 1);
  }, Promise.resolve());
  b.advance(15_000);
  b.respond(() => b.envelope({ onGround: true, altitude: 0 }));
  await b.service.tick();
  assert.equal((await b.service.get(watch.id)).phase, 'landed');
  const landed = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.deepEqual(landed.watches[0].phaseHistory, []);
});

test('phase freshness, never-observed and confirmed landing take precedence', async () => {
  const a = setup();
  const watch = await a.service.add(HEX);
  assert.equal(watch.phase, null);
  a.respond(() => { throw new Error('offline'); });
  await a.service.tick();
  assert.equal((await a.service.get(watch.id)).phase, null);
  a.advance(60_000);
  a.respond(() => a.envelope());
  await a.service.tick();
  a.advance(30_000);
  assert.equal((await a.service.get(watch.id)).phase, 'lost');
  a.respond(() => a.envelope({ onGround: true }));
  await a.service.tick();
  a.advance(60_000);
  assert.equal((await a.service.get(watch.id)).phase, 'landed');
});

test('phase history survives restarts, stays bounded and migrates without trail inference', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await [0, 1, 2, 3, 4].reduce(async (previous, i) => {
    await previous;
    if (i) a.advance(15_000);
    a.respond(() => a.envelope({ altitude: 1000 + i * 15 }));
    await a.service.tick();
  }, Promise.resolve());
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(disk.watches[0].phaseHistory.length, 3);
  const b = setup({ dataPath, now: () => TIME + 60_000 });
  assert.equal((await b.service.get(watch.id)).phase, 'climbing');
  delete disk.watches[0].phaseHistory;
  await writeFile(dataPath, JSON.stringify(disk));
  const c = setup({ dataPath });
  c.advance(60_000);
  assert.equal((await c.service.get(watch.id)).phase, null);
  await [1, 2, 3].reduce(async (previous, i) => {
    await previous;
    c.advance(15_000);
    await c.service.tick();
    assert.equal((await c.service.get(watch.id)).phase, i === 3 ? 'cruising' : null);
  }, Promise.resolve());
});

test('malformed phase history fails closed without rewriting recordings', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  await a.service.add(HEX);
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  const point = { time: TIME / 1000, altitude: 1000, breakBefore: false };
  await [null, {}, [point, point], Array(4).fill(point),
    [{ ...point, time: -1 }], [{ ...point, altitude: '1000' }],
    [{ ...point, altitude: undefined }], [{ ...point, breakBefore: undefined }]]
    .reduce(async (previous, history) => {
      await previous;
      const disk = structuredClone(saved);
      disk.watches[0].phaseHistory = history;
      const content = JSON.stringify(disk);
      await writeFile(dataPath, content);
      const b = setup({ dataPath });
      await assert.rejects(b.service.ready, errorIs(503, 'FOLLOWED_STORAGE_UNAVAILABLE'));
      assert.equal(await readFile(dataPath, 'utf8'), content);
    }, Promise.resolve());
});

test('merge keeps the newest actual observation stream without combining samples', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const first = await a.service.add(REG);
  a.advance(1000);
  await a.service.add(HEX);
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  const raw = saved.watches[1];
  const recent = a.envelope({ altitude: 1059 }, TIME / 1000 + 59);
  Object.assign(raw, {
    status: 'tracking',
    airborneSeen: true,
    flight: recent.flights[0],
    time: recent.time,
    lastKnown: { flight: recent.flights[0], time: recent.time },
    nextPollAt: TIME / 1000 + 100,
    phaseHistory: [30, 45, 59].map((offset) => ({
      time: TIME / 1000 + offset, altitude: 1000 + offset, breakBefore: false,
    })),
  });
  await [58, 60].reduce(async (previous, offset) => {
    await previous;
    await writeFile(dataPath, JSON.stringify(saved));
    const b = setup({
      dataPath,
      now: () => TIME + 60_000,
      lookupTarget: async () => a.envelope({
        altitude: 1000 + offset,
        lastPosition: TIME / 1000 + offset,
      }, TIME / 1000 + 60),
    });
    await b.service.tick();
    const result = await b.service.get(first.id);
    assert.equal((await b.service.list()).watches.length, 1);
    assert.equal(result.flight.lastPosition, TIME / 1000 + Math.max(offset, 59));
    assert.equal(result.phase, offset === 58 ? 'climbing' : null);
    const disk = JSON.parse(await readFile(dataPath, 'utf8'));
    assert.equal(disk.watches[0].phaseHistory.length, offset === 58 ? 3 : 1);
  }, Promise.resolve());
});

test('FollowedError exposes the safe public contract', () => {
  const error = new FollowedError(429, 'PACED', 'Wait.', 60);
  assert.equal(error.name, 'FollowedError');
  assert.equal(error.status, 429);
  assert.equal(error.code, 'PACED');
  assert.equal(error.message, 'Wait.');
  assert.equal(error.retryAfter, 60);
});

test('add/list/get validate and normalize without upstream calls; returned contracts are isolated', async () => {
  const { service, calls } = setup();
  await service.ready;
  const detail = await service.add({
    kind: 'callsign',
    value: ' baw123 ',
    label: ' BA flight ',
  });
  assert.deepEqual(detail, {
    id: detail.id,
    label: 'BA flight',
    target: CALLSIGN,
    trackingTarget: CALLSIGN,
    status: 'waiting',
    phase: null,
    createdAt: TIME / 1000,
    updatedAt: TIME / 1000,
    lastPollAt: null,
    nextPollAt: TIME / 1000,
    landedAt: null,
    expiresAt: null,
    airborneSeen: false,
    flight: null,
    time: null,
    lastKnown: null,
    source: 'ADSB.lol',
    lastError: null,
    pointCount: 0,
    sampled: false,
    trail: [],
  });
  const { trail, ...summary } = detail;
  assert.deepEqual(await service.list(), {
    watches: [summary],
    serverTime: TIME / 1000,
    retentionSeconds: 3600,
  });
  detail.target.value = 'MUTATED';
  detail.trail.push({});
  assert.deepEqual((await service.get(detail.id)).target, CALLSIGN);
  assert.equal((await service.get(detail.id)).trail.length, 0);
  await [
    null,
    {},
    { kind: 'other', value: 'ABC' },
    { kind: 'hex', value: 'ABC' },
    { kind: 'callsign', value: 'A B' },
    { kind: 'registration', value: '<script>' },
    { ...CALLSIGN, label: '\nunsafe' },
    { ...CALLSIGN, label: 3 },
    { ...CALLSIGN, value: 'A'.repeat(25) },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    await assert.rejects(service.add(input), errorIs(400, 'INVALID_INPUT'));
  }, Promise.resolve());
  await assert.rejects(service.get('missing'), errorIs(404));
  await assert.rejects(service.remove('missing'), errorIs(404));
  assert.equal(calls.length, 0);
});

test('list optionally includes every trail as isolated details without polling or changing stored state', async (t) => {
  const { dataPath } = await store(t);
  const {
    service, calls, respond, envelope, advance,
  } = setup({ dataPath });
  const landed = await service.add(HEX);
  await service.tick();
  advance(15_000);
  respond(() => envelope({ onGround: true }));
  await service.tick();
  const tracking = await service.add({ kind: 'hex', value: 'DEF456' });
  advance(1000);
  respond(() => envelope({ icao24: 'def456' }));
  await service.tick();
  const waiting = await service.add({ kind: 'hex', value: 'FED321' });
  const saved = await readFile(dataPath, 'utf8');
  const count = calls.length;
  await [undefined, {}, { includeTrails: false }, { includeTrails: true }].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const options = iterationValue;

      const listed = await service.list(options);
      assert.equal(listed.serverTime, (TIME + 16_000) / 1000);
      assert.equal(listed.retentionSeconds, 3600);
      assert.deepEqual(
        listed.watches.map((item) => item.id),
        [landed.id, tracking.id, waiting.id],
      );
      assert.deepEqual(
        listed.watches.map((item) => item.status),
        ['landed', 'tracking', 'waiting'],
      );
      await listed.watches.reduce(
        async (previousIterationLocal, iterationValueLocal) => {
          await previousIterationLocal;
          const item = iterationValueLocal;

          const detail = await service.get(item.id);
          const { trail, ...summary } = detail;
          assert.deepEqual(item, options?.includeTrails ? detail : summary);
          assert.equal(Object.hasOwn(item, 'aliases'), false);
          item.target.value = 'MUTATED';
          item.trackingTarget.value = 'MUTATED';
          if (item.flight) item.flight.latitude = 0;
          if (item.lastKnown) item.lastKnown.flight.latitude = 0;
          if (item.trail?.length) item.trail[0].latitude = 0;
          item.trail?.push({});
          assert.deepEqual(await service.get(item.id), detail);
        },
        Promise.resolve(),
      );
    },
    Promise.resolve(),
  );
  advance(30_000);
  const stale = await service.list({ includeTrails: true });
  assert.deepEqual(
    stale.watches.map((item) => item.trail.length),
    [2, 1, 0],
  );
  assert.ok(
    stale.watches.every((item) => item.flight === null && item.time === null),
  );
  assert.ok(stale.watches[0].lastKnown);
  assert.equal(calls.length, count);
  assert.equal(await readFile(dataPath, 'utf8'), saved);
  advance(3_600_000);
  assert.deepEqual(
    (await service.list({ includeTrails: true })).watches.map((item) => item.id),
    [tracking.id, waiting.id],
  );
  assert.equal(calls.length, count);
});

test('waiting -> ground -> airborne -> landed; retention is wall-clock and no landing polling', async () => {
  const {
    service, calls, respond, envelope, advance,
  } = setup();
  const watch = await service.add(CALLSIGN);
  respond(() => ({ time: TIME / 1000, flights: [] }));
  await service.tick();
  assert.equal((await service.get(watch.id)).status, 'waiting');
  advance(60_000);
  respond(() => envelope({ onGround: true }));
  await service.tick();
  let result = await service.get(watch.id);
  assert.equal(result.status, 'waiting');
  assert.equal(result.airborneSeen, false);
  assert.equal(result.expiresAt, null);
  advance(60_000);
  respond(() => envelope());
  await service.tick();
  result = await service.get(watch.id);
  assert.equal(result.status, 'tracking');
  assert.equal(result.nextPollAt - result.lastPollAt, 15);
  advance(15_000);
  respond(() => envelope({ onGround: true }));
  await service.tick();
  result = await service.get(watch.id);
  assert.equal(result.status, 'landed');
  assert.equal(result.landedAt, TIME / 1000 + 135);
  assert.equal(result.expiresAt, result.landedAt + 3600);
  assert.equal(result.nextPollAt, null);
  const landedObservation = { flight: result.flight, time: result.time };
  assert.deepEqual(result.lastKnown, landedObservation);
  advance(3_599_000);
  await service.tick();
  const stopped = await service.get(watch.id);
  assert.equal(stopped.status, 'landed');
  assert.equal(stopped.flight, null);
  assert.equal(stopped.time, null);
  assert.deepEqual(stopped.lastKnown, landedObservation);
  assert.equal(calls.length, 4);
  advance(1000);
  await service.tick();
  assert.deepEqual((await service.list()).watches, []);
  await assert.rejects(service.get(watch.id), errorIs(404));
  assert.equal(calls.length, 4);
});

test('unknown altitude does not arm landing cleanup before observed airborne telemetry', async () => {
  const {
    service, respond, envelope, advance,
  } = setup();
  const watch = await service.add(CALLSIGN);
  respond(() => envelope({ altitude: null, onGround: false }));
  await service.tick();
  assert.equal((await service.get(watch.id)).airborneSeen, false);
  advance(60_000);
  respond(() => envelope({ altitude: null, onGround: true }));
  await service.tick();
  const result = await service.get(watch.id);
  assert.equal(result.status, 'waiting');
  assert.equal(result.expiresAt, null);
});

test('freshness rechecked on every serve; stale live data never removes historical trail', async () => {
  await ['snapshot', 'lastPosition', 'lastContact'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const field = iterationValue;

      const {
        service, envelope, respond, advance,
      } = setup();
      respond(() => envelope(
        field === 'snapshot' ? {} : { [field]: TIME / 1000 - 10 },
        field === 'snapshot' ? TIME / 1000 - 10 : TIME / 1000,
      ));
      const watch = await service.add(HEX);
      await service.tick();
      const observed = await service.get(watch.id);
      assert.ok(observed.flight);
      const history = { flight: observed.flight, time: observed.time };
      assert.deepEqual(observed.lastKnown, history);
      observed.lastKnown.flight.latitude = 0;
      advance(19_999);
      assert.ok((await service.get(watch.id)).flight);
      advance(1);
      const result = await service.get(watch.id);
      assert.equal(result.flight, null, field);
      assert.equal(result.time, null);
      assert.equal(result.pointCount, 1);
      assert.equal((await service.list()).watches[0].flight, null);
      assert.deepEqual(result.lastKnown, history);
      assert.deepEqual((await service.list()).watches[0].lastKnown, history);
    },
    Promise.resolve(),
  );
});

test('5 second future tolerance is inclusive; stale/future/mismatched results fail safely', async () => {
  await ['snapshot', 'lastPosition', 'lastContact'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const field = iterationValue;

      await [5, 5.001, -30].reduce(
        async (previousIterationLocal, iterationValueLocal) => {
          await previousIterationLocal;
          const offset = iterationValueLocal;

          const { service, envelope, respond } = setup();
          const time = TIME / 1000 + offset;
          respond(() => envelope(
            field === 'snapshot' ? {} : { [field]: time },
            field === 'snapshot' ? time : TIME / 1000,
          ));
          const watch = await service.add(HEX);
          await service.tick();
          const result = await service.get(watch.id);
          assert.equal(Boolean(result.flight), offset === 5, `${field}: ${offset}`);
          assert.equal(result.lastError === null, offset === 5);
          assert.deepEqual(
            result.lastKnown,
            offset === 5 ? { flight: result.flight, time: result.time } : null,
          );
        },
        Promise.resolve(),
      );
    },
    Promise.resolve(),
  );
  await [HEX, CALLSIGN].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    const { service, envelope, respond } = setup();
    const watch = await service.add(input);
    respond(() => envelope({ icao24: 'ffffff', callsign: 'OTHER' }));
    await service.tick();
    assert.equal((await service.get(watch.id)).trackingTarget.kind, input.kind);
    assert.equal((await service.get(watch.id)).pointCount, 0);
    assert.equal((await service.get(watch.id)).lastKnown, null);
  }, Promise.resolve());
});

test('pins original identity to hex across failures, no-data and callsign changes', async () => {
  const {
    service, calls, envelope, respond, advance,
  } = setup();
  const watch = await service.add(CALLSIGN);
  await service.tick();
  assert.deepEqual((await service.get(watch.id)).trackingTarget, HEX);
  advance(15_000);
  respond(() => {
    throw new Error('private upstream details');
  });
  await service.tick();
  let result = await service.get(watch.id);
  assert.equal(result.flight, null);
  assert.equal(result.time, null);
  assert.equal(result.pointCount, 1);
  assert.equal(result.status, 'tracking');
  assert.equal(result.landedAt, null);
  assert.equal(result.lastError, 'The provider is temporarily unavailable.');
  advance(60_000);
  respond(() => ({ time: TIME / 1000 + 75, flights: [] }));
  await service.tick();
  assert.equal((await service.get(watch.id)).lastError, null);
  advance(60_000);
  respond(() => envelope({ callsign: 'OTHER1' }));
  await service.tick();
  result = await service.get(watch.id);
  assert.deepEqual(result.target, CALLSIGN);
  assert.equal(result.flight.callsign, 'OTHER1');
  assert.equal(result.trail[1].breakBefore, true);
  assert.deepEqual(calls, [CALLSIGN, HEX, HEX, HEX]);
});

test('missing, errors and invalid updates retain history with no live flight; recovery replaces it', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(CALLSIGN);
  assert.equal(watch.lastKnown, null);
  await a.service.tick();
  const observed = await a.service.get(watch.id);
  const history = { flight: observed.flight, time: observed.time };
  const responses = [
    () => ({ time: TIME / 1000 + 15, flights: [] }),
    () => {
      throw new Error('offline');
    },
    () => a.envelope({}, TIME / 1000),
    () => a.envelope({ lastPosition: TIME / 1000 }),
    () => a.envelope({ lastContact: TIME / 1000 }),
    () => a.envelope({ latitude: 91 }),
    () => a.envelope({ icao24: 'ffffff' }),
    () => a.envelope({}, TIME / 1000 + 1000),
  ];
  await responses.entries().reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [i, response] = iterationValue;

    a.advance(i === 0 ? 15_000 : 60_000);
    a.respond(response);
    await a.service.tick();
    const result = await a.service.get(watch.id);
    assert.equal(result.flight, null);
    assert.equal(result.time, null);
    assert.deepEqual(result.lastKnown, history);
    assert.equal(result.pointCount, 1);
    assert.deepEqual(
      JSON.parse(await readFile(dataPath, 'utf8')).watches[0].lastKnown,
      history,
    );
  }, Promise.resolve());
  const b = setup({ dataPath, now: () => TIME + 500_000 });
  const restored = await b.service.get(watch.id);
  assert.equal(restored.flight, null);
  assert.equal(restored.time, null);
  assert.deepEqual(restored.lastKnown, history);
  assert.equal(b.calls.length, 0);
  a.advance(60_000);
  a.respond(() => a.envelope({ latitude: 52, callsign: 'OTHER1' }));
  await a.service.tick();
  const recovered = await a.service.get(watch.id);
  assert.deepEqual(recovered.lastKnown, {
    flight: recovered.flight,
    time: recovered.time,
  });
  assert.equal(recovered.lastKnown.flight.latitude, 52);
  assert.ok(recovered.lastKnown.time > history.time);
});

test('unobserved watches never invent history from missing or failed provider results', async () => {
  await [
    () => ({ time: TIME / 1000, flights: [] }),
    () => {
      throw new Error('offline');
    },
    () => ({ time: TIME / 1000 + 6, flights: [] }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    const a = setup();
    const watch = await a.service.add(HEX);
    a.respond(response);
    await a.service.tick();
    const result = await a.service.get(watch.id);
    assert.equal(result.lastKnown, null);
    assert.equal(result.flight, null);
    assert.equal(result.time, null);
    assert.deepEqual(result.trail, []);
  }, Promise.resolve());
});

test('failure cooldown uses minimum 60 seconds or larger safe retryAfter', async () => {
  await [undefined, 1, 120, NaN, Infinity, '999', -10].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const retryAfter = iterationValue;

      const {
        service, calls, respond, advance,
      } = setup();
      const watch = await service.add(HEX);
      respond(() => {
        throw Object.assign(new Error('failure'), { retryAfter });
      });
      await service.tick();
      const delay = retryAfter === 120 ? 120 : 60;
      assert.equal((await service.get(watch.id)).nextPollAt, TIME / 1000 + delay);
      advance(delay * 1000 - 1);
      await service.tick();
      assert.equal(calls.length, 1);
      advance(1);
      await service.tick();
      assert.equal(calls.length, 2);
    },
    Promise.resolve(),
  );
});

test('even falsy thrown provider errors clear live state and schedule a safe retry', async () => {
  await [null, undefined, false, 0, ''].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const failure = iterationValue;

      const { service, respond, advance } = setup();
      const watch = await service.add(HEX);
      await service.tick();
      advance(15_000);
      respond(() => {
        throw failure;
      });
      await service.tick();
      const result = await service.get(watch.id);
      assert.equal(result.flight, null);
      assert.equal(result.time, null);
      assert.equal(result.pointCount, 1);
      assert.equal(result.nextPollAt - result.lastPollAt, 60);
    },
    Promise.resolve(),
  );
});

test('deduplicates original and known hex without additional calls, with a 10-watch limit', async () => {
  const { service, calls } = setup();
  const first = await service.add(CALLSIGN);
  assert.equal((await service.add({ ...CALLSIGN, value: ' baw123 ' })).id, first.id);
  await service.tick();
  assert.equal((await service.add({ kind: 'hex', value: 'abc123' })).id, first.id);
  assert.equal(calls.length, 1);
  await Array.from(
    { length: Math.max(0, Math.ceil((9 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;
    await service.add({ kind: 'callsign', value: `NEW${i}` });
  }, Promise.resolve());
  await assert.rejects(service.add(REG), errorIs(409, 'FOLLOWED_LIMIT'));
  assert.equal((await service.add(HEX)).id, first.id);
});

test('resolution merges registration/callsign watches, retaining earliest id and both trails', async () => {
  const {
    service, calls, envelope, respond, advance,
  } = setup();
  const first = await service.add(CALLSIGN);
  advance(1000);
  const second = await service.add(REG);
  await service.tick();
  advance(1000);
  respond(() => envelope({ latitude: 52, altitude: 2000 }));
  await service.tick();
  const listed = await service.list();
  assert.equal(listed.watches.length, 1);
  const result = await service.get(first.id);
  assert.deepEqual(result.target, CALLSIGN);
  assert.deepEqual(
    result.trail.map((point) => point.latitude),
    [51, 52],
  );
  assert.deepEqual(
    result.trail.map((point) => point.altitude),
    [1000, 2000],
  );
  assert.equal((await service.add(REG)).id, first.id);
  await assert.rejects(service.get(second.id), errorIs(404));
  advance(15_000);
  await service.tick();
  assert.deepEqual(calls, [CALLSIGN, REG, HEX]);
});

test('merging a waiting ground watch with known airborne watch observes landing', async () => {
  const {
    service, envelope, respond, advance,
  } = setup();
  const first = await service.add(CALLSIGN);
  await service.add(REG);
  await service.tick();
  advance(1000);
  respond(() => envelope({ onGround: true }));
  await service.tick();
  const result = await service.get(first.id);
  assert.equal(result.status, 'landed');
  assert.equal(result.nextPollAt, null);
  assert.equal(result.pointCount, 2);
});

test('canonical merges retain newest matching-hex history, including stopped landed watches', async (t) => {
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const landed = iterationValue;

    const { dataPath } = await store(t);
    const a = setup({ dataPath });
    const first = await a.service.add(CALLSIGN);
    await a.service.tick();
    if (landed) {
      a.advance(15_000);
      a.respond(() => a.envelope({ onGround: true }));
      await a.service.tick();
    }
    const prior = (await a.service.get(first.id)).lastKnown;
    a.advance(1000);
    const second = await a.service.add(REG);
    // A valid but older fresh response must not replace newer canonical history.
    a.respond(() => a.envelope({ latitude: 52 }, prior.time - 1));
    await a.service.tick();
    let result = await a.service.get(first.id);
    assert.deepEqual(result.lastKnown, prior);
    assert.deepEqual(result.trackingTarget, HEX);
    await assert.rejects(a.service.get(second.id), errorIs(404));
    assert.equal((await a.service.list()).watches.length, 1);
    a.advance(1000);
    await a.service.add({ kind: 'registration', value: 'G-NEW1' });
    a.respond(() => a.envelope({ latitude: 53, onGround: landed }));
    await a.service.tick();
    result = await a.service.get(first.id);
    assert.equal(result.lastKnown.flight.icao24, 'abc123');
    assert.equal(result.lastKnown.flight.latitude, 53);
    assert.ok(result.lastKnown.time > prior.time);
    assert.equal(result.status, landed ? 'landed' : 'tracking');
    const b = setup({ dataPath, now: () => TIME + 100_000 });
    const restored = await b.service.get(first.id);
    assert.deepEqual(restored.lastKnown, result.lastKnown);
    assert.equal(restored.flight, null);
    assert.equal(restored.time, null);
    assert.equal(b.calls.length, 0);
  }, Promise.resolve());
});

test('one sequential due watch per tick, global >=1 second spacing, and no overlap', async () => {
  const {
    service, calls, respond, envelope, advance,
  } = setup();
  await service.add(CALLSIGN);
  await service.add(REG);
  const gate = deferred();
  const started = deferred();
  respond(async () => {
    started.resolve();
    await gate.promise;
    return envelope();
  });
  const first = service.tick();
  await started.promise;
  const second = service.tick();
  assert.equal(first, second);
  assert.equal(calls.length, 1);
  gate.resolve();
  await first;
  await service.tick();
  assert.equal(calls.length, 1);
  advance(999);
  await service.tick();
  assert.equal(calls.length, 1);
  advance(1);
  await service.tick();
  assert.equal(calls.length, 2);
});

test('removing during an in-flight poll cannot resurrect the watch or its history', async () => {
  const { service, respond, envelope } = setup();
  const watch = await service.add(HEX);
  const gate = deferred();
  const started = deferred();
  respond(async () => {
    started.resolve();
    await gate.promise;
    return envelope();
  });
  const poll = service.tick();
  await started.promise;
  await service.remove(watch.id);
  gate.resolve();
  await poll;
  assert.deepEqual((await service.list()).watches, []);
});

test('trail ignores duplicate/older times and breaks only on >30s gaps or dateline', async () => {
  const {
    service, respond, envelope, advance,
  } = setup();
  const watch = await service.add(HEX);
  respond(() => envelope({ longitude: 179 }));
  await service.tick();
  advance(15_000);
  respond(() => envelope({ longitude: 170, lastPosition: TIME / 1000 }));
  await service.tick();
  assert.equal((await service.get(watch.id)).pointCount, 1);
  advance(15_000);
  respond(() => envelope({ longitude: 178 }));
  await service.tick();
  advance(15_000);
  respond(() => envelope({ longitude: -179 }));
  await service.tick();
  advance(31_000);
  respond(() => envelope({ longitude: -178 }));
  await service.tick();
  assert.deepEqual(
    (await service.get(watch.id)).trail.map((point) => point.breakBefore),
    [false, false, true, true],
  );
  advance(15_000);
  respond(() => envelope({ lastPosition: TIME / 1000 + 75 }));
  await service.tick();
  assert.equal((await service.get(watch.id)).pointCount, 4);
});

test('trail downsampling stays <=10000 preserving endpoints and discontinuities', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  // Load a full, valid historical store, then exercise the actual poll/append/downsample path.
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  disk.watches[0].trail = Array.from({ length: 10_000 }, (_, i) => ({
    latitude: 51,
    longitude: i === 1 ? 179 : -179,
    altitude: i % 4 === 0 ? null : i,
    time: TIME / 1000 + i * 15,
    breakBefore: i === 1 || i === 2,
  }));
  const clock = TIME + 10_000 * 15_000;
  const recent = a.envelope({ longitude: -179 }, clock / 1000 - 15);
  [disk.watches[0].flight] = recent.flights;
  disk.watches[0].time = recent.time;
  disk.watches[0].lastKnown = { flight: recent.flights[0], time: recent.time };
  disk.watches[0].phaseHistory = [45, 30, 15].map((offset) => ({
    time: clock / 1000 - offset, altitude: 1000, breakBefore: false,
  }));
  await writeFile(dataPath, JSON.stringify(disk));
  const b = setup({
    dataPath,
    now: () => clock,
    lookupTarget: async () => a.envelope({ longitude: -179 }, clock / 1000),
  });
  await b.service.tick();
  const result = await b.service.get(watch.id);
  assert.equal(result.sampled, true);
  assert.equal(result.phase, 'cruising');
  const persisted = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.deepEqual(
    persisted.watches[0].phaseHistory.map((sample) => sample.time),
    [clock / 1000 - 30, clock / 1000 - 15, clock / 1000],
  );
  const restarted = setup({ dataPath, now: () => clock });
  assert.equal((await restarted.service.get(watch.id)).phase, 'cruising');
  assert.ok(result.pointCount <= 10_000);
  assert.equal(result.trail[0].time, TIME / 1000);
  assert.equal(result.trail.at(-1).time, TIME / 1000 + 10_000 * 15);
  assert.equal(result.trail[1].breakBefore, true);
  result.trail.forEach((iterationValue) => {
    const point = iterationValue;

    const index = (point.time - TIME / 1000) / 15;
    assert.equal(
      point.altitude,
      (() => {
        if (index === 10_000) return 1000;
        return index % 4 === 0 ? null : index;
      })(),
    );
  });
});

test('atomic persisted adds/polls/deletes reload in a new instance without upstream reads', async (t) => {
  const { dataPath, directory } = await store(t);
  const a = setup({ dataPath });
  const [first, second] = await Promise.all([
    a.service.add(CALLSIGN),
    a.service.add(REG),
  ]);
  await a.service.tick();
  await a.service.remove(second.id);
  await a.service.stop();
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(disk.watches.length, 1);
  const b = setup({ dataPath });
  await b.service.ready;
  assert.deepEqual(await b.service.get(first.id), await a.service.get(first.id));
  assert.equal(b.calls.length, 0);
  await b.service.remove(first.id);
  const c = setup({ dataPath });
  assert.equal((await c.service.list()).watches.length, 0);
  // The directory remains usable; no provider or external services involved.
  assert.ok(directory);
});

test('trail altitudes persist per observation and survive backend reconstruction', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await [1000, 0, -25.5, null].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const altitude = iterationValue;

    a.respond(() => a.envelope({ altitude }));
    await a.service.tick();
    a.advance(15_000);
  }, Promise.resolve());
  const { trail } = await a.service.get(watch.id);
  assert.deepEqual(
    trail,
    [1000, 0, -25.5, null].map((altitude, i) => ({
      latitude: 51,
      longitude: -1,
      altitude,
      time: TIME / 1000 + i * 15,
      breakBefore: false,
    })),
  );
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.deepEqual(disk.watches[0].trail, trail);
  await a.service.stop();
  const b = setup({ dataPath, now: () => TIME + 60_000 });
  assert.deepEqual((await b.service.get(watch.id)).trail, trail);
  assert.equal(b.calls.length, 0);
});

test('missing provider altitude stays null without retroactive inference from later telemetry', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  a.respond(() => {
    const result = a.envelope();
    delete result.flights[0].altitude;
    return result;
  });
  await a.service.tick();
  assert.equal((await a.service.get(watch.id)).trail[0].altitude, null);
  a.advance(15_000);
  a.respond(() => a.envelope({ altitude: 2500 }));
  await a.service.tick();
  assert.deepEqual(
    (await a.service.get(watch.id)).trail.map((point) => point.altitude),
    [null, 2500],
  );
  const b = setup({ dataPath, now: () => TIME + 15_000 });
  const result = await b.service.get(watch.id);
  assert.equal(result.flight.altitude, 2500);
  assert.deepEqual(
    result.trail.map((point) => point.altitude),
    [null, 2500],
  );
});

test('version 1 legacy trail altitudes remain unknown despite stored and new flight altitude', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  delete disk.watches[0].trail[0].altitude;
  await writeFile(dataPath, JSON.stringify(disk));
  const b = setup({ dataPath });
  let result = await b.service.get(watch.id);
  assert.equal(result.flight.altitude, 1000);
  assert.equal(result.trail[0].altitude, null);
  b.advance(15_000);
  b.respond(() => b.envelope({ altitude: 3000 }));
  await b.service.tick();
  result = await b.service.get(watch.id);
  assert.deepEqual(
    result.trail.map((point) => point.altitude),
    [null, 3000],
  );
  const persisted = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.deepEqual(
    persisted.watches[0].trail.map((point) => point.altitude),
    [null, 3000],
  );
  const c = setup({ dataPath, now: () => TIME + 15_000 });
  assert.deepEqual((await c.service.get(watch.id)).trail, result.trail);
  assert.equal(c.calls.length, 0);
});

test('invalid provided trail altitude rejects storage without overwriting it', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  await a.service.add(HEX);
  await a.service.tick();
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  await ['1000', false, {}, [], 'NaN', 'Infinity'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const altitude = iterationValue;

      const disk = structuredClone(saved);
      disk.watches[0].trail[0].altitude = altitude;
      const content = JSON.stringify(disk);
      await writeFile(dataPath, content);
      const b = setup({ dataPath });
      await assert.rejects(
        b.service.ready,
        errorIs(503, 'FOLLOWED_STORAGE_UNAVAILABLE'),
      );
      await assert.rejects(b.service.tick(), errorIs(503));
      assert.equal(await readFile(dataPath, 'utf8'), content);
      assert.equal(b.calls.length, 0);
    },
    Promise.resolve(),
  );
  saved.watches[0].trail[0].altitude = 'overflow';
  const content = JSON.stringify(saved).replace(
    '"altitude":"overflow"',
    '"altitude":1e400',
  );
  await writeFile(dataPath, content);
  const b = setup({ dataPath });
  await assert.rejects(
    b.service.ready,
    errorIs(503, 'FOLLOWED_STORAGE_UNAVAILABLE'),
  );
  assert.equal(await readFile(dataPath, 'utf8'), content);
});

test('version 1 migration seeds only valid pinned historical flight, never trail points', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  const history = saved.watches[0].lastKnown;
  const cases = [
    [() => {}, history],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.flight = null;
        rawLocal.time = null;
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.flight.icao24 = 'ffffff';
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.flight.latitude = 91;
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.flight.longitude = -181;
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.time = 'invalid';
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.flight.lastContact = -1;
      },
      null,
    ],
    [
      (raw) => {
        const rawLocal = raw;

        rawLocal.target = CALLSIGN;
        rawLocal.aliases = [CALLSIGN];
        rawLocal.trackingTarget = CALLSIGN;
      },
      null,
    ],
    ...['time', 'lastPosition', 'lastContact'].map((field) => [
      (raw) => {
        const rawLocal = raw;

        if (field === 'time') rawLocal.time = TIME / 1000 + 106;
        else rawLocal.flight[field] = TIME / 1000 + 106;
      },
      null,
    ]),
  ];
  await cases.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [change, expected] = iterationValue;

    const disk = structuredClone(saved);
    delete disk.watches[0].lastKnown;
    change(disk.watches[0]);
    await writeFile(dataPath, JSON.stringify(disk));
    const b = setup({ dataPath, now: () => TIME + 100_000 });
    const result = await b.service.get(watch.id);
    assert.deepEqual(result.lastKnown, expected);
    assert.equal(result.flight, null);
    assert.equal(result.time, null);
    assert.equal(result.pointCount, 1);
    assert.equal(b.calls.length, 0);
    await b.service.add(REG);
    const persisted = JSON.parse(await readFile(dataPath, 'utf8'));
    assert.equal(persisted.version, 1);
    assert.deepEqual(persisted.watches[0].lastKnown, expected);
    const c = setup({ dataPath, now: () => TIME + 100_000 });
    assert.deepEqual((await c.service.get(watch.id)).lastKnown, expected);
  }, Promise.resolve());
});

test('malformed explicit history rejects storage safely without overwriting it', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  await a.service.add(HEX);
  await a.service.tick();
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  const invalid = [false, [], {}, { flight: null, time: TIME / 1000 }];
  [
    ['time', 'bad'],
    ['time', -1],
    ['time', TIME / 1000 + 5.001],
    ['icao24', 'ffffff'],
    ['latitude', 91],
    ['longitude', 181],
    ['lastPosition', -1],
    ['lastPosition', TIME / 1000 + 5.001],
    ['lastContact', TIME / 1000 + 5.001],
  ].forEach((iterationValue) => {
    const [field, value] = iterationValue;

    const history = structuredClone(saved.watches[0].lastKnown);
    if (field === 'time') history.time = value;
    else history.flight[field] = value;
    invalid.push(history);
  });
  await invalid.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const lastKnown = iterationValue;

    const disk = structuredClone(saved);
    disk.watches[0].lastKnown = lastKnown;
    const content = JSON.stringify(disk);
    await writeFile(dataPath, content);
    const b = setup({ dataPath });
    await assert.rejects(
      b.service.ready,
      errorIs(503, 'FOLLOWED_STORAGE_UNAVAILABLE'),
    );
    await assert.rejects(b.service.tick(), errorIs(503));
    assert.equal(await readFile(dataPath, 'utf8'), content);
    assert.equal(b.calls.length, 0);
  }, Promise.resolve());
  await [null, { ...saved.watches[0].lastKnown, time: TIME / 1000 + 5 }].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const lastKnown = iterationValue;

      const disk = structuredClone(saved);
      disk.watches[0].lastKnown = lastKnown;
      await writeFile(dataPath, JSON.stringify(disk));
      const b = setup({ dataPath });
      assert.deepEqual((await b.service.list()).watches[0].lastKnown, lastKnown);
    },
    Promise.resolve(),
  );
});

test('restart expires landed watches offline and persists pruning', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  a.advance(15_000);
  a.respond(() => a.envelope({ onGround: true }));
  await a.service.tick();
  await a.service.stop();
  let calls = 0;
  const service = createFollowedFlights({
    dataPath,
    now: () => TIME + 3_615_000,
    lookupTarget: async () => {
      calls += 1;
    },
    logger: quiet,
  });
  await service.ready;
  assert.deepEqual((await service.list()).watches, []);
  await assert.rejects(service.get(watch.id), errorIs(404));
  assert.equal(calls, 0);
  assert.deepEqual(JSON.parse(await readFile(dataPath, 'utf8')).watches, []);
});

test('reload sanitizes optional telemetry and forces safe path discontinuities', async (t) => {
  const { dataPath } = await store(t);
  const a = setup({ dataPath });
  const watch = await a.service.add(HEX);
  await a.service.tick();
  const disk = JSON.parse(await readFile(dataPath, 'utf8'));
  disk.watches[0].flight.altitude = 'bad';
  disk.watches[0].flight.extra = 'not public';
  disk.watches[0].extra = 'not public';
  disk.watches[0].trail.unshift({
    latitude: 1,
    longitude: 1,
    time: TIME / 1000 - 40,
    breakBefore: false,
    extra: true,
  });
  await writeFile(dataPath, JSON.stringify(disk));
  const b = setup({ dataPath });
  const result = await b.service.get(watch.id);
  assert.equal(result.flight.altitude, null);
  assert.equal(result.flight.extra, undefined);
  assert.equal(result.extra, undefined);
  assert.equal(result.trail[0].extra, undefined);
  assert.equal(result.trail[1].breakBefore, true);
});

test('corrupt/version/oversize/bounded invalid records reject 503 and are never overwritten', async (t) => {
  const { dataPath } = await store(t);
  const valid = setup({ dataPath });
  await valid.service.add(HEX);
  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  const mutated = (change) => {
    const copy = structuredClone(saved);
    change(copy);
    return JSON.stringify(copy);
  };
  const contents = [
    '{broken',
    'null',
    JSON.stringify({ version: 2, watches: [] }),
    mutated((data) => {
      const dataLocal = data;

      dataLocal.watches = Array(11).fill(dataLocal.watches[0]);
    }),
    mutated((data) => {
      const dataLocal = data;

      dataLocal.watches[0].target.kind = '__proto__';
    }),
    mutated((data) => {
      const dataLocal = data;

      dataLocal.watches[0].status = 'landed';
    }),
    mutated((data) => {
      const dataLocal = data;

      dataLocal.watches[0].trail = [
        {
          latitude: 100,
          longitude: 1,
          time: 2,
          breakBefore: false,
        },
      ];
    }),
    mutated((data) => {
      const dataLocal = data;

      dataLocal.watches[0].trail = Array(10_001).fill({});
    }),
    ' '.repeat(20 * 1024 * 1024 + 1),
  ];
  await contents.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const content = iterationValue;

    await writeFile(dataPath, content);
    const { service, calls } = setup({ dataPath });
    await assert.rejects(
      service.ready,
      errorIs(503, 'FOLLOWED_STORAGE_UNAVAILABLE'),
    );
    await assert.rejects(service.add(REG), errorIs(503));
    await assert.rejects(service.tick(), errorIs(503));
    assert.equal(await readFile(dataPath, 'utf8'), content);
    assert.equal(calls.length, 0);
  }, Promise.resolve());
});

test('disk failure fails closed: add never succeeds, poll failure prevents further collection', async (t) => {
  const { dataPath, directory } = await store(t);
  const a = setup({ dataPath });
  await a.service.ready;
  // Rename to a directory fails reliably, including under privileged test users.
  await mkdir(dataPath);
  await assert.rejects(a.service.add(HEX), errorIs(503));
  await assert.rejects(a.service.tick(), errorIs(503));
  assert.equal(a.calls.length, 0);
  await rm(dataPath, { recursive: true });
  const b = setup({ dataPath });
  const watch = await b.service.add(HEX);
  await rm(dataPath);
  await mkdir(dataPath);
  await assert.rejects(b.service.tick(), errorIs(503));
  b.advance(60_000);
  await assert.rejects(b.service.tick(), errorIs(503));
  await assert.rejects(b.service.get(watch.id), errorIs(503));
  assert.equal(b.calls.length, 1);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(directory), ['watches.json']);
});

test('start uses an unref timer, polls without browsers, and stop cancels and waits for in-flight work', async () => {
  let callback;
  let pending = false;
  let unrefs = 0;
  let cleared = 0;
  const timer = {
    unref() {
      unrefs += 1;
    },
  };
  const {
    service, calls, respond, envelope,
  } = setup({
    setTimeoutImpl: (fn, delay) => {
      assert.equal(delay, 1000);
      callback = fn;
      pending = true;
      return timer;
    },
    clearTimeoutImpl: (handle) => {
      assert.equal(handle, timer);
      cleared += 1;
      pending = false;
    },
  });
  service.start();
  service.start();
  assert.equal(unrefs, 1);
  callback();
  await service.tick();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(calls.length, 0);
  await service.add(HEX);
  const gate = deferred();
  const started = deferred();
  respond(async () => {
    started.resolve();
    await gate.promise;
    return envelope();
  });
  callback();
  await started.promise;
  let stopped = false;
  const stop = service.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(stopped, false);
  gate.resolve();
  await stop;
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(stopped, true);
  const count = calls.length;
  callback(); // A callback queued before cancellation is harmless after stop.
  assert.equal(calls.length, count);
  service.start();
  await service.stop();
  assert.ok(cleared >= 1);
  assert.equal(pending, false);
});
