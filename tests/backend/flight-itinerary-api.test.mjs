import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../backend/server.mjs';

const TIME = Date.parse('2026-11-04T12:00:00Z');
const DATE = '2026-11-04';
const ROUTE = `/api/flight-itinerary?flight=BA117&date=${DATE}`;
const SOURCE_URL = 'https://www.flightstats.com/v2/flight-tracker/BA/117?year=2026&month=11&date=4';
const RESOLVER_URL = 'https://api.adsbdb.com/v0/callsign/BAW117';
const EMPTY_STORE = '{"version":1,"watches":[]}\n';
const OPTIONS = { timeout: 10_000 };

// Retain the real component prefixes, nesting, labels and explicit time zones
// used by flight-itinerary.test.mjs, without requiring scripts or live HTML.
const div = (cls, content) => `<div class="${cls}-sc-example-0 hash">${content}</div>`;
const helper = (value) => div('text-helper__TextHelper', value);
function card(code, name, direction, label, time) {
  return div(
    'ticket__TicketCard',
    div(
      'ticket__InfoSection',
      div(
        'ticket__AirportCodeLabel',
        `<a class="ticket__AirportLink-sc-example-0">${code}</a>`,
      )
        + helper(`${code} city`)
        + helper(name),
    )
      + div(
        'ticket__InfoSection',
        helper(`Flight ${direction} Times`) + helper('04-Nov-2026'),
      )
      + div(
        'ticket__TimeGroupContainer',
        div(
          'ticket__InfoSection',
          helper('Scheduled')
            + helper(
              direction === 'Departure'
                ? '08:20<span> GMT</span>'
                : '11:20<span> EST</span>',
            ),
        ) + div('ticket__InfoSection', helper(label) + helper(time)),
      ),
  );
}
const FIXTURE = `<!DOCTYPE html><html><body>${div(
  'ticket__TicketContainer',
  div(
    'ticket__Header',
    div(
      'ticket__FlightNumberContainer',
      helper('BA 117') + helper('British Airways'),
    ) + div('ticket__StatusContainer', helper('Departed') + helper('On time')),
  )
    + div(
      'ticket__TicketContent',
      card(
        'LHR',
        'London Heathrow Airport',
        'Departure',
        'Actual',
        '08:19<span> GMT</span>',
      )
        + card(
          'JFK',
          'New York John F. Kennedy International Airport',
          'Arrival',
          'Estimated',
          '10:29<span> EST</span>',
        ),
    ),
)}<script>private_marker={positions:[{latitude:12.345678,longitude:98.765432}]};</script></body></html>`;
const htmlResponse = (html = FIXTURE, init = {}) => new Response(html, {
  ...init,
  headers: { 'Content-Type': 'text/html', ...init.headers },
});

async function start(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'flight-itinerary-api-'));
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
    publicDir: path.join(directory, 'no-public-assets'),
    leafletDir: path.join(directory, 'no-leaflet-assets'),
    clientId: undefined,
    clientSecret: undefined,
    aisApiKey: '',
    followedDataPath,
    boatDataPath,
    now: () => TIME,
    timeoutMs: 1000,
    logger: { error() {} },
    fetchImpl() {
      assert.fail(
        'Unexpected upstream request (including token or position requests)',
      );
    },
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await Promise.all([server.boats.ready, server.followedFlights.ready]);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    close,
    followedDataPath,
    boatDataPath,
    request: (route = ROUTE, init = {}) => fetch(base + route, {
      ...init,
      signal: AbortSignal.timeout(3000),
    }),
  };
}

async function jsonBody(response) {
  assert.match(response.headers.get('content-type'), /^application\/json\b/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const raw = await response.text();
  assert.doesNotMatch(
    raw,
    /private_marker|12\.345678|98\.765432|<script|ticket__|"(?:positions|latitude|longitude|lat|lon|route|watches)"/,
  );
  return JSON.parse(raw);
}
function assertPublicRequest(url, init) {
  assert.equal(String(url), SOURCE_URL);
  assert.equal(init.method ?? 'GET', 'GET');
  assert.equal(init.redirect, 'manual');
  assert.deepEqual(init.headers, { Accept: 'text/html' });
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.signal.aborted, false);
  assert.equal(init.body, undefined);
}
function expected(query = 'BA117') {
  return {
    query,
    flightNumber: 'BA117',
    date: DATE,
    source: 'FlightStats',
    sourceUrl: SOURCE_URL,
    retrievedAt: TIME / 1000,
    referenceData: true,
    available: true,
    itinerary: {
      origin: { iata: 'LHR', name: 'London Heathrow Airport' },
      destination: {
        iata: 'JFK',
        name: 'New York John F. Kennedy International Airport',
      },
      departure: { scheduled: '08:20 GMT', estimated: null, actual: '08:19 GMT' },
      arrival: { scheduled: '11:20 EST', estimated: '10:29 EST', actual: null },
      status: 'Departed On time',
      registration: null,
      aircraftType: null,
    },
    message:
      'Public FlightStats reference itinerary; not a live position. Times are displayed as published.',
  };
}
async function assertError(response, status, code, message, retryAfter) {
  assert.equal(response.status, status);
  assert.equal(
    response.headers.get('retry-after'),
    retryAfter === undefined ? null : String(retryAfter),
  );
  assert.deepEqual(await jsonBody(response), {
    code,
    message,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  });
}

test(
  'API-only key-free itinerary preserves display times, coalesces and caches without changing saved state',
  OPTIONS,
  async (t) => {
    let calls = 0;
    let release;
    let started;
    const upstreamStarted = new Promise((resolve) => {
      started = resolve;
    });
    const upstreamRelease = new Promise((resolve) => {
      release = resolve;
    });
    t.after(() => release());
    const {
      request, close, followedDataPath, boatDataPath,
    } = await start(t, {
      fetchImpl: async (url, init) => {
        calls += 1;
        assertPublicRequest(url, init);
        started();
        await upstreamRelease;
        return htmlResponse();
      },
    });
    const config = await (await request('/api/config')).json();
    assert.equal(config.boats.configured, false);
    const flights = await (await request('/api/followed?trails=1')).json();
    const boats = await (await request('/api/boat-follows')).json();
    assert.deepEqual(flights.watches, []);
    assert.deepEqual(boats.watches, []);
    const pending = [
      request(),
      request(),
      request('/api/flight-itinerary?date=2026-11-04&flight=%20ba%20117%20'),
    ];
    await upstreamStarted;
    // Keep the public response in flight while the local HTTP requests arrive.
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    assert.equal(calls, 1);
    release();
    await (
      await Promise.all(pending)
    ).reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const response = iterationValue;

      assert.equal(response.status, 200);
      assert.deepEqual(await jsonBody(response), expected());
    }, Promise.resolve());
    assert.deepEqual(await jsonBody(await request()), expected());
    assert.equal(calls, 1);
    assert.deepEqual(await (await request('/api/config')).json(), config);
    assert.deepEqual(
      await (await request('/api/followed?trails=1')).json(),
      flights,
    );
    assert.deepEqual(await (await request('/api/boat-follows')).json(), boats);
    await assertError(await request('/'), 404, 'NOT_FOUND', 'File not found.');
    await close();
    await [followedDataPath, boatDataPath].reduce(
      async (previousIteration, iterationValue) => {
        await previousIteration;
        const file = iterationValue;
        assert.equal(await readFile(file, 'utf8'), EMPTY_STORE);
      },
      Promise.resolve(),
    );
    assert.equal(calls, 1, 'No token, live-position, or background requests');
  },
);

function resolverResponse(extra = {}) {
  return Response.json({
    response: {
      flightroute: {
        callsign: 'BAW117',
        callsign_icao: 'BAW117',
        callsign_iata: 'BA117',
        airline: null,
        origin: { iata_code: 'CDG', name: 'Not the itinerary origin' },
        destination: { iata_code: 'LAX', name: 'Not the itinerary destination' },
        ...extra,
      },
    },
  });
}

test(
  'operational callsign uses exact ADSBDB identity then the resolved public flight, not its recorded route',
  OPTIONS,
  async (t) => {
    const calls = [];
    const { request } = await start(t, {
      fetchImpl: async (url, init) => {
        calls.push(String(url));
        if (String(url) === RESOLVER_URL) {
          assert.equal(init.method, 'GET');
          assert.ok(init.signal instanceof AbortSignal);
          return resolverResponse();
        }
        assertPublicRequest(url, init);
        return htmlResponse();
      },
    });
    const route = `/api/flight-itinerary?flight=baw117&date=${DATE}`;
    await Array.from(
      { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
      (_, iterationIndex) => 0 + iterationIndex * 1,
    ).reduce(async (previousIteration) => {
      await previousIteration;

      const response = await request(route);
      assert.equal(response.status, 200);
      assert.deepEqual(await jsonBody(response), expected('BAW117'));
    }, Promise.resolve());
    assert.deepEqual(calls, [RESOLVER_URL, SOURCE_URL]);
  },
);

test(
  'unresolved callsigns have no guessed public flight number or source URL',
  OPTIONS,
  async (t) => {
    await ['unknown', 'no-public-number', 'wrong-identity'].reduce(
      async (previousIteration, iterationValue) => {
        await previousIteration;
        const mode = iterationValue;

        await t.test(mode, async (tLocal) => {
          let calls = 0;
          const { request } = await start(tLocal, {
            fetchImpl: async (url, init) => {
              calls += 1;
              assert.equal(String(url), RESOLVER_URL);
              assert.equal(init.method, 'GET');
              if (mode === 'unknown') return Response.json({ response: 'unknown callsign' });
              return resolverResponse(
                mode === 'no-public-number'
                  ? { callsign_iata: null }
                  : {
                    callsign: 'BAW118',
                    callsign_icao: 'BAW118',
                    callsign_iata: 'BA118',
                  },
              );
            },
          });
          const response = await request(
            `/api/flight-itinerary?flight=BAW117&date=${DATE}`,
          );
          if (mode === 'wrong-identity') {
            await assertError(
              response,
              503,
              'SOURCE_UNAVAILABLE',
              'Flight itinerary source or callsign resolver is unavailable.',
            );
          } else {
            assert.equal(response.status, 200);
            assert.deepEqual(await jsonBody(response), {
              query: 'BAW117',
              flightNumber: null,
              date: DATE,
              source: 'FlightStats',
              sourceUrl: null,
              retrievedAt: TIME / 1000,
              referenceData: true,
              available: false,
              itinerary: null,
              message:
                'Enter a public flight number; this operational callsign could not be resolved.',
            });
          }
          assert.equal(calls, 1);
        });
      },
      Promise.resolve(),
    );
  },
);

test(
  'HTTP rejects missing, unknown, duplicate and malformed parameters before upstream I/O',
  OPTIONS,
  async (t) => {
    const { request } = await start(t);
    await [
      '',
      '?flight=BA117',
      `?date=${DATE}`,
      `?Flight=BA117&date=${DATE}`,
      `?flight=BA117&Date=${DATE}`,
      `?flight=BA117&date=${DATE}&extra=1`,
      `?flight=BA117&flight=BA117&date=${DATE}`,
      `?flight=&flight=BA117&date=${DATE}`,
      `?flight=BA117&date=${DATE}&date=${DATE}`,
      '?flight=BA117&flight=BA118',
      `?date=${DATE}&date=${DATE}`,
      `?flight=BA117&date=${DATE}&url=https://evil.example/`,
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      await assertError(
        await request(`/api/flight-itinerary${query}`),
        400,
        'INVALID_INPUT',
        'Provide one flight number and one date only.',
      );
    }, Promise.resolve());
    await [
      '',
      'https://evil.example/',
      '//127.0.0.1/',
      'BA117/../1',
      '<BA117>',
      'BA12345',
      'BAW',
      'BA117?url=x',
      '\0',
      'ＢＡ117',
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const flight = iterationValue;

      await assertError(
        await request(
          `/api/flight-itinerary?flight=${encodeURIComponent(flight)}&date=${DATE}`,
        ),
        400,
        'INVALID_FLIGHT',
        'Enter a public flight number or ICAO operational callsign.',
      );
    }, Promise.resolve());
    await [
      '',
      '2026-02-29',
      '2026-11-31',
      '2026-13-01',
      '0000-01-01',
      '2026-1-04',
      '2026-11-04T00:00:00Z',
      'https://evil.example/',
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const date = iterationValue;

      await assertError(
        await request(
          `/api/flight-itinerary?flight=BA117&date=${encodeURIComponent(date)}`,
        ),
        400,
        'INVALID_DATE',
        'Enter a real calendar date in YYYY-MM-DD format.',
      );
    }, Promise.resolve());
  },
);

test(
  'only GET is allowed and rejected methods never perform a lookup or mutation',
  OPTIONS,
  async (t) => {
    const { request } = await start(t);
    await ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'].reduce(
      async (previousIteration, iterationValue) => {
        await previousIteration;
        const method = iterationValue;

        const response = await request(ROUTE, { method });
        assert.equal(response.headers.get('allow'), 'GET');
        if (method === 'HEAD') {
          assert.equal(response.status, 405);
          assert.equal(await response.text(), '');
        } else {
          await assertError(
            response,
            405,
            'METHOD_NOT_ALLOWED',
            'Method not allowed.',
          );
        }
      },
      Promise.resolve(),
    );
  },
);

test(
  '403/429 propagate safe source errors, Retry-After and cooldown without another public GET',
  OPTIONS,
  async (t) => {
    await [
      [403, {}, 60],
      [429, { 'Retry-After': '120' }, 120],
      [429, { 'Retry-After': new Date(TIME + 90_000).toUTCString() }, 90],
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const [status, headers, seconds] = iterationValue;

      await t.test(`${status} ${seconds}s`, async (tLocal) => {
        let calls = 0;
        const { request } = await start(tLocal, {
          fetchImpl: async (url, init) => {
            calls += 1;
            assertPublicRequest(url, init);
            return htmlResponse(FIXTURE, { status, headers });
          },
        });
        await assertError(
          await request(),
          503,
          'SOURCE_HTTP',
          `FlightStats returned HTTP ${status}.`,
          seconds,
        );
        const response = await request();
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('retry-after'), String(seconds));
        const body = await jsonBody(response);
        assert.equal(body.code, 'COOLDOWN');
        assert.equal(body.retryAfter, seconds);
        assert.deepEqual(Object.keys(body).sort(), [
          'code',
          'message',
          'retryAfter',
        ]);
        assert.equal(calls, 1);
      });
    }, Promise.resolve());
  },
);

test(
  'unresponsive public fetch has a bounded HTTP deadline even if it ignores abort',
  OPTIONS,
  async (t) => {
    let signal;
    let calls = 0;
    const { request } = await start(t, {
      timeoutMs: 80,
      fetchImpl: (url, init) => {
        calls += 1;
        assertPublicRequest(url, init);
        signal = init.signal;
        return new Promise(() => {});
      },
    });
    const started = performance.now();
    await assertError(
      await request(),
      504,
      'TIMEOUT',
      'Flight itinerary lookup deadline exceeded.',
    );
    assert.ok(performance.now() - started < 2000);
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);
  },
);

test(
  'changed public HTML fails explicitly rather than inventing an itinerary',
  OPTIONS,
  async (t) => {
    await [
      '<html>Just a moment... Enable JavaScript and cookies</html>',
      FIXTURE.replaceAll('ticket__TicketCard', 'changed'),
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const html = iterationValue;

      await t.test(
        html.includes('changed') ? 'layout' : 'challenge',
        async (tLocal) => {
          const { request } = await start(tLocal, {
            fetchImpl: async (url, init) => {
              assertPublicRequest(url, init);
              return htmlResponse(html);
            },
          });
          const response = await request();
          assert.equal(response.status, 502);
          const body = await jsonBody(response);
          assert.equal(body.code, 'LAYOUT_CHANGED');
          assert.equal(typeof body.message, 'string');
          assert.deepEqual(Object.keys(body).sort(), ['code', 'message']);
        },
      );
    }, Promise.resolve());
  },
);

test(
  'wrong flight, wrong departure date and unavailable historical dates never borrow another itinerary',
  OPTIONS,
  async (t) => {
    await [
      ['flight identity', FIXTURE.replace('BA 117', 'BA 118'), DATE],
      ['departure date only', FIXTURE.replace('04-Nov-2026', '03-Nov-2026'), DATE],
      ['all dates', FIXTURE.replaceAll('04-Nov-2026', '03-Nov-2026'), DATE],
      ['historical date', FIXTURE, '2020-01-01'],
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const [name, html, date] = iterationValue;

      await t.test(name, async (tLocal) => {
        let calls = 0;
        const sourceUrl = date === DATE
          ? SOURCE_URL
          : 'https://www.flightstats.com/v2/flight-tracker/BA/117?year=2020&month=1&date=1';
        const { request } = await start(tLocal, {
          fetchImpl: async (url, init) => {
            calls += 1;
            assert.equal(String(url), sourceUrl);
            assert.equal(init.redirect, 'manual');
            return htmlResponse(html);
          },
        });
        await Array.from(
          { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
          (_, iterationIndex) => 0 + iterationIndex * 1,
        ).reduce(async (previousIterationLocal) => {
          await previousIterationLocal;

          const response = await request(
            `/api/flight-itinerary?flight=BA117&date=${date}`,
          );
          assert.equal(response.status, 200);
          assert.deepEqual(await jsonBody(response), {
            ...expected(),
            date,
            sourceUrl,
            available: false,
            itinerary: null,
            message:
              'No matching public FlightStats itinerary was found for this flight and date.',
          });
        }, Promise.resolve());
        assert.equal(
          calls,
          1,
          'No unrelated-date fallback and negative result is cached',
        );
      });
    }, Promise.resolve());
  },
);

test(
  'public redirects cannot turn the trusted source URL into an input-controlled SSRF request',
  OPTIONS,
  async (t) => {
    await [
      'https://evil.example/private',
      'http://127.0.0.1/private',
      'https://www.flightstats.com/v2/flight-tracker/BA/118?year=2026&month=11&date=4',
      'https://www.flightstats.com/v2/flight-tracker/BA/117?year=2026&month=11&date=3',
    ].reduce(async (previousIteration, iterationValue) => {
      await previousIteration;
      const location = iterationValue;

      await t.test(location, async (tLocal) => {
        let calls = 0;
        const { request } = await start(tLocal, {
          fetchImpl: async (url, init) => {
            calls += 1;
            assertPublicRequest(url, init);
            return new Response(null, {
              status: 302,
              headers: { Location: location },
            });
          },
        });
        await assertError(
          await request(),
          502,
          'UNSAFE_REDIRECT',
          'FlightStats redirected outside the allowed public page.',
        );
        assert.equal(calls, 1);
      });
    }, Promise.resolve());
  },
);
