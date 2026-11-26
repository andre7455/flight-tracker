import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../backend/server.mjs';

const MMSI = '636026627';
const SOURCE_URL = `https://www.vesselfinder.com/vessels/details/${MMSI}`;
const ROUTE = `/api/boat-voyage?mmsi=${MMSI}`;
const TIME = 1_800_000_000_000;
const EMPTY_STORE = '{"version":1,"watches":[]}\n';
const COORDINATES = {
  lat: 12.345678,
  lon: 98.765432,
  latitude: 23.456789,
  longitude: 87.654321,
};

// Static parser-compatible public-page excerpt; coordinates and unrelated HTML
// deliberately exercise the HTTP boundary's metadata-only response contract.
function fixture(mmsi = MMSI) {
  return `
<div class="vi__r1 vi__sbt">
  <div class="vilabel">Destination</div>
  <a class="_npNa" href="/ports/CNTXG002">Tianjin Xingang, China</a>
  <div class="_value"><span>ETA: Nov 6, 05:00</span><span>(in 2 days)</span></div>
</div></div>
<div class="vi__r1 vi__stp">
  <div class="vilabel">Last Port</div>
  <a class="_npNa" href="/ports/SGSIN001"><b>Singapore, Singapore</b></a>
  <div class="_value">ATD: Oct 27, 20:45 UTC <span>(8 days ago)</span></div>
</div></div>
<div id="djson" data-json='${JSON.stringify({ mmsi, lrpd: '3 days ago ', ...COORDINATES })}'></div>
<script>private_page_marker = "not voyage metadata";</script>`;
}
const htmlResponse = (html = fixture(), init = {}) => new Response(html, {
  headers: { 'Content-Type': 'text/html' },
  ...init,
});

async function start(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boat-voyage-api-'));
  const followedDataPath = path.join(directory, 'followed.json');
  const boatDataPath = path.join(directory, 'boats.json');
  let server;
  async function close() {
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
    await Promise.all([server?.boatsStopped, server?.followedFlightsStopped]);
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await Promise.all(
    [followedDataPath, boatDataPath].map((file) => writeFile(file, EMPTY_STORE)),
  );
  server = createServer({
    serveStatic: false,
    clientId: '',
    clientSecret: '',
    aisApiKey: '',
    followedDataPath,
    boatDataPath,
    now: () => TIME,
    logger: { error() {} },
    fetchImpl() {
      assert.fail('Unexpected upstream request');
    },
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await Promise.all([server.boats.ready, server.followedFlights.ready]);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    close,
    followedDataPath,
    boatDataPath,
    request: (route = ROUTE, init = undefined) => fetch(base + route, init),
  };
}

async function jsonBody(response) {
  assert.match(response.headers.get('content-type'), /^application\/json\b/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const raw = await response.text();
  assert.doesNotMatch(
    raw,
    /<\/?(?:html|div|a|b|span|script)\b|data-json|private_page_marker/i,
  );
  Object.values(COORDINATES).forEach((iterationValue) => {
    const value = iterationValue;
    assert.ok(!raw.includes(String(value)), 'No source coordinate value leaks');
  });
  return JSON.parse(raw);
}

function expectedVoyage() {
  return {
    mmsi: MMSI,
    source: 'VesselFinder',
    sourceUrl: SOURCE_URL,
    retrievedAt: TIME / 1000,
    referenceData: true,
    available: true,
    voyage: {
      destination: 'Tianjin Xingang, China',
      estimatedArrival: 'Nov 6, 05:00',
      lastPort: 'Singapore, Singapore',
      lastDeparture: 'Oct 27, 20:45 UTC',
      lastArrival: null,
      positionReceived: '3 days ago',
    },
    message:
      'Public voyage reference only: ETA is estimated, not an actual arrival; last port is not a confirmed voyage origin. Dates retain source display and may omit year or timezone.',
  };
}

function assertPublicRequest(url, init) {
  assert.equal(String(url), SOURCE_URL);
  assert.equal(init.method ?? 'GET', 'GET');
  assert.equal(init.redirect, 'manual');
  assert.deepEqual(init.headers, {
    Accept: 'text/html',
    'User-Agent': 'WaypointFlightTracker/1.0 (public voyage reference)',
  });
  assert.ok(init.signal instanceof AbortSignal);
}

test('key-free HTTP voyage metadata preserves source strings, caches one public GET, and never changes saved state or AIS configuration', async (t) => {
  let calls = 0;
  const {
    request, close, followedDataPath, boatDataPath,
  } = await start(t, {
    fetchImpl: async (url, init) => {
      calls += 1;
      assertPublicRequest(url, init);
      return htmlResponse();
    },
  });
  const configBefore = await jsonBody(await request('/api/config'));
  assert.equal(configBefore.boats.configured, false);
  const boatsBefore = await jsonBody(await request('/api/boat-follows'));
  const flightsBefore = await jsonBody(await request('/api/followed?trails=1'));
  assert.deepEqual(boatsBefore.watches, []);
  assert.deepEqual(flightsBefore.watches, []);
  await Array.from(
    { length: Math.max(0, Math.ceil((3 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration) => {
    await previousIteration;

    const response = await request(ROUTE, {
      headers: { Authorization: 'Bearer browser-secret' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await jsonBody(response), expectedVoyage());
  }, Promise.resolve());
  assert.equal(calls, 1);
  assert.deepEqual(await jsonBody(await request('/api/config')), configBefore);
  assert.deepEqual(await jsonBody(await request('/api/boat-follows')), boatsBefore);
  assert.deepEqual(
    await jsonBody(await request('/api/followed?trails=1')),
    flightsBefore,
  );
  const positions = await request(`/api/boats?viewer=voyage_test&mmsi=${MMSI}`);
  assert.equal(positions.status, 503);
  assert.equal((await jsonBody(positions)).code, 'AIS_NOT_CONFIGURED');
  await close();
  await [followedDataPath, boatDataPath].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const file = iterationValue;
      assert.equal(await readFile(file, 'utf8'), EMPTY_STORE);
    },
    Promise.resolve(),
  );
  assert.equal(calls, 1);
});

test('HTTP rejects missing, duplicate, unknown and malformed MMSI queries without upstream requests', async (t) => {
  let calls = 0;
  const { request } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      return htmlResponse();
    },
  });
  await [
    '',
    '?',
    '?imo=9811000',
    `?mmsi=${MMSI}&extra=1`,
    `?mmsi=${MMSI}&mmsi=${MMSI}`,
    `?mmsi=&mmsi=${MMSI}`,
    '?MMSI=636026627',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const query = iterationValue;

    const response = await request(`/api/boat-voyage${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await jsonBody(response), {
      code: 'INVALID_INPUT',
      message: 'Provide one mmsi parameter only.',
    });
  }, Promise.resolve());
  await [
    '',
    '63602662',
    '6360266270',
    '63602662x',
    '9811000',
    ' 636026627',
    '636026627 ',
    '636026627\n',
    '+636026627',
    '6360266.7',
    'https://evil.example',
    '６３６０２６６２７',
    '\0',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const value = iterationValue;

    const response = await request(
      `/api/boat-voyage?mmsi=${encodeURIComponent(value)}`,
    );
    assert.equal(response.status, 400, JSON.stringify(value));
    assert.deepEqual(await jsonBody(response), {
      code: 'INVALID_MMSI',
      message: 'Provide exactly one nine-digit MMSI string.',
    });
  }, Promise.resolve());
  assert.equal(calls, 0);
});

test('HTTP POST voyage lookup is 405 with Allow GET and never reaches upstream', async (t) => {
  let calls = 0;
  const { request } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      return htmlResponse();
    },
  });
  const response = await request(ROUTE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mmsi: MMSI }),
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
  assert.deepEqual(await jsonBody(response), {
    code: 'METHOD_NOT_ALLOWED',
    message: 'Method not allowed.',
  });
  assert.equal(calls, 0);
});

test('public 403/429 become safe HTTP rate-limit errors with Retry-After and shared cooldown, not invented voyage payloads', async (t) => {
  await [
    [403, {}, 60],
    [429, { 'Retry-After': '120' }, 120],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [status, headers, seconds] = iterationValue;

    await t.test(`upstream ${status}`, async (tLocal) => {
      let clock = TIME;
      let calls = 0;
      const { request } = await start(tLocal, {
        now: () => clock,
        fetchImpl: async (url, init) => {
          calls += 1;
          assertPublicRequest(url, init);
          return htmlResponse(fixture(), { status, headers });
        },
      });
      async function limited(route, retryAfter) {
        const response = await request(route);
        assert.equal(response.status, 429);
        assert.equal(response.headers.get('retry-after'), String(retryAfter));
        assert.deepEqual(await jsonBody(response), {
          code: 'BOAT_VOYAGE_RATE_LIMITED',
          message: 'Voyage lookup is temporarily rate limited. Please retry later.',
          retryAfter,
        });
      }
      await limited(ROUTE, seconds);
      clock += 1000;
      await limited(ROUTE, seconds - 1);
      await limited('/api/boat-voyage?mmsi=123456789', seconds - 1);
      assert.equal(calls, 1);
      clock += (seconds - 1) * 1000;
      await limited(ROUTE, seconds);
      assert.equal(calls, 2);
    });
  }, Promise.resolve());
});

test('HTTP verifies source MMSI identity before exposing any voyage metadata', async (t) => {
  await [
    fixture('123456789'),
    fixture().replace('id="djson"', 'id="unverified"'),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const html = iterationValue;

    await t.test(
      html.includes('unverified') ? 'missing identity' : 'mismatched identity',
      async (tLocal) => {
        let calls = 0;
        const { request } = await start(tLocal, {
          fetchImpl: async (url, init) => {
            calls += 1;
            assertPublicRequest(url, init);
            return htmlResponse(html);
          },
        });
        const response = await request();
        assert.equal(response.status, 502);
        assert.deepEqual(await jsonBody(response), {
          code: 'INVALID_BOAT_VOYAGE_RESPONSE',
          message:
            'VesselFinder returned an unrecognized page or mismatched vessel identity.',
        });
        assert.equal(calls, 1);
      },
    );
  }, Promise.resolve());
});

test('HTTP missing public voyage is an explicit null reference, never parsed from the error page', async (t) => {
  let calls = 0;
  const { request } = await start(t, {
    fetchImpl: async () => {
      calls += 1;
      return htmlResponse(fixture(), { status: 404 });
    },
  });
  await Array.from(
    { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration) => {
    await previousIteration;

    const response = await request();
    assert.equal(response.status, 200);
    assert.deepEqual(await jsonBody(response), {
      mmsi: MMSI,
      source: 'VesselFinder',
      sourceUrl: SOURCE_URL,
      retrievedAt: TIME / 1000,
      referenceData: true,
      available: false,
      voyage: null,
      message: 'Public voyage information is not available for this MMSI.',
    });
  }, Promise.resolve());
  assert.equal(calls, 1);
});

test('HTTP public-source failures are sanitized errors rather than fabricated voyage metadata', async (t) => {
  await ['http', 'network'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const failure = iterationValue;

    await t.test(failure, async (tLocal) => {
      let calls = 0;
      const { request } = await start(tLocal, {
        fetchImpl: async () => {
          calls += 1;
          if (failure === 'network') throw new Error('private-upstream-secret /private/path');
          return htmlResponse(fixture(), { status: 500 });
        },
      });
      const response = await request();
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('retry-after'), null);
      assert.deepEqual(await jsonBody(response), {
        code: 'BOAT_VOYAGE_UNAVAILABLE',
        message: 'VesselFinder voyage lookup is temporarily unavailable.',
      });
      assert.equal(calls, 1);
    });
  }, Promise.resolve());
});
