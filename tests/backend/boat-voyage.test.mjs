import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BoatVoyageError,
  createBoatVoyageLookup,
} from '../../backend/providers/boat-voyage.mjs';

const MMSI = '636026627';
const URL = 'https://www.vesselfinder.com/vessels/details/';
// Static excerpts of the ordinary public IMO 9811000 page, fetched Nov 4, 2026.
// Unneeded djson properties (including all coordinate properties) are omitted.
const fixture = (mmsi = MMSI) => `
<div class="vi__r1 vi__sbt">
  <div class="vilabel">Destination</div>
  <a class="_npNa" href="/ports/CNTXG002">Tianjin Xingang, China</a>
  <div class="_value"><span class="_mcol12ext">ETA: Nov 6, 05:00</span>
    <span class="_arrTde">(in 2 days)</span></div>
</div></div>
<div class="vi__r1 vi__stp">
  <div class="vilabel">Last Port</div>
  <a class="_npNa" href="/ports/SGSIN001">Singapore, Singapore</a>
  <div class="_value">ATD: Oct 27, 20:45 UTC <span class="_arrTde">(8 days ago)</span></div>
</div></div>
<div id="djson" data-json='{ "v":true,"lrpd":"3 days ago ","lrpc":1,"sar":false,"mmsi":${mmsi},"ship_type":71,"no_pc":"No port calls detected"}'></div>`;
const response = (html = fixture(), init = {}) => new Response(html, { headers: { 'content-type': 'text/html' }, ...init });
const status = (expected) => (error) => (
  error instanceof BoatVoyageError && error.status === expected
);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('exact envelope, genuine page fields, display dates, no token or extra metadata', async () => {
  let calls = 0;
  const lookup = createBoatVoyageLookup({
    now: () => 1700000000000,
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(url, URL + MMSI);
      assert.equal(init.redirect, 'manual');
      assert.deepEqual(init.headers, {
        Accept: 'text/html',
        'User-Agent': 'WaypointFlightTracker/1.0 (public voyage reference)',
      });
      return response();
    },
  });
  const result = await lookup(MMSI);
  assert.deepEqual(result, {
    mmsi: MMSI,
    source: 'VesselFinder',
    sourceUrl: URL + MMSI,
    retrievedAt: 1700000000,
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
  });
  result.voyage.destination = 'mutated';
  assert.equal((await lookup(MMSI)).voyage.destination, 'Tianjin Xingang, China');
  assert.equal(calls, 1);
});

test('missing values remain null; only explicitly exposed last-port ATA is an arrival', async () => {
  const html = fixture()
    .replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, '')
    .replace('ETA: Nov 6, 05:00', 'ATA: Nov 6, 05:00')
    .replace('ATD: Oct 27, 20:45 UTC', 'ATA: Oct 27, 20:45 UTC')
    .replace('"lrpd":"3 days ago ",', '');
  const result = await createBoatVoyageLookup({
    fetchImpl: async () => response(html),
  })(MMSI);
  assert.deepEqual(result.voyage, {
    destination: null,
    estimatedArrival: null,
    lastPort: null,
    lastDeparture: null,
    lastArrival: 'Oct 27, 20:45 UTC',
    positionReceived: null,
  });
  const empty = html.replace('ATA: Oct 27, 20:45 UTC', '—');
  const unavailable = await createBoatVoyageLookup({
    fetchImpl: async () => response(empty),
  })(MMSI);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.voyage, null);
});

test('HTML entities yield plain strings, never double decode or interpret encoded markup', async () => {
  const html = fixture()
    .replace(
      'Tianjin Xingang, China',
      'A &amp; B &lt;img src=x onerror=alert(1)&gt; &#x1F6A2; &quot;C&quot; &#39;D&#39; &amp;lt;',
    )
    .replace('Singapore, Singapore', '<b>Singapore</b>&nbsp;Port');
  const result = await createBoatVoyageLookup({
    fetchImpl: async () => response(html),
  })(MMSI);
  assert.equal(
    result.voyage.destination,
    'A & B <img src=x onerror=alert(1)> 🚢 "C" \'D\' &lt;',
  );
  assert.equal(result.voyage.lastPort, 'Singapore Port');
});

test('invalid MMSI rejected before fetching; identity and layout failures are errors, not empty guesses', async () => {
  let calls = 0;
  const lookup = createBoatVoyageLookup({
    fetchImpl: async () => {
      calls += 1;
      return response();
    },
  });
  await [
    null,
    {},
    636026627,
    '9811000',
    '636026627\n',
    ' 636026627',
    'https://evil.test',
    '63602662x',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;
    await assert.rejects(lookup(input), status(400));
  }, Promise.resolve());
  assert.equal(calls, 0);
  await [
    fixture('123456789'),
    fixture().replace('"mmsi":636026627,', ''),
    fixture().replace('"v":true', '"v":oops'),
    fixture().replace('Destination', 'Voyage destination'),
    '<html>Vessel not found</html>',
    fixture().replace('id="djson"', 'id="other"'),
    fixture() + fixture(),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const html = iterationValue;

    await assert.rejects(
      createBoatVoyageLookup({ fetchImpl: async () => response(html) })(MMSI),
      status(502),
    );
  }, Promise.resolve());
});

test('404 and 410 return exact unavailable envelope and do not parse error-page metadata', async () => {
  await [404, 410].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const code = iterationValue;

    const result = await createBoatVoyageLookup({
      now: () => 1000,
      fetchImpl: async () => response(fixture('123456789'), { status: code }),
    })(MMSI);
    assert.deepEqual(result, {
      mmsi: MMSI,
      source: 'VesselFinder',
      sourceUrl: URL + MMSI,
      retrievedAt: 1,
      referenceData: true,
      available: false,
      voyage: null,
      message: 'Public voyage information is not available for this MMSI.',
    });
  }, Promise.resolve());
});

test('positive and negative cache TTL, cloned results, and bounded LRU of 200 entries', async () => {
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const negative = iterationValue;

    let clock = 1000;
    let calls = 0;
    const lookup = createBoatVoyageLookup({
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return negative ? response('', { status: 404 }) : response();
      },
    });
    const first = await lookup(MMSI);
    clock += (negative ? 60_000 : 900_000) - 1;
    assert.deepEqual(await lookup(MMSI), first);
    assert.equal(calls, 1);
    clock += 1;
    await lookup(MMSI);
    assert.equal(calls, 2);
  }, Promise.resolve());
  let clock = 1000;
  let calls = 0;
  const key = (n) => String(100000000 + n);
  const lookup = createBoatVoyageLookup({
    now: () => clock,
    fetchImpl: async (url) => {
      calls += 1;
      return response(fixture(url.split('/').at(-1)));
    },
  });
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, n) => {
    await previousIteration;

    await lookup(key(n));
    clock += 1000;
  }, Promise.resolve());
  await lookup(key(0));
  await lookup(key(200));
  clock += 1000;
  await lookup(key(0));
  assert.equal(calls, 201);
  await lookup(key(1));
  assert.equal(calls, 202);
});

test('same-MMSI inflight coalescing, global one request/sec and two active maximum', async () => {
  let clock = 1000;
  let calls = 0;
  const gates = [deferred(), deferred()];
  const lookup = createBoatVoyageLookup({
    now: () => clock,
    fetchImpl: () => {
      calls += 1;
      return gates[calls - 1].promise;
    },
  });
  const first = lookup(MMSI);
  const same = lookup(MMSI);
  await assert.rejects(lookup('123456789'), status(429));
  clock += 1000;
  const second = lookup('123456789');
  clock += 1000;
  await assert.rejects(lookup('123456788'), status(429));
  assert.equal(calls, 2);
  gates[0].resolve(response());
  gates[1].resolve(response(fixture('123456789')));
  const a = await first;
  const b = await same;
  assert.deepEqual(a, b);
  a.voyage.destination = 'changed';
  assert.equal(b.voyage.destination, 'Tianjin Xingang, China');
  await second;
});

test('403/429 cooldown at least 60 seconds, honors Retry-After seconds/date, permits fresh cache', async () => {
  await [403, 429].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const code = iterationValue;

    await [
      ['1', 60],
      ['120', 120],
      ['garbage', 60],
      [new Date(182000).toUTCString(), 180],
    ].reduce(async (previousIterationLocal, iterationValueLocal) => {
      await previousIterationLocal;
      const [header, seconds] = iterationValueLocal;

      let clock = 1000;
      let calls = 0;
      const lookup = createBoatVoyageLookup({
        now: () => clock,
        fetchImpl: async () => {
          calls += 1;
          return calls === 1
            ? response()
            : response('', { status: code, headers: { 'Retry-After': header } });
        },
      });
      await lookup(MMSI);
      clock += 1000;
      await assert.rejects(
        lookup('123456789'),
        (error) => status(429)(error) && error.retryAfter === seconds,
      );
      assert.equal((await lookup(MMSI)).available, true);
      clock += seconds * 1000 - 1;
      await assert.rejects(lookup('123456788'), status(429));
      assert.equal(calls, 2);
      clock += 1;
      await assert.rejects(lookup('123456788'), status(429));
      assert.equal(calls, 3);
    }, Promise.resolve());
  }, Promise.resolve());
});

test('other failures impose 15-second cooldown with no automatic retry, leak, or stale fallback', async () => {
  await [
    () => {
      throw Error('private secret');
    },
    () => response('private secret', { status: 500 }),
    () => response('layout changed'),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const make = iterationValue;

    let clock = 1000;
    let calls = 0;
    const lookup = createBoatVoyageLookup({
      now: () => clock,
      fetchImpl: () => {
        calls += 1;
        return make();
      },
    });
    await assert.rejects(
      lookup(MMSI),
      (error) => status(502)(error) && !error.message.includes('private'),
    );
    clock += 14999;
    await assert.rejects(lookup('123456789'), status(429));
    assert.equal(calls, 1);
    clock += 1;
    await assert.rejects(lookup(MMSI), status(502));
    assert.equal(calls, 2);
  }, Promise.resolve());
});

test('manual same-host redirects, canonical verified URL, max two hops and strict URL allowlist', async () => {
  await [1, 2].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const hops = iterationValue;

    let clock = 1000;
    let calls = 0;
    const lookup = createBoatVoyageLookup({
      now: () => clock,
      fetchImpl: async (url, init) => {
        assert.equal(init.redirect, 'manual');
        calls += 1;
        clock += 1000;
        return calls <= hops
          ? new Response(null, {
            status: 302,
            headers: {
              location: calls === 1 ? '/vessels/details/9811000' : `${URL}9811001`,
            },
          })
          : response();
      },
    });
    assert.equal(
      (await lookup(MMSI)).sourceUrl,
      URL + (hops === 1 ? '9811000' : '9811001'),
    );
    assert.equal(calls, hops + 1);
  }, Promise.resolve());
  await [
    'https://evil.test/vessels/details/9811000',
    '//www.vesselfinder.com/vessels/details/9811000',
    'http://www.vesselfinder.com/vessels/details/9811000',
    'https://u:p@www.vesselfinder.com/vessels/details/9811000',
    'https://www.vesselfinder.com:443/vessels/details/9811000',
    '/vessels/details/9811000?x=1',
    '/vessels/details/9811000#',
    '/vessels/details/../9811000',
    '/vessels/details/123',
    '/ports/SGSIN001',
    '/vessels/details/9811000\n',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const location = iterationValue;

    let calls = 0;
    await assert.rejects(
      createBoatVoyageLookup({
        fetchImpl: async () => {
          calls += 1;
          return { status: 302, headers: new Map([['location', location]]) };
        },
      })(MMSI),
      status(502),
    );
    assert.equal(calls, 1);
  }, Promise.resolve());
  let clock = 1000;
  let calls = 0;
  await assert.rejects(
    createBoatVoyageLookup({
      now: () => clock,
      fetchImpl: async () => {
        clock += 1000;
        calls += 1;
        return new Response(null, {
          status: 301,
          headers: { location: '/vessels/details/9811000' },
        });
      },
    })(MMSI),
    status(502),
  );
  assert.equal(calls, 3);
  await assert.rejects(
    createBoatVoyageLookup({
      fetchImpl: async () => ({
        status: 200,
        redirected: true,
        url: `${URL}9811000`,
      }),
    })(MMSI),
    status(502),
  );
});

test('deadline covers ignored abort, stalled body and redirect pacing; late completion cannot populate cache', async () => {
  await ['fetch', 'body', 'redirect'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const phase = iterationValue;

      let signal;
      let calls = 0;
      let clock = 1000;
      const gate = deferred();
      const lookup = createBoatVoyageLookup({
        now: () => clock,
        timeoutMs: 20,
        fetchImpl: (_, init) => {
          calls += 1;
          signal = init.signal;
          if (phase === 'fetch') return gate.promise;
          if (phase === 'redirect') {
            return new Response(null, {
              status: 302,
              headers: { location: '/vessels/details/9811000' },
            });
          }
          return new Response(new ReadableStream({ pull: () => gate.promise }));
        },
      });
      await assert.rejects(lookup(MMSI), status(504));
      assert.equal(signal.aborted, true);
      gate.resolve(response());
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      clock += 14999;
      await assert.rejects(lookup(MMSI), status(429));
      assert.equal(calls, 1);
    },
    Promise.resolve(),
  );
});

test('512 KiB byte bound enforced for content length, chunked bodies, UTF-8, and exact boundary', async () => {
  await [
    () => response(fixture(), {
      headers: { 'content-length': String(512 * 1024 + 1) },
    }),
    () => response('x'.repeat(512 * 1024 + 1)),
    () => response('🚢'.repeat(140000)),
    () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(300000));
          controller.enqueue(new Uint8Array(300000));
          controller.close();
        },
      }),
    ),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const make = iterationValue;

    await assert.rejects(
      createBoatVoyageLookup({ fetchImpl: async () => make() })(MMSI),
      status(502),
    );
  }, Promise.resolve());
  const html = fixture();
  const exact = html + ' '.repeat(512 * 1024 - Buffer.byteLength(html));
  assert.equal(
    (await createBoatVoyageLookup({ fetchImpl: async () => response(exact) })(MMSI))
      .available,
    true,
  );
});
