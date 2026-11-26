import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  mkdtemp, readFile, writeFile, rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../backend/server.mjs';
import { FollowedError } from '../../backend/tracking/followed.mjs';

const TIME = 1_800_000_000_000;
const input = { kind: 'hex', value: 'abc123', label: 'Shared flight' };
const quiet = { error() {} };
const post = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

async function start(t, options = {}) {
  const server = createServer({
    serveStatic: false,
    followedDataPath: undefined,
    now: () => TIME,
    clientId: '',
    clientSecret: '',
    logger: quiet,
    fetchImpl() {
      assert.fail('Unexpected provider request');
    },
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
    await server.followedFlightsStopped;
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, request: (url, init) => fetch(base + url, init) };
}

async function temporaryStore(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'followed-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'followed.json');
}

function streamed(base, chunks) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${base}/api/followed`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      },
    );
    req.on('error', reject);
    chunks.forEach((iterationValue) => {
      const chunk = iterationValue;
      req.write(chunk);
    });
    req.end();
  });
}

test('followed watches are shared, idempotent, backend sampled and JSON-safe without read/add provider calls', async (t) => {
  let clock = TIME;
  const calls = [];
  const dataPath = await temporaryStore(t);
  const { server, base, request } = await start(t, {
    followedDataPath: dataPath,
    now: () => clock,
    fetchImpl: async (url) => {
      calls.push(String(url));
      return Response.json({
        now: clock,
        ac: [
          {
            hex: 'abc123',
            flight: 'BAW123',
            lat: 50,
            lon: 8,
            seen: 0,
            seen_pos: 0,
            alt_baro: 30000,
            gs: 400,
            secret: 'provider-private',
          },
        ],
      });
    },
  });
  // Disable the real timer; manual ticks still exercise the actual manager and lookup.
  await server.followedFlights.stop();
  await ['/api/health', '/api/config', '/api/followed'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const route = iterationValue;
      assert.equal((await request(route)).status, 200);
    },
    Promise.resolve(),
  );
  assert.equal(
    (await (await request('/api/config')).json()).followedFlightsEnabled,
    true,
  );
  const added = await request('/api/followed', post(input));
  assert.equal(added.status, 201);
  const watch = await added.json();
  assert.equal(watch.status, 'waiting');
  assert.equal(watch.phase, null);
  assert.equal(Object.hasOwn(watch, 'phaseHistory'), false);
  assert.equal(watch.lastKnown, null);
  assert.deepEqual(watch.trail, []);
  const duplicateResponse = await fetch(
    `${base}/api/followed`,
    post({ kind: 'hex', value: 'ABC123' }),
  );
  assert.equal(duplicateResponse.status, 201);
  assert.equal((await duplicateResponse.json()).id, watch.id);
  const listed = await (await fetch(`${base}/api/followed`)).json();
  assert.equal(listed.watches.length, 1);
  assert.equal(listed.watches[0].id, watch.id);
  assert.equal(listed.watches[0].phase, null);
  assert.equal(Object.hasOwn(listed.watches[0], 'phaseHistory'), false);
  assert.equal(Object.hasOwn(listed.watches[0], 'trail'), false);
  assert.equal((await request(`/api/followed/${watch.id}`)).status, 200);
  assert.deepEqual(calls, []);

  await server.followedFlights.tick();
  let detail = await (await request(`/api/followed/${watch.id}`)).json();
  assert.equal(detail.status, 'tracking');
  assert.equal(detail.phase, null);
  assert.equal(Object.hasOwn(detail, 'phaseHistory'), false);
  assert.equal(detail.trail.length, 1);
  assert.equal(detail.flight.icao24, 'abc123');
  assert.deepEqual(detail.lastKnown, { flight: detail.flight, time: detail.time });
  assert.deepEqual(
    (await (await request('/api/followed')).json()).watches[0].lastKnown,
    detail.lastKnown,
  );
  assert.equal(detail.pointCount, 1);
  assert.equal(JSON.stringify(detail).includes('provider-private'), false);
  assert.equal(Object.hasOwn(detail, 'aliases'), false);
  assert.equal((await request('/api/target?kind=hex&value=abc123')).status, 200);
  assert.equal(
    calls.length,
    1,
    'HTTP target and backend polling share the lookup cache',
  );
  clock += 16_000;
  await server.followedFlights.tick();
  detail = await (await request(`/api/followed/${watch.id}`)).json();
  assert.equal(detail.trail.length, 2);
  assert.equal(calls.length, 2);
  const persisted = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(persisted.watches[0].trail.length, 2);
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.watches[0].lastKnown, detail.lastKnown);
  const history = detail.lastKnown;
  clock += 30_000;
  detail = await (await request(`/api/followed/${watch.id}`)).json();
  assert.equal(detail.flight, null);
  assert.equal(detail.time, null);
  assert.deepEqual(detail.lastKnown, history);
  const summary = (await (await request('/api/followed')).json()).watches[0];
  assert.equal(summary.flight, null);
  assert.equal(summary.time, null);
  assert.deepEqual(summary.lastKnown, history);
  const removed = await request(`/api/followed/${watch.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removed: true });
  clock += 60_000;
  await server.followedFlights.tick();
  assert.equal(calls.length, 2);
  assert.equal((await request(`/api/followed/${watch.id}`)).status, 404);
  assert.deepEqual((await (await request('/api/followed')).json()).watches, []);
  assert.deepEqual(JSON.parse(await readFile(dataPath, 'utf8')).watches, []);
});

test('collection trails include all waiting, tracking and landed watches without extra upstream calls', async (t) => {
  let clock = TIME;
  let ground = false;
  const calls = [];
  const dataPath = await temporaryStore(t);
  const { server, request } = await start(t, {
    followedDataPath: dataPath,
    now: () => clock,
    fetchImpl: async (url) => {
      calls.push(String(url));
      const hex = String(url).includes('def456') ? 'def456' : 'abc123';
      return Response.json({
        now: clock,
        ac: [
          {
            hex,
            lat: 50,
            lon: 8,
            seen: 0,
            seen_pos: 0,
            alt_baro: ground ? 'ground' : 30000,
          },
        ],
      });
    },
  });
  await server.followedFlights.stop();
  const empty = await request('/api/followed?trails=1');
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), {
    watches: [],
    serverTime: TIME / 1000,
    retentionSeconds: 3600,
  });
  const landed = await (await request('/api/followed', post(input))).json();
  await server.followedFlights.tick();
  clock += 16_000;
  ground = true;
  await server.followedFlights.tick();
  ground = false;
  const tracking = await (
    await request('/api/followed', post({ kind: 'hex', value: 'def456' }))
  ).json();
  clock += 1000;
  await server.followedFlights.tick();
  const waiting = await (
    await request('/api/followed', post({ kind: 'hex', value: 'fed321' }))
  ).json();
  assert.equal(calls.length, 3);
  const saved = await readFile(dataPath, 'utf8');
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const stale = iterationValue;

    if (stale) clock += 30_000;
    const response = await request('/api/followed?trails=1');
    assert.equal(response.status, 200);
    const listed = await response.json();
    const summaries = await (await request('/api/followed')).json();
    assert.equal(listed.serverTime, clock / 1000);
    assert.equal(listed.retentionSeconds, 3600);
    assert.deepEqual(
      listed.watches.map((item) => item.id),
      [landed.id, tracking.id, waiting.id],
    );
    assert.deepEqual(
      listed.watches.map((item) => item.status),
      ['landed', 'tracking', 'waiting'],
    );
    assert.deepEqual(
      listed.watches.map((item) => item.trail.length),
      [2, 1, 0],
    );
    await listed.watches
      .entries()
      .reduce(async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const [index, item] = iterationValueLocal;

        assert.deepEqual(
          item,
          await (await request(`/api/followed/${item.id}`)).json(),
        );
        const { trail, ...summary } = item;
        assert.deepEqual(summaries.watches[index], summary);
        assert.equal(Object.hasOwn(summaries.watches[index], 'trail'), false);
        if (stale) assert.equal(item.flight, null);
      }, Promise.resolve());
    assert.equal(calls.length, 3);
    assert.equal(await readFile(dataPath, 'utf8'), saved);
  }, Promise.resolve());
  clock += 3_600_000;
  const retained = await (await request('/api/followed?trails=1')).json();
  assert.deepEqual(
    retained.watches.map((item) => item.id),
    [tracking.id, waiting.id],
  );
  assert.equal(calls.length, 3);
});

test('five-second followed reads neither start target polls nor spend OpenSky credits', async (t) => {
  await [
    {
      name: 'airborne keeps fifteen-second sampling',
      due: [0, 15, 30, 45, 60, 75, 90, 105, 120],
    },
    { name: 'no data keeps sixty-second sampling', due: [0, 60, 120], empty: true },
    {
      name: 'provider Retry-After keeps the full cooldown',
      due: [0, 120],
      limited: true,
    },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const scenario = iterationValue;

    await t.test(scenario.name, async (tLocal) => {
      let clock = TIME;
      const calls = [];
      const { server, request } = await start(tLocal, {
        now: () => clock,
        clientId: 'test-client',
        clientSecret: 'test-secret',
        fetchImpl: async (url) => {
          calls.push({ url: String(url), seconds: (clock - TIME) / 1000 });
          if (scenario.limited && calls.length === 1) {
            return new Response(null, {
              status: 429,
              headers: { 'Retry-After': '120' },
            });
          }
          return Response.json({
            now: clock,
            ac: scenario.empty
              ? []
              : [
                {
                  hex: 'abc123',
                  lat: 50,
                  lon: 8,
                  seen: 0,
                  seen_pos: 0,
                  alt_baro: 30000,
                },
              ],
          });
        },
      });
      // Drive only the independent scheduler manually; browser GETs must never drive it.
      await server.followedFlights.stop();
      const watch = await (await request('/api/followed', post(input))).json();
      let previous = watch;
      await Array.from(
        { length: Math.max(0, Math.ceil((125 - 0 + 1) / 5)) },
        (_, iterationIndex) => 0 + iterationIndex * 5,
      ).reduce(async (previousIterationLocal, seconds) => {
        await previousIterationLocal;

        clock = TIME + seconds * 1000;
        const before = calls.length;
        // Include a second browser and selected detail reads, even after nextPollAt is due.
        await Array.from(
          { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
          (_, iterationIndex) => 0 + iterationIndex * 1,
        ).reduce(async (previousIterationLocalLocal) => {
          await previousIterationLocalLocal;

          const collection = await request('/api/followed?trails=1');
          assert.equal(collection.status, 200);
          const listed = await collection.json();
          assert.equal(listed.serverTime, clock / 1000);
          assert.equal(listed.watches.length, 1);
          const detailResponse = await request(`/api/followed/${watch.id}`);
          assert.equal(detailResponse.status, 200);
          const detail = await detailResponse.json();
          assert.deepEqual(listed.watches[0], detail);
          ['lastPollAt', 'nextPollAt', 'updatedAt', 'trail', 'lastError'].forEach(
            (iterationValueLocal) => {
              const field = iterationValueLocal;

              assert.deepEqual(
                detail[field],
                previous[field],
                `${field} changed on a read at ${seconds}s`,
              );
            },
          );
        }, Promise.resolve());
        assert.equal(
          calls.length,
          before,
          `GETs started an upstream request at ${seconds}s`,
        );
        await server.followedFlights.tick();
        assert.deepEqual(
          calls.map((call) => call.seconds),
          scenario.due.filter((due) => due <= seconds),
        );
        previous = await (await request(`/api/followed/${watch.id}`)).json();
        if (seconds === 0) {
          assert.equal(
            previous.nextPollAt,
            TIME / 1000
              + (() => {
                if (scenario.limited) return 120;
                return scenario.empty ? 60 : 15;
              })(),
          );
        }
      }, Promise.resolve());
      assert.ok(
        calls.every((call) => call.url === 'https://api.adsb.lol/v2/hex/abc123'),
        'Only scheduled ADSB.lol target calls are allowed; no OpenSky data, history or OAuth calls',
      );
    });
  }, Promise.resolve());
});

test('deleting during a backend request never resurrects a watch', async (t) => {
  let release;
  let began;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    began = resolve;
  });
  const { server, request } = await start(t, {
    fetchImpl: async () => {
      began();
      await pending;
      return Response.json({ now: TIME, ac: [] });
    },
  });
  await server.followedFlights.stop();
  const watch = await (await request('/api/followed', post(input))).json();
  const tick = server.followedFlights.tick();
  await started;
  try {
    assert.equal(
      (await request(`/api/followed/${watch.id}`, { method: 'DELETE' })).status,
      200,
    );
  } finally {
    release();
  }
  await tick;
  assert.deepEqual((await (await request('/api/followed')).json()).watches, []);
});

test('mutation JSON validation rejects malformed, nonobject, unknown and client-state fields', async (t) => {
  const { server, request, base } = await start(t);
  await server.followedFlights.stop();
  await [
    '',
    '{',
    'null',
    '[]',
    '1',
    '"text"',
    '{}',
    JSON.stringify({ ...input, flight: {} }),
    JSON.stringify({ ...input, lastKnown: null }),
    JSON.stringify({ ...input, points: [] }),
    JSON.stringify({ ...input, trail: [] }),
    JSON.stringify({ ...input, status: 'landed' }),
    JSON.stringify({ ...input, label: null }),
    JSON.stringify({ ...input, kind: 'url' }),
    JSON.stringify({ ...input, value: 'invalid' }),
    JSON.stringify({ ...input, label: 'x'.repeat(201) }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const res = await request('/api/followed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 400, body);
  }, Promise.resolve());
  await [
    undefined,
    'text/plain',
    'application/x-www-form-urlencoded',
    'multipart/form-data',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const type = iterationValue;

    assert.equal(
      (
        await request('/api/followed', {
          method: 'POST',
          headers: type ? { 'Content-Type': type } : {},
          body: 'kind=hex&value=abc123',
        })
      ).status,
      415,
    );
  }, Promise.resolve());
  assert.equal(
    (
      await streamed(base, [
        '{"kind":"hex",',
        '"value":"abc123"',
        ',"label":"',
        'x'.repeat(2048),
        '"}',
      ])
    ).status,
    413,
  );
  const exact = JSON.stringify(input).padEnd(2048, ' ');
  assert.equal(
    (await streamed(base, [exact.slice(0, 1000), exact.slice(1000)])).status,
    201,
  );
});

test('followed routes validate identifiers, query parameters and precise method allowances', async (t) => {
  const { server, request } = await start(t);
  await server.followedFlights.stop();
  const watch = await (await request('/api/followed', post(input))).json();
  const item = `/api/followed/${watch.id}`;
  await [
    '/api/followed/',
    '/api/followed/bad',
    `/api/followed/${'z'.repeat(36)}`,
    `${item}/extra`,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const route = iterationValue;

    await ['GET', 'DELETE'].reduce(
      async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const method = iterationValueLocal;
        assert.equal((await request(route, { method })).status, 400);
      },
      Promise.resolve(),
    );
  }, Promise.resolve());
  await [
    'x=1',
    'trails',
    'trails=',
    'trails=0',
    'trails=2',
    'trails=true',
    'trails=01',
    'trails=1%20',
    'trails=1=1',
    'Trails=1',
    'trails[]=1',
    'trails=%FF',
    'trails=1&trails=1',
    'trails=1&trails=0',
    'trails=1&x=1',
    'x=1&trails=1',
    'trails=1&=',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const res = await request(`/api/followed?${query}`);
    assert.equal(res.status, 400, query);
    assert.equal((await res.json()).code, 'INVALID_INPUT');
  }, Promise.resolve());
  await ['x=1', 'trails=1', 'trails=1&trails=1'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      assert.equal((await request(`${item}?${query}`)).status, 400);
      assert.equal(
        (await request(`/api/followed?${query}`, post(input))).status,
        400,
      );
      assert.equal(
        (await request(`${item}?${query}`, { method: 'DELETE' })).status,
        400,
      );
    },
    Promise.resolve(),
  );
  assert.equal((await request('/api/followed?trails=1')).status, 200);
  assert.equal((await request(item)).status, 200);
  await [
    ['/api/followed', 'GET, POST', ['HEAD', 'PUT', 'DELETE', 'OPTIONS']],
    [item, 'GET, DELETE', ['HEAD', 'POST', 'PUT', 'OPTIONS']],
    ['/api/health', 'GET', ['HEAD', 'POST', 'DELETE']],
    ['/api/target', 'GET', ['POST', 'DELETE']],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [route, allow, methods] = iterationValue;

    await methods.reduce(async (previousIterationLocal, iterationValueLocal) => {
      await previousIterationLocal;
      const method = iterationValueLocal;

      const res = await request(route, { method });
      assert.equal(res.status, 405, `${method} ${route}`);
      assert.equal(res.headers.get('allow'), allow);
    }, Promise.resolve());
  }, Promise.resolve());
});

test('mutations reject foreign/null/malformed Origins and never grant CORS', async (t) => {
  const { server, request, base } = await start(t);
  await server.followedFlights.stop();
  const watch = await (await request('/api/followed', post(input))).json();
  await [
    'https://evil.example',
    `${base}0`,
    'null',
    'not a URL',
    'file:///tmp',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const origin = iterationValue;

    await [
      ['/api/followed', post(input)],
      [`/api/followed/${watch.id}`, { method: 'DELETE' }],
    ].reduce(async (previousIterationLocal, iterationValueLocal) => {
      await previousIterationLocal;
      const [route, options] = iterationValueLocal;

      const res = await request(route, {
        ...options,
        headers: { ...options.headers, Origin: origin },
      });
      assert.equal(res.status, 403, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }, Promise.resolve());
  }, Promise.resolve());
  assert.equal(
    (
      await request('/api/followed', {
        ...post(input),
        headers: { ...post(input).headers, Origin: base },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(`/api/followed/${watch.id}`, {
        method: 'DELETE',
        headers: { Origin: base },
      })
    ).status,
    200,
  );
});

test('storage failure returns safe 503 while health remains independent', async (t) => {
  const dataPath = await temporaryStore(t);
  await writeFile(dataPath, 'private invalid storage');
  const logs = [];
  const { request } = await start(t, {
    followedDataPath: dataPath,
    logger: { error: (...args) => logs.push(args) },
  });
  const res = await request('/api/followed');
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    code: 'FOLLOWED_STORAGE_UNAVAILABLE',
    message: 'Followed flight storage is unavailable.',
  });
  const trails = await request('/api/followed?trails=1');
  assert.equal(trails.status, 503);
  assert.deepEqual(await trails.json(), {
    code: 'FOLLOWED_STORAGE_UNAVAILABLE',
    message: 'Followed flight storage is unavailable.',
  });
  assert.equal((await request('/api/health')).status, 200);
  assert.equal(JSON.stringify(logs).includes('private invalid storage'), false);
});

test('injected service lifecycle waits for stop and sanitizes failures', async (t) => {
  let starts = 0;
  let stops = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const logs = [];
  const { server, request } = await start(t, {
    logger: { error: (...args) => logs.push(args) },
    followedService: {
      start() {
        starts += 1;
      },
      async stop() {
        stops += 1;
        await gate;
        throw new Error('private shutdown error');
      },
      async list() {
        throw new FollowedError(
          503,
          'FOLLOWED_STORAGE_UNAVAILABLE',
          'Followed flight storage is unavailable.',
          30,
        );
      },
    },
  });
  assert.equal(starts, 1);
  const res = await request('/api/followed');
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '30');
  assert.equal((await res.json()).retryAfter, 30);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  let stopped = false;
  const completed = server.followedFlightsStopped.then(() => {
    stopped = true;
  });
  await Promise.resolve();
  assert.equal(stops, 1);
  assert.equal(stopped, false);
  release();
  await completed;
  assert.equal(stopped, true);
  assert.deepEqual(logs, [['[server] Followed flight lifecycle/storage failure.']]);
});
