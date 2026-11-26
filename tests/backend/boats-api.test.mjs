import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../backend/server.mjs';
import { createBoatService, BoatError } from '../../backend/tracking/boats.mjs';
import { AisError } from '../../backend/providers/ais.mjs';

const TIME = 1_800_000_000_000;
const quiet = { error() {} };
const mmsi = '001234567';
const viewer = 'viewer_123';
const area = `viewer=${viewer}&lamin=-90&lamax=90&lomin=-180&lomax=180`;
const post = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
function fakeService(overrides = {}) {
  return {
    start() {},
    stop() {},
    browse: (input) => input,
    dropViewer() {},
    list: () => ({ watches: [] }),
    add: (input) => input,
    get: (id) => ({ id }),
    remove() {},
    ...overrides,
  };
}
async function start(t, options = {}) {
  const server = createServer({
    serveStatic: false,
    followedDataPath: undefined,
    boatDataPath: undefined,
    aisApiKey: '',
    clientId: '',
    clientSecret: '',
    now: () => TIME,
    logger: quiet,
    fetchImpl() {
      assert.fail('Unexpected external request');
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
    await Promise.all([server.boatsStopped, server.followedFlightsStopped]);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    base,
    request: (route, optionsLocal) => fetch(base + route, optionsLocal),
  };
}

test('unconfigured AIS is explicit, independent of flights, and config never exposes keys', async (t) => {
  const { request } = await start(t);
  const response = await request(`/api/boats?${area}`);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'AIS_NOT_CONFIGURED');
  assert.match(body.message, /AISSTREAM_API_KEY/);
  assert.deepEqual((await (await request('/api/config')).json()).boats, {
    configured: false,
    provider: 'AISStream',
    maxDataAgeSeconds: 180,
    targetLimit: 200,
  });
  assert.equal((await request('/api/health')).status, 200);
  const configured = await start(t, { aisApiKey: 'private-ais-secret' });
  const config = await (await configured.request('/api/config')).json();
  assert.equal(config.boats.configured, true);
  assert.doesNotMatch(JSON.stringify(config), /private-ais-secret/);
  // A configured but idle service must not initiate a provider connection.
  assert.equal((await configured.request('/api/boat-follows')).status, 200);
});

test('boat browsing strictly validates queries before calling the injected service', async (t) => {
  const calls = [];
  const { request } = await start(t, {
    boatService: fakeService({
      browse(input) {
        calls.push(input);
        return { vessels: [] };
      },
    }),
  });
  await [
    '',
    'viewer=short&mmsi=123456789',
    `viewer=${viewer}`,
    `${area}&mmsi=${mmsi}`,
    `viewer=${viewer}&mmsi=12345678`,
    `viewer=${viewer}&mmsi=1234567890`,
    `${area}&extra=1`,
    `${area}&viewer=${viewer}`,
    `${area}&q=a&q=b`,
    `${area}&lamin=0`,
    `${area}&q=${'x'.repeat(101)}`,
    `viewer=${viewer}&lamin=0`,
    `viewer=${viewer}&mmsi=${mmsi}&mmsi=${mmsi}`,
    area.replace('lamin=-90', 'lamin=-91'),
    area.replace('lamax=90', 'lamax=Infinity'),
    area.replace('lamin=-90', 'lamin=0x10'),
    area.replace('lamin=-90', 'lamin=%200'),
    area.replace('lamin=-90', 'lamin='),
    area.replace('lamin=-90', 'lamin=90'),
    area.replace('lomin=-180', 'lomin=180'),
    `${area}&q=%00`,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    assert.equal((await request(`/api/boats?${query}`)).status, 400, query);
  }, Promise.resolve());
  assert.deepEqual(calls, []);
  assert.equal((await request(`/api/boats?${area}&q=Harbor`)).status, 200);
  assert.deepEqual(calls[0], {
    viewer,
    bbox: {
      lamin: -90,
      lamax: 90,
      lomin: -180,
      lomax: 180,
    },
    q: 'Harbor',
  });
  assert.equal(
    (await request(`/api/boats?viewer=${viewer}&mmsi=${mmsi}&q=ship`)).status,
    200,
  );
  assert.deepEqual(calls[1], { viewer, mmsi, q: 'ship' });
});

test('boat methods, identifiers, query restrictions and mutation origins are precise', async (t) => {
  const calls = [];
  const { request, base } = await start(t, {
    boatService: fakeService({ dropViewer: (id) => calls.push(id) }),
  });
  await [
    ['/api/boats', 'GET', ['POST', 'DELETE', 'HEAD', 'OPTIONS']],
    ['/api/boat-follows', 'GET, POST', ['PUT', 'DELETE', 'HEAD', 'OPTIONS']],
    [`/api/boat-follows/${mmsi}`, 'GET, DELETE', ['POST', 'HEAD', 'OPTIONS']],
    [`/api/boats/viewers/${viewer}`, 'DELETE', ['GET', 'POST', 'HEAD', 'OPTIONS']],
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
  await [
    '/api/boat-follows/',
    '/api/boat-follows/123',
    `/api/boat-follows/${mmsi}/extra`,
    '/api/boats/viewers/',
    '/api/boats/viewers/bad',
    `/api/boats/viewers/${viewer}/extra`,
    '/api/boat-follows?x=1',
    `/api/boat-follows/${mmsi}?x=1`,
    `/api/boats/viewers/${viewer}?x=1`,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const route = iterationValue;

    const method = route.includes('/viewers/') ? 'DELETE' : 'GET';
    assert.equal((await request(route, { method })).status, 400, route);
  }, Promise.resolve());
  await [
    'https://evil.example',
    'null',
    'not a URL',
    'file:///tmp',
    `${base}0`,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const origin = iterationValue;

    await [
      ['/api/boat-follows', post({ mmsi })],
      [`/api/boat-follows/${mmsi}`, { method: 'DELETE' }],
      [`/api/boats/viewers/${viewer}`, { method: 'DELETE' }],
    ].reduce(async (previousIterationLocal, iterationValueLocal) => {
      await previousIterationLocal;
      const [route, options] = iterationValueLocal;

      const res = await request(route, {
        ...options,
        headers: { ...options.headers, Origin: origin },
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }, Promise.resolve());
  }, Promise.resolve());
  const removed = await request(`/api/boats/viewers/${viewer}`, {
    method: 'DELETE',
    headers: { Origin: base },
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removed: true });
  assert.deepEqual(calls, [viewer]);
  assert.equal(
    (
      await request('/api/boat-follows', {
        ...post({ mmsi }),
        headers: { 'Content-Type': 'application/json', Origin: base },
      })
    ).status,
    201,
  );
});

function streamed(base, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${base}/api/boat-follows`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.write(body.slice(0, 1000));
    req.end(body.slice(1000));
  });
}

test('saved boat JSON is bounded and rejects client state, path and unknown fields', async (t) => {
  const calls = [];
  const { request, base } = await start(t, {
    boatService: fakeService({
      add: (input) => {
        calls.push(input);
        return input;
      },
    }),
  });
  await [
    '',
    '{',
    'null',
    '[]',
    '1',
    '{}',
    JSON.stringify({ mmsi: 123456789 }),
    JSON.stringify({ mmsi: '12345678' }),
    ...['id', 'trail', 'status', 'createdAt', 'dataPath', '__proto__'].map((key) => JSON.stringify({ mmsi, [key]: 'injected' })),
    ...[null, '', 'x'.repeat(121), '\n'].map((label) => JSON.stringify({ mmsi, label })),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    assert.equal(
      (
        await request('/api/boat-follows', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
      ).status,
      400,
      body,
    );
  }, Promise.resolve());
  assert.deepEqual(calls, []);
  await [undefined, 'text/plain', 'application/x-www-form-urlencoded'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const type = iterationValue;

      assert.equal(
        (
          await request('/api/boat-follows', {
            method: 'POST',
            headers: type ? { 'Content-Type': type } : {},
            body: '{}',
          })
        ).status,
        415,
      );
    },
    Promise.resolve(),
  );
  assert.equal(
    await streamed(base, JSON.stringify({ mmsi }).padEnd(2049, ' ')),
    413,
  );
  assert.equal(
    await streamed(base, JSON.stringify({ mmsi }).padEnd(2048, ' ')),
    201,
  );
  assert.deepEqual(calls, [{ mmsi }]);
});

test('real manager shares, persists and removes MMSI identities using fake AIS without a real key', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boats-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataPath = path.join(directory, 'boats.json');
  const calls = [];
  const ais = {
    start() {
      calls.push('start');
    },
    stop() {
      calls.push('stop');
    },
    setAreas: (areas) => calls.push(['areas', areas]),
    setTargets: (ids) => calls.push(['targets', ids]),
    snapshot: () => ({ vessels: [], source: 'AISStream' }),
    subscribe: () => () => {},
    status: () => ({ configured: true, areaConnected: true, targetConnected: true }),
  };
  const service = createBoatService({
    ais,
    now: () => TIME,
    dataPath,
    logger: quiet,
  });
  const { server, request, base } = await start(t, { boatService: service });
  await service.ready;
  assert.equal(server.boats, service);
  const added = await request(
    '/api/boat-follows',
    post({ mmsi, label: 'Shared boat' }),
  );
  assert.equal(added.status, 201);
  const watch = await added.json();
  assert.equal(watch.id, mmsi);
  assert.equal(watch.createdAt, TIME / 1000);
  assert.deepEqual(watch.trail, []);
  const duplicate = await fetch(`${base}/api/boat-follows`, post({ mmsi }));
  assert.equal((await duplicate.json()).id, mmsi);
  assert.equal(
    (await (await request('/api/boat-follows')).json()).watches.length,
    1,
  );
  assert.equal(
    (await (await request(`/api/boat-follows/${mmsi}`)).json()).label,
    'Shared boat',
  );
  assert.equal(JSON.parse(await readFile(dataPath, 'utf8')).watches[0].id, mmsi);
  assert.ok(
    calls.some(
      (call) => Array.isArray(call) && call[0] === 'targets' && call[1][0] === mmsi,
    ),
  );
  const restored = createBoatService({
    ais: { ...ais, start() {}, stop() {} },
    now: () => TIME,
    dataPath,
    logger: quiet,
  });
  await restored.ready;
  assert.equal((await restored.get(mmsi)).id, mmsi);
  await restored.stop();
  const removed = await request(`/api/boat-follows/${mmsi}`, { method: 'DELETE' });
  assert.deepEqual(await removed.json(), { removed: true });
  assert.equal((await request(`/api/boat-follows/${mmsi}`)).status, 404);
  assert.deepEqual(JSON.parse(await readFile(dataPath, 'utf8')).watches, []);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await server.boatsStopped;
  assert.equal(calls.filter((call) => call === 'start').length, 1);
  assert.equal(calls.filter((call) => call === 'stop').length, 1);
});

test('typed boat/AIS errors preserve safe status and retry metadata; unknown failures are hidden', async (t) => {
  await [BoatError, AisError].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const ErrorType = iterationValue;

    const { request } = await start(t, {
      boatService: fakeService({
        browse() {
          throw new ErrorType(
            429,
            'AIS_TOO_MANY_TARGETS',
            'Too many target vessels.',
            45,
          );
        },
      }),
    });
    const res = await request(`/api/boats?${area}`);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '45');
    assert.deepEqual(await res.json(), {
      code: 'AIS_TOO_MANY_TARGETS',
      message: 'Too many target vessels.',
      retryAfter: 45,
    });
  }, Promise.resolve());
  const logs = [];
  const { request } = await start(t, {
    logger: { error: (...args) => logs.push(args) },
    boatService: fakeService({
      list() {
        throw Object.assign(new Error('private-key /private/path'), {
          status: 503,
          code: 'SECRET',
        });
      },
    }),
  });
  const res = await request('/api/boat-follows');
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), {
    code: 'INTERNAL_ERROR',
    message: 'An internal server error occurred.',
  });
  assert.doesNotMatch(JSON.stringify(logs), /private|SECRET/);
});

test('injected boat lifecycle starts once and exposes an awaited, safely logged stop', async (t) => {
  let starts = 0;
  let stops = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const logs = [];
  const { server } = await start(t, {
    logger: { error: (...args) => logs.push(args) },
    boatService: fakeService({
      start() {
        starts += 1;
      },
      async stop() {
        stops += 1;
        await gate;
        throw new Error('private shutdown details');
      },
    }),
  });
  assert.equal(starts, 1);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  let stopped = false;
  const completed = server.boatsStopped.then(() => {
    stopped = true;
  });
  await Promise.resolve();
  assert.equal(stops, 1);
  assert.equal(stopped, false);
  release();
  await completed;
  assert.equal(stopped, true);
  assert.deepEqual(logs, [['[server] Boat lifecycle/storage failure.']]);
});
