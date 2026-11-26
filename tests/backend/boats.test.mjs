import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, readFile, writeFile, rm, mkdir, stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBoatService, BoatError } from '../../backend/tracking/boats.mjs';

const ID = '123456789';
const OTHER = '987654321';
const BBOX = {
  lamin: -20,
  lamax: 20,
  lomin: -30,
  lomax: 30,
};
const code = (expected) => (error) => error instanceof BoatError && error.code === expected;
function fakeAis() {
  const listeners = new Set();
  const cache = new Map();
  return {
    configured: true,
    connected: true,
    error: null,
    cache,
    areas: [],
    targets: [],
    areaCalls: 0,
    targetCalls: 0,
    starts: 0,
    stops: 0,
    snapshots: 0,
    start() {
      this.starts += 1;
    },
    stop() {
      this.stops += 1;
    },
    setAreas(areas) {
      this.areas = structuredClone(areas);
      this.areaCalls += 1;
    },
    setTargets(targets) {
      assert.ok(targets.length <= 200);
      this.targets = [...targets];
      this.targetCalls += 1;
    },
    status() {
      return {
        configured: this.configured,
        areaConnected: this.connected && this.areas.length > 0,
        targetConnected: this.connected && this.targets.length > 0,
      };
    },
    snapshot() {
      this.snapshots += 1;
      if (!this.configured) {
        throw Object.assign(
          new Error(
            'A free AISStream API key is required; set AISSTREAM_API_KEY on the server.',
          ),
          { status: 503, code: 'AIS_NOT_CONFIGURED' },
        );
      }
      if (this.error) throw this.error;
      if (!this.connected) {
        throw Object.assign(new Error('Connecting to AISStream.'), {
          status: 503,
          code: 'AIS_CONNECTING',
          retryAfter: 5,
        });
      }
      return {
        vessels: [...cache.values()],
        time: 0,
        source: 'AISStream',
        maxDataAgeSeconds: 180,
        status: this.status(),
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(vessel) {
      cache.set(vessel.mmsi, structuredClone(vessel));
      listeners.forEach((iterationValue) => {
        const listener = iterationValue;
        listener(vessel);
      });
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'boats-test-'));
  let time = 1_800_000_000_000;
  const ais = fakeAis();
  const dataPath = join(directory, 'boats.json');
  const config = {
    ais,
    now: () => time,
    dataPath,
    logger: { error() {} },
    ...options,
  };
  let service = createBoatService(config);
  await service.ready;
  t.after(async () => {
    await service.stop().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  return {
    ais,
    dataPath,
    directory,
    get service() {
      return service;
    },
    advance: (seconds) => {
      time += seconds * 1000;
    },
    seconds: () => time / 1000,
    emit: (extra = {}) => ais.emit({
      mmsi: ID,
      latitude: 1,
      longitude: 2,
      observedAt: time / 1000,
      navigationStatus: null,
      source: 'AISStream',
      ...extra,
    }),
    async restart() {
      await service.stop();
      ais.cache.clear();
      service = createBoatService(config);
      await service.ready;
      return service;
    },
  };
}

test('shutdown drains already accepted serialized operations before its final flush', async (t) => {
  const f = await fixture(t);
  const added = f.service.add({ mmsi: ID });
  const removed = f.service.remove(ID);
  const addedOther = f.service.add({ mmsi: OTHER });
  const stopped = f.service.stop();
  await Promise.all([added, removed, addedOther, stopped]);
  const data = JSON.parse(await readFile(f.dataPath, 'utf8'));
  assert.deepEqual(
    data.watches.map((w) => w.id),
    [OTHER],
  );
  assert.equal(f.ais.stops, 1);
  await assert.rejects(f.service.add({ mmsi: ID }), code('BOAT_STOPPED'));
});

test('position batches debounce to disk and the 1s scheduler expires viewer leases', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  await f.service.browse({ viewer: 'viewer_01', mmsi: OTHER });
  f.service.start();
  f.emit();
  f.advance(1);
  f.emit();
  const before = JSON.parse(await readFile(f.dataPath, 'utf8'));
  assert.equal(before.watches[0].trail.length, 0);
  f.advance(45);
  await delay(1150);
  const after = JSON.parse(await readFile(f.dataPath, 'utf8'));
  assert.equal(after.watches[0].trail.length, 2);
  assert.deepEqual(f.ais.targets, [ID]);
});

test('freshness is strictly under 180 seconds for capture and all live reads', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  const savedAt = f.seconds();
  f.advance(180);
  f.emit({ observedAt: savedAt });
  assert.equal((await f.service.get(ID)).pointCount, 0);
  assert.equal((await f.service.get(ID)).vessel, null);
  assert.equal((await f.service.list()).watches[0].vessel, null);
  assert.deepEqual(
    (await f.service.browse({ viewer: 'viewer_01', mmsi: ID })).vessels,
    [],
  );
  f.emit({ observedAt: savedAt + 0.001 });
  assert.equal((await f.service.get(ID)).pointCount, 1);
  assert.equal((await f.service.get(ID)).vessel.mmsi, ID);
  assert.equal(
    (await f.service.browse({ viewer: 'viewer_01', mmsi: ID })).vessels.length,
    1,
  );
  f.advance(0.001);
  assert.equal((await f.service.list()).watches[0].vessel, null);
  assert.equal((await f.service.get(ID)).pointCount, 1);
});

test('waiting saves work without a key; live errors preserve the AIS contract', async (t) => {
  const f = await fixture(t);
  f.ais.configured = false;
  const saved = await f.service.add({ mmsi: ID });
  assert.equal(saved.id, ID);
  assert.equal(saved.label, ID);
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.vessel, null);
  assert.deepEqual(saved.trail, []);
  assert.deepEqual(f.ais.targets, [ID]);
  await assert.rejects(
    f.service.browse({ viewer: 'viewer_01', mmsi: OTHER }),
    code('AIS_NOT_CONFIGURED'),
  );
  assert.deepEqual(f.ais.targets, [ID, OTHER].sort());
  assert.equal((await f.service.list()).watches.length, 1);
  await f.restart();
  assert.equal((await f.service.get(ID)).status, 'waiting');
});

test('one union across saved watches and preview viewers, with 200 targets and no smaller cap', async (t) => {
  const f = await fixture(t, { dataPath: undefined });
  await Array.from(
    { length: Math.max(0, Math.ceil((199 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;
    await f.service.add({ mmsi: String(100000000 + i) });
  }, Promise.resolve());
  await f.service.browse({ viewer: 'viewer_01', mmsi: OTHER });
  assert.equal(f.ais.targets.length, 200);
  await f.service.browse({ viewer: 'viewer_02', mmsi: OTHER });
  await assert.rejects(
    f.service.browse({ viewer: 'viewer_03', mmsi: ID }),
    code('BOAT_TOO_MANY_TARGETS'),
  );
  await assert.rejects(f.service.add({ mmsi: ID }), code('BOAT_TOO_MANY_TARGETS'));
  await f.service.add({ mmsi: OTHER });
  assert.equal((await f.service.list()).watches.length, 200);
  await assert.rejects(f.service.add({ mmsi: ID }), code('BOAT_TOO_MANY_TARGETS'));
  assert.equal(f.ais.targets.length, 200);
});

test('200 retained arrivals free targets for new tracking and reload alongside an active watch', async (t) => {
  const f = await fixture(t);
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;

    const mmsi = String(100000000 + i);
    await f.service.add({ mmsi });
    f.emit({ mmsi, navigationStatus: 0 });
    f.advance(1);
    f.emit({ mmsi, navigationStatus: 5 });
  }, Promise.resolve());
  assert.deepEqual(f.ais.targets, []);
  const arrivals = (await f.service.list()).watches;
  assert.equal(arrivals.length, 200);
  assert.ok(arrivals.every((w) => w.status === 'arrived'));
  const active = await f.service.add({ mmsi: ID });
  assert.equal(active.status, 'waiting');
  assert.deepEqual(f.ais.targets, [ID]);
  assert.equal(JSON.parse(await readFile(f.dataPath, 'utf8')).watches.length, 201);
  await f.restart();
  f.service.start();
  const restored = (await f.service.list()).watches;
  assert.equal(restored.length, 201);
  assert.equal(restored.filter((w) => w.status === 'arrived').length, 200);
  assert.equal((await f.service.get(ID)).status, 'waiting');
  assert.deepEqual(f.ais.targets, [ID]);
  await f.service.browse({ viewer: 'viewer_01', mmsi: OTHER });
  assert.deepEqual(f.ais.targets, [ID, OTHER].sort());
});

test('loading more than 200 active watches fails closed without rewriting the store', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  await f.service.stop();
  const root = JSON.parse(await readFile(f.dataPath, 'utf8'));
  const template = root.watches[0];
  root.watches = Array.from({ length: 201 }, (_, i) => ({
    ...template,
    id: String(100000000 + i),
  }));
  const content = JSON.stringify(root);
  await writeFile(f.dataPath, content);
  const ais = fakeAis();
  const service = createBoatService({
    ais,
    now: () => f.seconds() * 1000,
    dataPath: f.dataPath,
    logger: { error() {} },
  });
  await assert.rejects(service.ready, code('BOAT_STORAGE_ERROR'));
  await assert.rejects(service.list(), code('BOAT_STORAGE_ERROR'));
  await assert.rejects(service.stop(), code('BOAT_STORAGE_ERROR'));
  assert.equal(ais.stops, 1);
  assert.equal(await readFile(f.dataPath, 'utf8'), content);
});

test('leases survive connecting errors, renew on reads, expire after 45s, and areas are deduplicated', async (t) => {
  const f = await fixture(t);
  f.ais.connected = false;
  await assert.rejects(
    f.service.browse({ viewer: 'viewer_01', mmsi: ID }),
    (error) => code('AIS_CONNECTING')(error) && error.retryAfter === 5,
  );
  assert.deepEqual(f.ais.targets, [ID]);
  f.advance(44);
  await assert.rejects(
    f.service.browse({ viewer: 'viewer_01', mmsi: ID }),
    code('AIS_CONNECTING'),
  );
  f.advance(2);
  await f.service.tick();
  assert.deepEqual(f.ais.targets, [ID]);
  f.advance(43);
  await f.service.tick();
  assert.deepEqual(f.ais.targets, []);
  f.ais.connected = true;
  await f.service.browse({ viewer: 'viewer_01', bbox: BBOX });
  const calls = f.ais.areaCalls;
  await f.service.browse({ viewer: 'viewer_02', bbox: BBOX });
  await f.service.browse({ viewer: 'viewer_02', bbox: BBOX });
  assert.equal(f.ais.areaCalls, calls);
  assert.deepEqual(f.ais.areas, [BBOX]);
  await f.service.dropViewer('viewer_01');
  assert.deepEqual(f.ais.areas, [BBOX]);
  await f.service.dropViewer('viewer_02');
  assert.deepEqual(f.ais.areas, []);
});

test('viewer, MMSI, labels, bbox, and query inputs are strictly validated', async (t) => {
  const f = await fixture(t);
  await [
    { viewer: '../bad', bbox: BBOX },
    { viewer: 'x'.repeat(81), bbox: BBOX },
    { viewer: 'viewer_01' },
    { viewer: 'viewer_01', bbox: BBOX, mmsi: ID },
    { viewer: 'viewer_01', mmsi: 123456789 },
    { viewer: 'viewer_01', mmsi: '123' },
    { viewer: 'viewer_01', bbox: { ...BBOX, lomin: 170, lomax: -170 } },
    { viewer: 'viewer_01', bbox: { ...BBOX, lamax: Infinity } },
    { viewer: 'viewer_01', bbox: { ...BBOX, lamin: '0' } },
    { viewer: 'viewer_01', bbox: BBOX, q: 'q'.repeat(101) },
    { viewer: 'viewer_01', bbox: BBOX, q: [] },
    { viewer: 'viewer_01', bbox: BBOX, q: '\n' },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;
    await assert.rejects(f.service.browse(input), code('BOAT_INVALID_INPUT'));
  }, Promise.resolve());
  await [
    null,
    {},
    { mmsi: 123456789 },
    { mmsi: ID, label: ' ' },
    { mmsi: ID, label: '\n' },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;

    await assert.rejects(f.service.add(input), code('BOAT_INVALID_INPUT'));
  }, Promise.resolve());
  assert.deepEqual(f.ais.targets, []);
});

test('browse filters stale/future/invalid positions even if AIS cache is careless', async (t) => {
  const f = await fixture(t);
  f.emit({ observedAt: f.seconds() - 181 });
  f.emit({ mmsi: OTHER, observedAt: f.seconds() + 6 });
  f.emit({ mmsi: '111111111', latitude: 999 });
  const result = await f.service.browse({ viewer: 'viewer_01', bbox: BBOX });
  assert.deepEqual(result.vessels, []);
  f.emit({ name: 'Test vessel' });
  const current = await f.service.browse({
    viewer: 'viewer_01',
    bbox: BBOX,
    q: 'TEST',
  });
  assert.equal(current.vessels.length, 1);
  assert.equal(current.maxDataAgeSeconds, 180);
  assert.equal(
    (await f.service.browse({ viewer: 'viewer_01', bbox: BBOX, q: 'no match' }))
      .vessels.length,
    0,
  );
  current.vessels[0].latitude = 88;
  assert.equal(f.ais.cache.get(ID).latitude, 1);
});

test('all accepted positions are recorded, timestamps deduplicated, and static updates cannot renew the trail', async (t) => {
  const f = await fixture(t);
  f.emit(); // Before saving is not history.
  await f.service.add({ mmsi: ID, label: 'My boat' });
  assert.equal((await f.service.get(ID)).pointCount, 0);
  f.emit({ navigationStatus: 0 });
  f.emit({ latitude: 9, navigationStatus: 5 }); // Duplicate must not arrive.
  f.advance(1);
  f.emit({ latitude: 3 });
  f.ais.emit({ mmsi: ID, name: 'Static only', referenceAt: f.seconds() });
  f.emit({ observedAt: f.seconds() - 1 });
  f.emit({ observedAt: f.seconds() + 6 });
  f.emit({ observedAt: f.seconds() - 181 });
  f.emit({ latitude: NaN });
  const watch = await f.service.get(ID);
  assert.equal(watch.status, 'tracking');
  assert.equal(watch.underwaySeen, true);
  assert.equal(watch.pointCount, 2);
  assert.deepEqual(
    watch.trail.map((p) => p.latitude),
    [1, 3],
  );
  assert.equal(watch.updatedAt, f.seconds());
  await f.service.tick();
  const disk = JSON.parse(await readFile(f.dataPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(disk.watches[0].vessel, undefined);
  assert.equal((await stat(f.dataPath)).mode % 0o1000, 0o600);
  await f.restart();
  const restored = await f.service.get(ID);
  assert.deepEqual(restored.trail, watch.trail);
  assert.equal(restored.underwaySeen, true);
  assert.equal(restored.label, 'My boat');
  assert.equal(restored.vessel, null);
});

test('only explicit underway 0 or 8 then moored 5 arrives; retain one hour and prune', async (t) => {
  await [0, 8].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const underway = iterationValue;

    const f = await fixture(t);
    await f.service.add({ mmsi: ID });
    f.emit({ navigationStatus: 5, speed: 0 });
    assert.equal((await f.service.get(ID)).status, 'tracking');
    f.advance(1);
    f.emit({ navigationStatus: underway });
    f.advance(1);
    f.emit({ navigationStatus: 1, speed: 0 }); // Anchor is not arrival.
    assert.equal((await f.service.get(ID)).status, 'tracking');
    f.advance(1);
    f.emit({ navigationStatus: 5 });
    const arrived = await f.service.get(ID);
    assert.equal(arrived.status, 'arrived');
    assert.equal(arrived.expiresAt, arrived.arrivedAt + 3600);
    assert.deepEqual(f.ais.targets, []);
    f.advance(1);
    f.emit({ navigationStatus: 0 });
    assert.equal((await f.service.get(ID)).pointCount, 4);
    await f.restart();
    f.advance(3598);
    assert.equal((await f.service.list()).watches.length, 1);
    f.advance(1);
    await f.service.tick();
    assert.equal((await f.service.list()).watches.length, 0);
    await assert.rejects(f.service.get(ID), code('BOAT_NOT_FOUND'));
  }, Promise.resolve());
});

test('Class B unknown status, zero speed, lost coverage, and removal never infer arrival', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  [null, 1, 2, 15, null].forEach((iterationValue) => {
    const navigationStatus = iterationValue;

    f.emit({ navigationStatus, speed: 0 });
    f.advance(1);
  });
  f.advance(200);
  f.ais.connected = false;
  const watch = await f.service.get(ID);
  assert.equal(watch.status, 'tracking');
  assert.equal(watch.arrivedAt, null);
  assert.equal(watch.underwaySeen, false);
  assert.equal(watch.vessel, null);
  assert.deepEqual(f.ais.targets, [ID]);
  await f.service.remove(ID);
  assert.equal((await f.service.list()).watches.length, 0);
});

test('list/get only read cache, enforce live freshness and connection, and never mutate the trail', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  f.emit();
  const calls = [f.ais.areaCalls, f.ais.targetCalls];
  assert.equal((await f.service.list()).watches[0].vessel.mmsi, ID);
  f.advance(181);
  assert.equal((await f.service.list()).watches[0].vessel, null);
  f.emit();
  f.ais.connected = false;
  assert.equal((await f.service.get(ID)).vessel, null);
  assert.deepEqual([f.ais.areaCalls, f.ais.targetCalls], calls);
  assert.equal((await f.service.get(ID)).pointCount, 2);
  assert.equal(f.ais.starts, 0);
});

test('gaps greater than 180s and dateline crossings break paths, not 30-second provider resolution', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  f.emit({ longitude: 179 });
  f.advance(31);
  f.emit({ longitude: 179.1 });
  f.advance(180);
  f.emit({ longitude: 179.2 });
  f.advance(181);
  f.emit({ longitude: 179.3 });
  f.advance(1);
  f.emit({ longitude: -179 });
  assert.deepEqual(
    (await f.service.get(ID)).trail.map((p) => p.breakBefore),
    [false, false, false, true, true],
  );
});

test('deletion removes subscriptions immediately, ignores cache/events, and cannot resurrect on restart', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  f.emit({ navigationStatus: 0 });
  const removal = f.service.remove(ID);
  await removal;
  assert.deepEqual(f.ais.targets, []);
  f.advance(1);
  f.emit({ navigationStatus: 5 });
  await f.service.tick();
  await f.restart();
  assert.deepEqual((await f.service.list()).watches, []);
  await f.service.add({ mmsi: ID });
  assert.equal((await f.service.get(ID)).pointCount, 0);
  assert.equal((await f.service.get(ID)).underwaySeen, false);
});

test('stop flushes queued event history and unsubscribes, start is idempotent', async (t) => {
  const f = await fixture(t);
  f.service.start();
  f.service.start();
  await f.service.list();
  assert.equal(f.ais.starts, 1);
  await f.service.add({ mmsi: ID });
  f.emit();
  await f.service.stop();
  assert.equal(f.ais.listenerCount, 0);
  assert.equal(f.ais.stops, 1);
  const data = JSON.parse(await readFile(f.dataPath, 'utf8'));
  assert.equal(data.watches[0].trail.length, 1);
});

test('bounded trails retain endpoints and timestamps, and mark sampled', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  const first = f.seconds();
  Array.from(
    { length: Math.max(0, Math.ceil((10_050 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach((i) => {
    f.emit({ longitude: i % 2 ? 179 : -179 });
    f.advance(1);
  });
  const watch = await f.service.get(ID);
  assert.ok(watch.pointCount <= 10_000);
  assert.equal(watch.sampled, true);
  assert.equal(watch.trail[0].time, first);
  assert.equal(watch.trail.at(-1).time, first + 10_049);
  assert.ok(watch.trail.slice(1).every((p) => p.breakBefore));
  await f.restart();
  assert.deepEqual((await f.service.get(ID)).trail, watch.trail);
});

test('total trail budget samples largest records, not the watch count', async (t) => {
  const f = await fixture(t, { dataPath: undefined });
  const ids = Array.from({ length: 12 }, (_, i) => String(100000000 + i));
  await ids.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const mmsi = iterationValue;
    await f.service.add({ mmsi });
  }, Promise.resolve());
  Array.from(
    { length: Math.max(0, Math.ceil((9_000 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach(() => {
    ids.forEach((iterationValue) => {
      const mmsi = iterationValue;
      f.emit({ mmsi });
    });
    f.advance(1);
  });
  const { watches } = await f.service.list();
  assert.equal(watches.length, 12);
  assert.ok(watches.reduce((sum, w) => sum + w.pointCount, 0) <= 100_000);
  assert.ok(watches.some((w) => w.sampled));
  await ids.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const mmsi = iterationValue;

    const watch = await f.service.get(mmsi);
    assert.equal(watch.trail.at(-1).time, f.seconds() - 1);
  }, Promise.resolve());
});

test('unknown upstream errors are sanitized without secrets in logs', async (t) => {
  const messages = [];
  const f = await fixture(t, {
    logger: { error: (...args) => messages.push(args) },
  });
  f.ais.error = new Error('private APIKey=secret');
  await assert.rejects(
    f.service.browse({ viewer: 'viewer_01', mmsi: ID }),
    (error) => code('AIS_UNAVAILABLE')(error) && !error.message.includes('secret'),
  );
  assert.equal(messages.length, 0);
  assert.deepEqual(f.ais.targets, [ID]);
});

test('corrupt JSON, invalid records, oversized stores, and duplicate IDs fail closed without overwrite', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  f.emit({ navigationStatus: 0 });
  await f.service.stop();
  const valid = JSON.parse(await readFile(f.dataPath, 'utf8'));
  const mutate = (fn) => {
    const data = structuredClone(valid);
    fn(data);
    return JSON.stringify(data);
  };
  const corruptions = [
    '{broken',
    'null',
    JSON.stringify({ version: 2, watches: [] }),
    mutate((d) => d.watches.push(d.watches[0])),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].id = '__proto__';
      const assignedValue = dLocal.watches[0].id;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].trail[0].latitude = 91;
      const assignedValue = dLocal.watches[0].trail[0].latitude;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].trail[0].time = -1;
      const assignedValue = dLocal.watches[0].trail[0].time;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].trail[0].breakBefore = 'yes';
      const assignedValue = dLocal.watches[0].trail[0].breakBefore;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].status = 'arrived';
      const assignedValue = dLocal.watches[0].status;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].underwaySeen = 'yes';
      const assignedValue = dLocal.watches[0].underwaySeen;
      return assignedValue;
    }),
    mutate((d) => {
      const dLocal = d;

      dLocal.watches[0].updatedAt = -1;
      const assignedValue = dLocal.watches[0].updatedAt;
      return assignedValue;
    }),
    ' '.repeat(25 * 1024 * 1024 + 1),
  ];
  await corruptions.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const content = iterationValue;

    await writeFile(f.dataPath, content);
    const service = createBoatService({
      ais: fakeAis(),
      now: () => f.seconds() * 1000,
      dataPath: f.dataPath,
      logger: { error() {} },
    });
    await assert.rejects(service.ready, code('BOAT_STORAGE_ERROR'));
    await assert.rejects(service.list(), code('BOAT_STORAGE_ERROR'));
    await assert.rejects(service.add({ mmsi: OTHER }), code('BOAT_STORAGE_ERROR'));
    await assert.rejects(service.stop(), code('BOAT_STORAGE_ERROR'));
    assert.equal(await readFile(f.dataPath, 'utf8'), content);
  }, Promise.resolve());
});

test('storage write errors fail closed, without exposing paths or partially acknowledging a save', async (t) => {
  const f = await fixture(t);
  await mkdir(f.dataPath);
  await assert.rejects(f.service.add({ mmsi: ID }), code('BOAT_STORAGE_ERROR'));
  await assert.rejects(
    f.service.list(),
    (error) => code('BOAT_STORAGE_ERROR')(error) && !error.message.includes(f.directory),
  );
  f.emit();
  await assert.rejects(f.service.tick(), code('BOAT_STORAGE_ERROR'));
});

test('fatal storage failure stops AIS and capture, and queued operations cannot reconcile again', async (t) => {
  await ['none', 'throw', 'reject'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const failure = iterationValue;

      await t.test(failure, async (tLocal) => {
        const f = await fixture(tLocal);
        f.service.start();
        await f.service.list();
        assert.equal(f.ais.starts, 1);
        let callsAtFailure;
        f.ais.stop = function testCallback() {
          this.stops += 1;
          callsAtFailure = [this.areaCalls, this.targetCalls];
          if (failure === 'throw') throw new Error('private stop failure');
          if (failure === 'reject') return Promise.reject(new Error('private async stop failure'));

          return undefined;
        };
        await mkdir(f.dataPath);
        const results = await Promise.allSettled([
          f.service.add({ mmsi: ID }),
          f.service.browse({ viewer: 'viewer_01', bbox: BBOX }),
          f.service.add({ mmsi: OTHER }),
          f.service.tick(),
        ]);
        assert.ok(
          results.every(
            (r) => r.status === 'rejected' && code('BOAT_STORAGE_ERROR')(r.reason),
          ),
        );
        assert.equal(f.ais.stops, 1);
        assert.equal(f.ais.listenerCount, 0);
        f.emit({ navigationStatus: 0 });
        f.service.start();
        await assert.rejects(f.service.list(), code('BOAT_STORAGE_ERROR'));
        await assert.rejects(f.service.stop(), code('BOAT_STORAGE_ERROR'));
        await delay(0); // Allow asynchronous cleanup rejection handlers to settle.
        assert.equal(f.ais.starts, 1);
        assert.equal(f.ais.stops, 1);
        assert.deepEqual([f.ais.areaCalls, f.ais.targetCalls], callsAtFailure);
      });
    },
    Promise.resolve(),
  );
});

test('startup storage failure safely stops AIS before a subscriber exists', async (t) => {
  const f = await fixture(t);
  await f.service.stop();
  await writeFile(f.dataPath, '{invalid');
  const ais = fakeAis();
  ais.stop = function testCallback() {
    this.stops += 1;
    return Promise.reject(new Error('private startup stop failure'));
  };
  const service = createBoatService({
    ais,
    dataPath: f.dataPath,
    logger: { error() {} },
  });
  await assert.rejects(service.ready, code('BOAT_STORAGE_ERROR'));
  service.start();
  await assert.rejects(service.tick(), code('BOAT_STORAGE_ERROR'));
  await assert.rejects(service.stop(), code('BOAT_STORAGE_ERROR'));
  await delay(0);
  assert.equal(ais.stops, 1);
  assert.equal(ais.starts, 0);
  assert.equal(ais.listenerCount, 0);
  assert.equal(ais.areaCalls, 0);
  assert.equal(ais.targetCalls, 0);
});

test('unsubscribe exceptions cannot mask fatal storage errors or prevent AIS shutdown', async (t) => {
  const ais = fakeAis();
  const { subscribe } = ais;
  ais.subscribe = function testCallback(listener) {
    const release = subscribe.call(this, listener);
    return () => {
      release();
      throw new Error('private unsubscribe failure');
    };
  };
  const f = await fixture(t, { ais });
  await mkdir(f.dataPath);
  await assert.rejects(f.service.add({ mmsi: ID }), code('BOAT_STORAGE_ERROR'));
  assert.equal(ais.listenerCount, 0);
  assert.equal(ais.stops, 1);
  await assert.rejects(f.service.stop(), code('BOAT_STORAGE_ERROR'));
});

test('startup prunes expired arrived history and persists the prune', async (t) => {
  const f = await fixture(t);
  await f.service.add({ mmsi: ID });
  f.emit({ navigationStatus: 8 });
  f.advance(1);
  f.emit({ navigationStatus: 5 });
  await f.service.stop();
  f.advance(3600);
  await f.restart();
  assert.deepEqual((await f.service.list()).watches, []);
  assert.deepEqual(JSON.parse(await readFile(f.dataPath, 'utf8')).watches, []);
});
