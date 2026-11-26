import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  AisError,
  BOAT_MAX_AGE_SECONDS,
  createAisClient,
} from '../../backend/providers/ais.mjs';

const MMSI = '368207620';
const OTHER = '123456789';
const BBOX = {
  lamin: 10,
  lamax: 30,
  lomin: -90,
  lomax: -70,
};
const START = Date.parse('2026-11-03T10:20:30.123Z');

function setup(options = {}) {
  let time = START;
  let next = 0;
  const jobs = new Map();
  const timers = {
    setTimeout(fn, delay) {
      assert.ok(
        Number.isFinite(delay) && delay > 0 && delay <= 2_147_483_647,
        'timer delay must fit Node’s signed int32 limit',
      );
      next += 1;
      const id = next;
      jobs.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimeout(id) {
      jobs.delete(id);
    },
  };
  const sockets = [];
  class FakeWebSocket extends EventEmitter {
    constructor(url, optionsLocal) {
      super();
      Object.assign(this, {
        url,
        options: optionsLocal,
        sent: [],
        terminated: false,
      });
      sockets.push(this);
    }

    send(data) {
      this.sent.push({ data: JSON.parse(data), at: time });
    }

    terminate() {
      this.terminated = true;
      this.emit('close');
    }

    open() {
      this.emit('open');
    }

    message(value) {
      this.emit('message', Buffer.from(JSON.stringify(value)));
    }
  }
  const logs = [];
  const client = createAisClient({
    apiKey: 'private-test-secret',
    WebSocketImpl: FakeWebSocket,
    now: () => time,
    timers,
    random: () => 0,
    logger: { warn: (message) => logs.push(message) },
    ...options,
  });
  function tick(ms) {
    const end = time + ms;
    function runNextJob() {
      const pending = [...jobs.entries()]
        .filter(([, job]) => job.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!pending) return;
      time = pending[1].at;
      jobs.delete(pending[0]);
      pending[1].fn();
      runNextJob();
    }
    runNextJob();
    time = end;
  }
  return {
    client,
    sockets,
    logs,
    tick,
    jobs,
    now: () => time,
  };
}
function report({
  type = 'PositionReport',
  mmsi = MMSI,
  timestamp = '2026-11-03 10:20:30.123456 +0000 UTC',
  body = {},
  metadata = {},
} = {}) {
  return {
    MessageType: type,
    MetaData: {
      MMSI: Number(mmsi),
      time_utc: timestamp,
      Latitude: 89,
      Longitude: 179,
      ...metadata,
    },
    Message: {
      [type]: {
        Valid: true,
        UserID: Number(mmsi),
        Latitude: 20,
        Longitude: -80,
        Sog: 12.4,
        Cog: 86.7,
        TrueHeading: 87,
        NavigationalStatus: 0,
        ...body,
      },
    },
  };
}
function active(options) {
  const fixture = setup(options);
  fixture.client.setAreas([BBOX]);
  fixture.client.start();
  fixture.sockets[0].open();
  return fixture;
}
function heartbeatActive(ping = () => {}) {
  const fixture = setup();
  fixture.client.setAreas([BBOX]);
  fixture.client.start();
  const socket = fixture.sockets[0];
  socket.pings = 0;
  socket.ping = (callback) => {
    socket.pings += 1;
    ping.call(socket, callback);
  };
  socket.open();
  return fixture;
}
const code = (status, name, retry) => (error) => error instanceof AisError
  && error.status === status
  && error.code === name
  && (retry === undefined || error.retryAfter === retry);

test('unconfigured and connecting states never return synthetic empty data', () => {
  const { client, sockets } = setup({ apiKey: '' });
  client.setAreas([BBOX]);
  client.setTargets([MMSI]);
  client.start();
  assert.equal(client.configured, false);
  assert.equal(sockets.length, 0);
  assert.throws(() => client.snapshot(), code(503, 'AIS_NOT_CONFIGURED'));
  assert.match(client.status().message, /free.*key/i);
  const configured = setup();
  assert.throws(() => configured.client.snapshot(), code(503, 'AIS_CONNECTING', 5));
  configured.client.setAreas([BBOX]);
  configured.client.start();
  assert.throws(() => configured.client.snapshot(), code(503, 'AIS_CONNECTING', 5));
  configured.sockets[0].open();
  assert.deepEqual(configured.client.snapshot().vessels, []);
});

test('only two shared sockets; immediate initial subscriptions, compression, no exposed secret', () => {
  const { client, sockets } = setup();
  client.setAreas([
    BBOX,
    BBOX,
    {
      lamin: -30,
      lamax: -10,
      lomin: 10,
      lomax: 30,
    },
  ]);
  client.setTargets([MMSI, MMSI, OTHER]);
  assert.equal(sockets.length, 0, 'filters may be set before server listening');
  client.start();
  client.start();
  assert.equal(sockets.length, 2);
  sockets.forEach((iterationValue) => {
    const socket = iterationValue;

    assert.equal(socket.url, 'wss://stream.aisstream.io/v0/stream');
    assert.equal(socket.options.perMessageDeflate, true);
    assert.equal(socket.options.maxPayload, 65536);
    assert.equal(socket.options.handshakeTimeout, 10000);
    socket.open();
    assert.equal(socket.sent.length, 1);
    assert.equal(socket.sent[0].at, START);
    assert.equal(socket.sent[0].data.APIKey, 'private-test-secret');
    assert.deepEqual(socket.sent[0].data.FilterMessageTypes, [
      'PositionReport',
      'StandardClassBPositionReport',
      'ExtendedClassBPositionReport',
      'ShipStaticData',
      'StaticDataReport',
    ]);
  });
  assert.equal(sockets[0].sent[0].data.BoundingBoxes.length, 2);
  assert.equal('FiltersShipMMSI' in sockets[0].sent[0].data, false);
  assert.deepEqual(sockets[1].sent[0].data.BoundingBoxes, [
    [
      [-90, -180],
      [90, 180],
    ],
  ]);
  assert.deepEqual(sockets[1].sent[0].data.FiltersShipMMSI, [OTHER, MMSI].sort());
  assert.equal(
    JSON.stringify(client.snapshot()).includes('private-test-secret'),
    false,
  );
  client.setTargets([]);
  assert.equal(sockets[1].terminated, true);
  assert.equal(client.status().areaConnected, true);
  client.stop();
  assert.equal(sockets[0].terminated, true);
});

test('validates every target and bbox atomically, deduplicates before the provider limit', () => {
  const { client, sockets } = active();
  [
    null,
    {},
    [{ ...BBOX, lamin: NaN }],
    [{ ...BBOX, lamax: 91 }],
    [{ ...BBOX, lomin: -181 }],
    [{ ...BBOX, lamax: 10 }],
    [{ ...BBOX, lomin: '-90' }],
  ].forEach((iterationValue) => {
    const value = iterationValue;

    assert.throws(() => client.setAreas(value), code(400, 'AIS_INVALID_BBOX'));
  });
  [null, [368207620], ['123'], [MMSI, 'ABCDEFGHI'], [' 368207620']].forEach(
    (iterationValue) => {
      const value = iterationValue;

      assert.throws(() => client.setTargets(value), code(400, 'AIS_INVALID_MMSI'));
    },
  );
  client.setTargets(Array(500).fill(MMSI));
  const ids = Array.from({ length: 200 }, (_, i) => String(100000000 + i));
  client.setTargets(ids);
  assert.throws(
    () => client.setTargets([...ids, MMSI]),
    code(429, 'AIS_TOO_MANY_TARGETS'),
  );
  sockets[1].open();
  assert.equal(sockets[1].sent[0].data.FiltersShipMMSI.length, 200);
});

test('coalesces replacements at 1.1 seconds; repeated filters never resend', () => {
  const { client, sockets, tick } = active();
  const socket = sockets[0];
  client.setAreas([{ ...BBOX, lamax: 31 }]);
  tick(300);
  client.setAreas([{ ...BBOX, lamax: 32 }]);
  client.setAreas([{ ...BBOX, lamax: 33 }]);
  tick(799);
  assert.equal(socket.sent.length, 1);
  tick(1);
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[1].at - socket.sent[0].at, 1100);
  assert.equal(socket.sent[1].data.BoundingBoxes[0][1][0], 33);
  client.setAreas([{ ...BBOX, lamax: 33 }]);
  tick(10000);
  assert.equal(socket.sent.length, 2);
  client.stop();
  client.start();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(sockets[1].sent.length, 1);
});

test('normalizes body positions, exact sentinels and class B status; listeners receive clones', () => {
  const { client, sockets } = active();
  const events = [];
  client.subscribe((value) => {
    const valueLocal = value;

    valueLocal.latitude = 0;
    valueLocal.eta = { mutated: true };
  });
  const unsubscribe = client.subscribe((value) => events.push(value));
  sockets[0].message(report());
  assert.equal(events.length, 1);
  assert.deepEqual(client.snapshot().vessels[0], {
    mmsi: MMSI,
    name: null,
    callsign: null,
    imo: null,
    shipType: null,
    destination: null,
    eta: null,
    draught: null,
    latitude: 20,
    longitude: -80,
    speed: 12.4,
    course: 86.7,
    heading: 87,
    navigationStatus: 0,
    observedAt: START / 1000,
    referenceAt: null,
    source: 'AISStream',
  });
  assert.equal(BOAT_MAX_AGE_SECONDS, 180);
  sockets[0].message(
    report({
      type: 'StandardClassBPositionReport',
      mmsi: OTHER,
      body: {
        Sog: 102.3,
        Cog: 360,
        TrueHeading: 511,
        NavigationalStatus: 7,
      },
    }),
  );
  const b = client.snapshot({ mmsi: OTHER }).vessels[0];
  assert.deepEqual(
    [b.speed, b.course, b.heading, b.navigationStatus],
    [null, null, null, null],
  );
  unsubscribe();
  sockets[0].message(
    report({ type: 'ExtendedClassBPositionReport', mmsi: '111222333' }),
  );
  assert.equal(events.length, 2);
});

test('resource bounds do not impose a 200-vessel quota on area tracking', () => {
  const { client, sockets } = active();
  const socket = sockets[0];
  Array.from(
    { length: Math.max(0, Math.ceil((20005 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach((i) => {
    socket.message(report({ mmsi: String(100000000 + i) }));
  });
  assert.equal(client.snapshot().vessels.length, 20000);
  assert.deepEqual(client.snapshot({ bbox: BBOX, mmsi: '100000000' }).vessels, []);
  assert.equal(client.snapshot({ mmsi: '100020004' }).vessels.length, 1);
});

test('static cache is bounded independently and expires after 24 hours', () => {
  const {
    client, sockets, tick, now,
  } = active();
  const socket = sockets[0];
  Array.from(
    { length: Math.max(0, Math.ceil((20001 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach((i) => {
    socket.message(
      report({
        type: 'StaticDataReport',
        mmsi: String(100000000 + i),
        body: { ReportA: { Name: 'REFERENCE' } },
      }),
    );
  });
  socket.message(report({ mmsi: '100000000' }));
  socket.message(report({ mmsi: '100020000' }));
  assert.equal(client.snapshot({ mmsi: '100000000' }).vessels[0].name, null);
  assert.equal(client.snapshot({ mmsi: '100020000' }).vessels[0].name, 'REFERENCE');
  tick(86400000);
  socket.message(
    report({ mmsi: '100020000', timestamp: new Date(now()).toISOString() }),
  );
  const vessel = client.snapshot().vessels[0];
  assert.equal(vessel.name, null);
  assert.equal(vessel.referenceAt, null);
});

test('class B ShipType, metadata text, calendar validation, and sparse arrays', () => {
  const { client, sockets } = active();
  const socket = sockets[0];
  socket.message(report({ metadata: { ShipName: 'META NAME@@' } }));
  assert.equal(client.snapshot().vessels[0].name, 'META NAME');
  socket.message(
    report({
      type: 'StaticDataReport',
      body: { ReportB: { ShipType: 37, CallSign: 'CALL', Valid: true } },
    }),
  );
  assert.equal(client.snapshot().vessels[0].shipType, 37);
  assert.throws(() => client.setTargets(Array(1)), code(400, 'AIS_INVALID_MMSI'));
  assert.throws(() => client.setAreas(Array(1)), code(400, 'AIS_INVALID_BBOX'));
  const invalidDate = active({ now: () => Date.parse('2026-03-01T10:20:30.123Z') });
  invalidDate.sockets[0].message(report({ timestamp: '2026-02-29T10:20:30.123Z' }));
  assert.deepEqual(invalidDate.client.snapshot().vessels, []);
});

test('out-of-order and duplicate positions do not regress telemetry or notify watchers', () => {
  const {
    client, sockets, tick, now,
  } = active();
  const events = [];
  client.subscribe((value) => events.push(value));
  const socket = sockets[0];
  socket.message(report());
  socket.message(report({ body: { Latitude: 21 } }));
  socket.message(
    report({ timestamp: '2026-11-03T10:20:29.123Z', body: { Latitude: 22 } }),
  );
  assert.equal(events.length, 1);
  assert.equal(client.snapshot().vessels[0].latitude, 20);
  tick(1000);
  socket.message(
    report({ timestamp: new Date(now()).toISOString(), body: { Latitude: 23 } }),
  );
  assert.equal(events.length, 2);
  assert.equal(client.snapshot().vessels[0].latitude, 23);
});

test('rejects missing, stale, future or invalid provider timestamps; never uses metadata coordinates', () => {
  const { client, sockets } = active();
  const send = (options) => sockets[0].message(report(options));
  [
    null,
    '',
    'garbage',
    '10:20:30',
    '2026-11-03T10:17:30.123Z',
    '2026-11-03T10:20:36.123Z',
    1793701230,
  ].forEach((iterationValue) => {
    const timestamp = iterationValue;
    send({ timestamp });
  });
  send({ metadata: { time_utc: undefined } });
  [
    { Latitude: undefined },
    { Longitude: undefined },
    { Latitude: 91 },
    { Longitude: -181 },
    { Latitude: '20' },
    { Latitude: null },
    { Valid: false },
    { UserID: 123456789 },
  ].forEach((iterationValue) => {
    const body = iterationValue;
    send({ body });
  });
  send({ metadata: { MMSI: '123' } });
  assert.deepEqual(client.snapshot().vessels, []);
  send({ timestamp: '2026-11-03T10:20:30.123456Z' });
  assert.equal(client.snapshot().vessels[0].observedAt, START / 1000);
  assert.equal(client.snapshot().vessels[0].latitude, 20);
});

test('static references enrich snapshots without movement events or refreshing observed time', () => {
  const {
    client, sockets, tick, now,
  } = active();
  const events = [];
  client.subscribe((vessel) => events.push(vessel));
  sockets[0].message(report());
  tick(1000);
  sockets[0].message(
    report({
      type: 'ShipStaticData',
      timestamp: new Date(now()).toISOString(),
      body: {
        Name: '  TEST VESSEL@@@@',
        CallSign: 'CALL@@@',
        Destination: '<PORT>',
        ImoNumber: 1234567,
        Type: 70,
        MaximumStaticDraught: 6.2,
        Eta: {
          Month: 11,
          Day: 5,
          Hour: 12,
          Minute: 30,
        },
        Latitude: 22,
        Longitude: -82,
      },
    }),
  );
  const vessel = client.snapshot({ q: '<port>', bbox: BBOX }).vessels[0];
  assert.equal(events.length, 1);
  assert.equal(vessel.name, 'TEST VESSEL');
  assert.equal(vessel.callsign, 'CALL');
  assert.equal(vessel.imo, '1234567');
  assert.equal(vessel.shipType, 70);
  assert.equal(vessel.draught, 6.2);
  assert.deepEqual(vessel.eta, {
    month: 11,
    day: 5,
    hour: 12,
    minute: 30,
  });
  assert.equal(vessel.observedAt, START / 1000);
  assert.equal(vessel.referenceAt, now() / 1000);
  assert.equal(vessel.latitude, 20);
  vessel.eta.day = 30;
  assert.equal(client.snapshot().vessels[0].eta.day, 5);
  tick(179000);
  sockets[0].message(
    report({
      type: 'ShipStaticData',
      timestamp: new Date(now()).toISOString(),
      body: { Name: 'NEW NAME' },
    }),
  );
  assert.deepEqual(client.snapshot().vessels, []);
  assert.equal(events.length, 1);
  sockets[0].message(report({ timestamp: new Date(now()).toISOString() }));
  assert.equal(client.snapshot().vessels[0].name, 'NEW NAME');
});

test('class B static reports merge A/B, reject bad text and invalid static identities', () => {
  const { client, sockets } = active();
  const socket = sockets[0];
  socket.message(
    report({ type: 'StaticDataReport', body: { ReportA: { Name: 'BOAT@@' } } }),
  );
  socket.message(
    report({
      type: 'StaticDataReport',
      body: { ReportB: { CallSign: 'RADIO', Type: 36 } },
    }),
  );
  assert.deepEqual(
    client.snapshot().vessels,
    [],
    'references alone never create boats',
  );
  socket.message(report());
  assert.equal(client.snapshot({ q: 'radio' }).vessels[0].name, 'BOAT');
  assert.equal(client.snapshot().vessels[0].shipType, 36);
  socket.message(
    report({
      type: 'StaticDataReport',
      body: { Valid: false, ReportA: { Name: 'BAD' } },
    }),
  );
  socket.message(
    report({
      type: 'StaticDataReport',
      body: { UserID: Number(OTHER), ReportA: { Name: 'BAD' } },
    }),
  );
  assert.equal(client.snapshot().vessels[0].name, 'BOAT');
  socket.message(
    report({
      type: 'StaticDataReport',
      body: {
        ReportA: { Name: 'BAD\nNAME' },
        ReportB: { CallSign: 'X'.repeat(121) },
      },
    }),
  );
  assert.equal(client.snapshot().vessels[0].name, null);
  assert.equal(client.snapshot().vessels[0].callsign, null);
});

test('one stream failure clears only its telemetry; newest available source wins', () => {
  const {
    client, sockets, tick, now,
  } = active();
  client.setTargets([MMSI, OTHER]);
  const [area, target] = sockets;
  target.open();
  area.message(report());
  tick(1000);
  target.message(
    report({ timestamp: new Date(now()).toISOString(), body: { Latitude: 21 } }),
  );
  target.message(
    report({
      mmsi: OTHER,
      timestamp: new Date(now()).toISOString(),
      body: { Latitude: -40 },
    }),
  );
  assert.equal(client.snapshot({ mmsi: MMSI }).vessels[0].latitude, 21);
  target.emit('error', new Error('private-test-secret provider body'));
  assert.equal(client.status().targetConnected, false);
  assert.equal(client.snapshot({ mmsi: MMSI }).vessels[0].latitude, 20);
  assert.equal(
    client.snapshot().vessels.some((v) => v.mmsi === OTHER),
    false,
  );
  area.emit('close', 1006, 'private-test-secret');
  assert.throws(() => client.snapshot(), code(503, 'AIS_CONNECTING', 5));
  tick(1000);
  assert.equal(sockets.length, 4);
  sockets[2].open();
  assert.deepEqual(client.snapshot().vessels, []);
  client.stop();
});

test('sanitizes provider errors, honors Retry-After, and uses bounded exponential backoff', () => {
  const {
    client, sockets, tick, logs,
  } = active();
  sockets[0].message(report());
  sockets[0].message({ Error: 'private-test-secret malicious provider body' });
  assert.throws(() => client.snapshot(), code(503, 'AIS_CONNECTING', 5));
  assert.equal(sockets[0].terminated, true);
  tick(999);
  assert.equal(sockets.length, 1);
  tick(1);
  sockets[1].emit(
    'unexpected-response',
    {},
    { headers: { 'retry-after': '10' }, resume() {} },
  );
  tick(9999);
  assert.equal(sockets.length, 2);
  tick(1);
  assert.equal(sockets.length, 3);
  sockets[2].emit('error', new Error('secret'));
  tick(3999);
  assert.equal(sockets.length, 3);
  tick(1);
  assert.equal(sockets.length, 4);
  Array.from(
    { length: Math.max(0, Math.ceil((8 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).forEach(() => {
    sockets.at(-1).emit('close');
    const count = sockets.length;
    tick(60000);
    assert.equal(sockets.length, count + 1);
  });
  assert.equal(
    JSON.stringify({ logs, status: client.status() }).includes(
      'private-test-secret',
    ),
    false,
  );
  client.stop();
  tick(120000);
  assert.equal(client.status().areaConnected, false);
});

test('invalid and unsafe Retry-After deadlines fall back to 60 seconds without an early reconnect', () => {
  [
    '1e308',
    1e308,
    '1e309',
    Infinity,
    Number.MAX_SAFE_INTEGER / 1000,
    'invalid',
    -1,
    '',
    null,
  ].forEach((iterationValue) => {
    const value = iterationValue;

    const {
      client, sockets, tick, jobs, now,
    } = active();
    sockets[0].emit(
      'unexpected-response',
      {},
      { headers: { 'retry-after': value }, resume() {} },
    );
    assert.equal(jobs.size, 1);
    assert.equal([...jobs.values()][0].at - now(), 60000);
    tick(59999);
    assert.equal(sockets.length, 1, `must not retry early for ${String(value)}`);
    tick(1);
    assert.equal(sockets.length, 2);
    client.stop();
  });
});

test('long Retry-After cooldowns use bounded chunks and reconnect only at the actual deadline', () => {
  const maxDelay = 2_147_483_647;
  const seconds = 5_000_000;
  [String(seconds), new Date(START + seconds * 1000).toUTCString()].forEach(
    (iterationValue) => {
      const value = iterationValue;

      const {
        client, sockets, tick, jobs, now,
      } = active();
      const deadline = value === String(seconds) ? START + seconds * 1000 : Date.parse(value);
      sockets[0].emit(
        'unexpected-response',
        {},
        { headers: { 'retry-after': value }, resume() {} },
      );
      Array.from(
        { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
        (_, iterationIndex) => 0 + iterationIndex * 1,
      ).forEach(() => {
        assert.equal(jobs.size, 1);
        assert.equal([...jobs.values()][0].at - now(), maxDelay);
        tick(maxDelay);
        assert.equal(
          sockets.length,
          1,
          'a completed chunk must not reconnect before the deadline',
        );
      });
      assert.equal([...jobs.values()][0].at, deadline);
      tick(deadline - now() - 1);
      assert.equal(sockets.length, 1);
      tick(1);
      assert.equal(now(), deadline);
      assert.equal(sockets.length, 2);
      assert.equal(jobs.size, 0);
      client.stop();
    },
  );
});

test('long Retry-After chunk timers remain cancellable on stop or unused subscriptions', () => {
  ['stop', 'unused'].forEach((iterationValue) => {
    const mode = iterationValue;

    const {
      client, sockets, tick, jobs,
    } = active();
    sockets[0].emit(
      'unexpected-response',
      {},
      { headers: { 'retry-after': '5000000' }, resume() {} },
    );
    tick(2_147_483_647);
    assert.equal(sockets.length, 1);
    assert.equal(jobs.size, 1);
    if (mode === 'stop') client.stop();
    else client.setAreas([]);
    assert.equal(jobs.size, 0);
    tick(5_000_000_000);
    assert.equal(sockets.length, 1);
  });
});

test('Retry-After HTTP date and pending reconnect cancellation', () => {
  const {
    client, sockets, tick, now,
  } = active();
  sockets[0].emit(
    'unexpected-response',
    {},
    {
      headers: { 'retry-after': new Date(now() + 30000).toUTCString() },
      resume() {},
    },
  );
  tick(29000);
  assert.equal(sockets.length, 1);
  tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].emit('close');
  client.setAreas([]);
  tick(120000);
  assert.equal(sockets.length, 2);
  assert.throws(() => client.snapshot(), code(503, 'AIS_CONNECTING', 5));
});

test('compression warning is explicit; malformed, oversized and unknown frames cannot invent boats', () => {
  const { client, sockets } = active();
  const socket = sockets[0];
  socket.message({
    MessageType: 'SubscriptionConfirmation',
    Message: { CompressionEnabled: false },
  });
  assert.match(client.status().message, /compression.*not negotiated.*bandwidth/i);
  assert.equal(client.status().areaConnected, true);
  socket.emit('message', Buffer.from('not json'));
  socket.emit('message', Buffer.alloc(65537, 32));
  socket.message(null);
  socket.message(report({ type: 'UnknownMessage' }));
  socket.message({ MetaData: { MMSI: Number(MMSI), Latitude: 20, Longitude: -80 } });
  assert.deepEqual(client.snapshot().vessels, []);
  socket.message(report({ body: { NavigationalStatus: 15 } }));
  assert.equal(client.snapshot().vessels[0].navigationStatus, null);
  socket.message({
    MessageType: 'SubscriptionConfirmation',
    Message: { CompressionEnabled: true },
  });
  assert.doesNotMatch(client.status().message, /not negotiated/);
});

test('healthy targets cannot mask an unopened, failed, or nonintersecting area subscription', () => {
  const { client, sockets } = setup();
  client.setAreas([BBOX]);
  client.setTargets([MMSI]);
  client.start();
  const [area, target] = sockets;
  target.open();
  target.message(report());
  assert.equal(
    client.snapshot().vessels.length,
    1,
    'unscoped union remains available',
  );
  assert.equal(client.snapshot({ mmsi: MMSI }).vessels.length, 1);
  assert.throws(
    () => client.snapshot({ bbox: BBOX }),
    code(503, 'AIS_CONNECTING', 5),
  );
  assert.throws(
    () => client.snapshot({ bbox: BBOX, mmsi: MMSI }),
    code(503, 'AIS_CONNECTING', 5),
  );
  area.open();
  assert.equal(client.snapshot({ bbox: BBOX }).vessels.length, 1);
  const elsewhere = {
    lamin: -30,
    lamax: -10,
    lomin: 10,
    lomax: 30,
  };
  assert.throws(
    () => client.snapshot({ bbox: elsewhere }),
    code(503, 'AIS_CONNECTING', 5),
  );
  area.emit('close');
  assert.throws(
    () => client.snapshot({ bbox: BBOX }),
    (error) => code(503, 'AIS_CONNECTING', 5)(error)
      && /area subscription/i.test(error.message),
  );
  assert.equal(client.snapshot({ mmsi: MMSI }).vessels.length, 1);
  client.stop();
});

test('healthy area cannot mask an unopened or unrelated target subscription for global MMSI queries', () => {
  const { client, sockets, tick } = active();
  client.setTargets([MMSI]);
  assert.throws(
    () => client.snapshot({ mmsi: MMSI }),
    (error) => code(503, 'AIS_CONNECTING', 5)(error)
      && /target subscription/i.test(error.message),
  );
  assert.deepEqual(client.snapshot({ bbox: BBOX }).vessels, []);
  sockets[1].open();
  assert.deepEqual(
    client.snapshot({ mmsi: MMSI }).vessels,
    [],
    'connected selected target can truthfully be empty',
  );
  assert.throws(
    () => client.snapshot({ mmsi: OTHER }),
    code(503, 'AIS_CONNECTING', 5),
  );
  sockets[0].message(report({ mmsi: OTHER }));
  assert.equal(
    client.snapshot({ mmsi: OTHER }).vessels.length,
    1,
    'fresh exact area observation may satisfy lookup',
  );
  client.setTargets([]);
  assert.throws(
    () => client.snapshot({ mmsi: MMSI }),
    code(503, 'AIS_CONNECTING', 5),
  );
  assert.equal(client.snapshot({ mmsi: OTHER }).vessels.length, 1);
  tick(180000);
  assert.throws(
    () => client.snapshot({ mmsi: OTHER }),
    code(503, 'AIS_CONNECTING', 5),
  );
  client.stop();
});

test('ping/pong keeps quiet subscriptions healthy without resending subscriptions', () => {
  const {
    client, sockets, tick, jobs,
  } = heartbeatActive(
    function testCallback(callback) {
      this.emit('pong');
      callback();
    },
  );
  const socket = sockets[0];
  tick(29999);
  assert.equal(socket.pings, 0);
  tick(1);
  assert.equal(socket.pings, 1);
  tick(270000);
  assert.equal(socket.pings, 10);
  assert.equal(sockets.length, 1);
  assert.equal(client.status().areaConnected, true);
  assert.deepEqual(client.snapshot({ bbox: BBOX }).vessels, []);
  assert.equal(
    socket.sent.length,
    1,
    'pings are control frames, not subscription updates',
  );
  assert.equal(jobs.size, 1, 'each pong clears its deadline');
  client.stop();
  assert.equal(jobs.size, 0);
});

test('missing pong clears only failed telemetry and reconnects even if AIS messages keep arriving', () => {
  let oldPingCallback;
  const {
    client, sockets, tick, now, jobs,
  } = heartbeatActive((callback) => {
    oldPingCallback = callback;
  });
  const area = sockets[0];
  client.setTargets([OTHER]);
  const target = sockets[1];
  target.open();
  area.message(report());
  target.message(report({ mmsi: OTHER }));
  tick(30000);
  assert.equal(area.pings, 1);
  area.message(report({ timestamp: new Date(now()).toISOString() }));
  tick(9999);
  assert.equal(client.status().areaConnected, true);
  tick(1);
  assert.equal(area.terminated, true);
  assert.equal(client.status().areaConnected, false);
  assert.equal(client.status().targetConnected, true);
  assert.deepEqual(
    client.snapshot().vessels.map((v) => v.mmsi),
    [OTHER],
  );
  assert.throws(
    () => client.snapshot({ bbox: BBOX }),
    code(503, 'AIS_CONNECTING', 5),
  );
  assert.match(client.status().message, /heartbeat timed out/i);
  assert.equal(jobs.size, 1, 'only the reconnect timer survives');
  tick(999);
  assert.equal(sockets.length, 2);
  tick(1);
  assert.equal(sockets.length, 3);
  const replacement = sockets[2];
  replacement.ping = () => {};
  replacement.open();
  assert.deepEqual(
    client.snapshot({ bbox: BBOX }).vessels.map((v) => v.mmsi),
    [OTHER],
  );
  tick(30000);
  area.emit('pong');
  area.emit('open');
  area.emit('close');
  area.message(report({ timestamp: new Date(now()).toISOString() }));
  oldPingCallback(new Error('private-test-secret obsolete ping error'));
  assert.equal(client.status().areaConnected, true);
  tick(10000);
  assert.equal(
    replacement.terminated,
    true,
    'obsolete pong must not cancel the replacement deadline',
  );
  assert.equal(client.status().areaConnected, false);
  client.stop();
  assert.equal(jobs.size, 0);
});

test('ping throws and callback failures are sanitized and enter backoff', () => {
  ['throw', 'callback'].forEach((iterationValue) => {
    const mode = iterationValue;

    const {
      client, sockets, tick, jobs, logs,
    } = heartbeatActive((callback) => {
      const error = new Error('private-test-secret original ping diagnostics');
      if (mode === 'throw') throw error;
      callback(error);
    });
    tick(30000);
    assert.equal(sockets[0].terminated, true);
    assert.equal(client.status().areaConnected, false);
    assert.match(client.status().message, /heartbeat failed/i);
    assert.equal(
      JSON.stringify({ logs, status: client.status() }).includes(
        'private-test-secret',
      ),
      false,
    );
    assert.equal(jobs.size, 1);
    tick(999);
    assert.equal(sockets.length, 1);
    tick(1);
    assert.equal(sockets.length, 2);
    client.stop();
    assert.equal(jobs.size, 0);
  });
});

test('stop and unused subscriptions cancel heartbeat and pending pong timers', () => {
  [0, 30000].forEach((iterationValue) => {
    const delay = iterationValue;

    ['stop', 'unused'].forEach((iterationValueLocal) => {
      const mode = iterationValueLocal;

      const {
        client, sockets, tick, jobs,
      } = heartbeatActive();
      const socket = sockets[0];
      tick(delay);
      assert.equal(jobs.size, delay ? 2 : 1);
      if (mode === 'stop') client.stop();
      else client.setAreas([]);
      assert.equal(socket.terminated, true);
      assert.equal(jobs.size, 0);
      socket.emit('pong');
      socket.emit('open');
      socket.emit('error', new Error('obsolete'));
      socket.emit('close');
      tick(120000);
      assert.equal(sockets.length, 1);
      assert.equal(jobs.size, 0);
      assert.equal(client.status().areaConnected, false);
    });
  });
});

test('local snapshot filters and stale pruning do not send provider requests', () => {
  const { client, sockets, tick } = active();
  const socket = sockets[0];
  socket.message(report());
  assert.equal(client.snapshot({ q: MMSI.slice(0, 5) }).vessels.length, 1);
  assert.deepEqual(client.snapshot({ bbox: BBOX, mmsi: OTHER }).vessels, []);
  assert.deepEqual(client.snapshot({ q: 'missing' }).vessels, []);
  assert.deepEqual(client.snapshot({ bbox: { ...BBOX, lamin: 22 } }).vessels, []);
  assert.throws(
    () => client.snapshot({ bbox: { ...BBOX, lomax: Infinity } }),
    code(400, 'AIS_INVALID_BBOX'),
  );
  assert.throws(
    () => client.snapshot({ mmsi: 368207620 }),
    code(400, 'AIS_INVALID_MMSI'),
  );
  assert.throws(() => client.snapshot({ q: '\n' }), code(400, 'AIS_INVALID_QUERY'));
  tick(180000);
  assert.deepEqual(client.snapshot().vessels, []);
  assert.equal(socket.sent.length, 1);
});
