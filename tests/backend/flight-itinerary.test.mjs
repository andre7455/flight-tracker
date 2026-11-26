import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFlightItineraryLookup,
  FlightItineraryError,
} from '../../backend/providers/flight-itinerary.mjs';

// Reduced from the HTTP-200 FlightStats BA117 HTML checked with Node on
// 2026-11-04. Stable component class prefixes, labels and nesting are retained;
// page scripts, advertisements and positional data are intentionally excluded.
const div = (cls, content) => `<div class="${cls}-sc-example-0 hash">${content}</div>`;
const helper = (value) => div('text-helper__TextHelper', value);
function card(code, name, direction, secondLabel, secondTime) {
  return div(
    'ticket__TicketCard',
    div(
      'ticket__InfoSection',
      div(
        'ticket__AirportCodeLabel',
        `<a class="ticket__AirportLink-sc-example-0" href="https://www.flightstats.com/v2/airport-conditions/${code}">${code}</a>`,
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
                ? '08:20<span class="ticket__TimeSuffix-sc-example-0"> GMT</span>'
                : '11:20<span class="ticket__TimeSuffix-sc-example-0"> EST</span>',
            ),
        ) + div('ticket__InfoSection', helper(secondLabel) + helper(secondTime)),
      ),
  );
}
const fixture = `<!DOCTYPE html><html><body>${div(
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
)}</body></html>`;
function calendar({
  flight = 'BA/117',
  day = '05',
  origin = 'LHR',
  destination = 'JFK',
} = {}) {
  return `<a class="past-upcoming-flights__LinkTableRow-sc-example-0" href="/v2/flight-tracker/${flight}?year=2026&amp;month=11&amp;date=${day}&amp;flightId=1418132369">${div(
    'past-upcoming-flights__TimeGroupContainer',
    helper('08:20<span> GMT</span>'),
  )}${div('past-upcoming-flights__Airport', helper(origin) + helper('London'))}${div(
    'past-upcoming-flights__PlaneWrapper',
    '<div></div>',
  )}${div(
    'past-upcoming-flights__Airport',
    helper(destination) + helper('New York'),
  )}${div('past-upcoming-flights__TimeGroupContainer', helper('11:20<span> EST</span>'))}</a>`;
}
const input = { flight: 'BA117', date: '2026-11-04' };
function setup(fetchImpl = async () => new Response(fixture), options = {}) {
  let clock = 1800000000000;
  const now = () => clock;
  return {
    lookup: createFlightItineraryLookup({ fetchImpl, now, ...options }),
    advance: (ms) => {
      clock += ms;
    },
    now,
  };
}
const rejectsCode = (promise, code) => assert.rejects(
  promise,
  (error) => error instanceof FlightItineraryError && error.code === code,
);

test('normalizes flight, retains exact envelope and published display times', async () => {
  let request;
  const { lookup } = setup(async (url, options) => {
    request = { url, options };
    return new Response(fixture);
  });
  const result = await lookup({ ...input, flight: ' ba 117 ' });
  assert.deepEqual(Object.keys(result), [
    'query',
    'flightNumber',
    'date',
    'source',
    'sourceUrl',
    'retrievedAt',
    'referenceData',
    'available',
    'itinerary',
    'message',
  ]);
  assert.equal(result.query, 'BA117');
  assert.equal(result.flightNumber, 'BA117');
  assert.equal(result.source, 'FlightStats');
  assert.equal(result.referenceData, true);
  assert.equal(result.available, true);
  assert.equal(result.retrievedAt, 1800000000);
  assert.equal(
    request.url,
    'https://www.flightstats.com/v2/flight-tracker/BA/117?year=2026&month=11&date=4',
  );
  assert.equal(request.options.redirect, 'manual');
  assert.ok(request.options.signal instanceof AbortSignal);
  assert.deepEqual(result.itinerary, {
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
  });
});

test('validates real dates and rejects URLs/markup before any I/O', async () => {
  const { lookup } = setup(() => {
    throw Error('must not fetch');
  });
  await [
    '2026-02-29',
    '2024-02-30',
    '2026-13-01',
    '2026-11-00',
    '0000-01-01',
    '2026-1-01',
    '2026-11-04T00:00:00Z',
    null,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const date = iterationValue;
    await rejectsCode(lookup({ ...input, date }), 'INVALID_DATE');
  }, Promise.resolve());
  await [
    '',
    'https://evil.test',
    'BA117/../1',
    '<BA117>',
    'BA12345',
    'BAW',
    null,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const flight = iterationValue;
    await rejectsCode(lookup({ ...input, flight }), 'INVALID_FLIGHT');
  }, Promise.resolve());
  await rejectsCode(lookup(), 'INVALID_FLIGHT');
  const leap = setup(
    async () => new Response(fixture.replaceAll('04-Nov-2026', '29-Feb-2024')),
  );
  assert.equal(
    (await leap.lookup({ ...input, date: '2024-02-29' })).available,
    true,
  );
});

test('operational callsigns require the injected ADSBDB envelope, never a guessed prefix', async () => {
  await ['BAW117', 'KLC55Z'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const flight = iterationValue;

    const { lookup } = setup(() => {
      throw Error('must not fetch');
    });
    const result = await lookup({ ...input, flight });
    assert.equal(result.available, false);
    assert.equal(result.flightNumber, null);
    assert.equal(result.sourceUrl, null);
    assert.match(result.message, /public flight number/);
  }, Promise.resolve());
  let received;
  const { lookup } = setup(undefined, {
    resolveFlight: async (query, { signal }) => {
      received = query;
      assert.equal(signal.aborted, false);
      return {
        route: { flightNumber: ' ba117 ', origin: 'WRONG', destination: 'WRONG' },
      };
    },
  });
  const result = await lookup({ ...input, flight: 'baw117' });
  assert.equal(received, 'BAW117');
  assert.equal(result.query, 'BAW117');
  assert.equal(result.flightNumber, 'BA117');
  assert.equal(result.itinerary.origin.iata, 'LHR');
  await [
    { flightNumber: 'BA117' },
    { route: { flightNumber: 'BAW117' } },
    null,
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const resolved = iterationValue;

    const s = setup(
      () => {
        throw Error('must not fetch');
      },
      { resolveFlight: async () => resolved },
    );
    assert.equal((await s.lookup({ ...input, flight: 'BAW117' })).available, false);
  }, Promise.resolve());
});

test('public alphanumeric airline and suffix accepted without resolver', async () => {
  await ['U2123', 'B6123', 'BA117A'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const flight = iterationValue;

      const s = setup(async () => new Response(fixture.replace('BA 117', flight)), {
        resolveFlight: () => {
          throw Error('unexpected resolver');
        },
      });
      assert.equal((await s.lookup({ ...input, flight })).flightNumber, flight);
    },
    Promise.resolve(),
  );
});

test('requires exact source flight identity and requested departure calendar date', async () => {
  await [
    fixture.replace('BA 117', 'BA 118'),
    fixture.replaceAll('04-Nov-2026', '03-Nov-2026'),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const html = iterationValue;

    const { lookup } = setup(async () => new Response(html));
    const result = await lookup(input);
    assert.equal(result.available, false);
    assert.equal(result.itinerary, null);
  }, Promise.resolve());
  const s = setup(
    async () => new Response(fixture.replace('04-Nov-2026', '03-Nov-2026')),
  );
  assert.equal(
    (await s.lookup(input)).available,
    false,
    'arrival date must not satisfy departure date',
  );
});

test('matches calendar row identity/date without borrowing ticket status or actuals', async () => {
  const { lookup } = setup(async () => new Response(fixture + calendar()));
  const result = await lookup({ ...input, date: '2026-11-05' });
  assert.equal(result.available, true);
  assert.deepEqual(result.itinerary.departure, {
    scheduled: '08:20 GMT',
    estimated: null,
    actual: null,
  });
  assert.equal(result.itinerary.status, null);
  const wrong = setup(
    async () => new Response(
      fixture + calendar({ flight: 'BA/118' }) + calendar({ day: '06' }),
    ),
  );
  assert.equal(
    (await wrong.lookup({ ...input, date: '2026-11-05' })).available,
    false,
  );
  const ambiguous = setup(
    async () => new Response(
      fixture + calendar() + calendar({ origin: 'JFK', destination: 'LHR' }),
    ),
  );
  await rejectsCode(ambiguous.lookup({ ...input, date: '2026-11-05' }), 'AMBIGUOUS');
});

test('does not execute scripts, infer UTC or parse tracking JSON; safely decodes text', async () => {
  const html = `${fixture
    .replace(
      'London Heathrow Airport',
      'Heathrow &amp; &#x3c;Airport&#62; &#99999999;',
    )
    .replaceAll(
      ' GMT',
      '',
    )}<script>throw Error("do not execute");</script><script>__NEXT_DATA__={"positions":[{"lat":1,"lon":2}]}</script>`;
  const { lookup } = setup(async () => new Response(html));
  const result = await lookup(input);
  assert.equal(result.itinerary.origin.name, 'Heathrow & <Airport> \ufffd');
  assert.equal(result.itinerary.departure.scheduled, '08:20');
  assert.doesNotMatch(
    JSON.stringify(result),
    /positions|latitude|longitude|"lat"|"lon"/,
  );
});

test('layout changes and challenges fail closed rather than fabricate not-found', async () => {
  await [
    '<html>Just a moment... Enable JavaScript and cookies</html>',
    fixture.replaceAll('ticket__TicketCard', 'changed'),
    fixture.replace('08:20', 'unknown'),
    fixture.replace('Flight Departure Times', 'Flight Arrival Times'),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const html = iterationValue;

    const { lookup } = setup(async () => new Response(html));
    await rejectsCode(lookup(input), 'LAYOUT_CHANGED');
  }, Promise.resolve());
});

test('success/not-found cache TTL, clone safety and in-flight coalescing', async () => {
  let calls = 0;
  const s = setup(async () => {
    calls += 1;
    return new Response(fixture);
  });
  const [a, b] = await Promise.all([
    s.lookup(input),
    s.lookup({ ...input, flight: 'ba 117' }),
  ]);
  assert.equal(calls, 1);
  a.itinerary.origin.iata = 'BAD';
  assert.equal(b.itinerary.origin.iata, 'LHR');
  s.advance(299999);
  assert.equal((await s.lookup(input)).itinerary.origin.iata, 'LHR');
  assert.equal(calls, 1);
  s.advance(1);
  await s.lookup(input);
  assert.equal(calls, 2);
  const missing = { ...input, date: '2026-11-05' };
  s.advance(1000);
  await s.lookup(missing);
  s.advance(59999);
  await s.lookup(missing);
  assert.equal(calls, 3);
  s.advance(1);
  await s.lookup(missing);
  assert.equal(calls, 4);
});

test('cache evicts oldest entry at 200 without relying on expiration', async () => {
  let calls = 0;
  const s = setup(
    () => {
      throw Error('must not fetch');
    },
    {
      resolveFlight: async () => {
        calls += 1;
        return null;
      },
    },
  );
  await Array.from(
    { length: Math.max(0, Math.ceil((201 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, i) => {
    await previousIteration;
    await s.lookup({ ...input, flight: `BAW${i + 1}` });
  }, Promise.resolve());
  await s.lookup({ ...input, flight: 'BAW201' });
  assert.equal(calls, 201);
  await s.lookup({ ...input, flight: 'BAW1' });
  assert.equal(calls, 202);
});

test('extracts only explicitly displayed aircraft equipment for a matching ticket', async () => {
  const equipment = div(
    'text-box__TextBoxContainer',
    `<h3>Aircraft Equipment</h3>${div(
      'labeled-columns__Item',
      '<h4 class="labeled-columns__Label-sc-example-0">Description</h4><h5 class="labeled-columns__Value-sc-example-0">Boeing 777-200 / 200ER</h5>',
    )}`,
  );
  const s = setup(async () => new Response(fixture + equipment + calendar()));
  assert.equal(
    (await s.lookup(input)).itinerary.aircraftType,
    'Boeing 777-200 / 200ER',
  );
  s.advance(1000);
  assert.equal(
    (await s.lookup({ ...input, date: '2026-11-05' })).itinerary.aircraftType,
    null,
  );
});

test('unavailable historical dates do not fall back to public recent-day rows', async () => {
  const html = `<h1>(BA) 117 Flight Tracker</h1><h2>Flight Status Not Available</h2><p>DATE IS OUT OF RANGE</p>${calendar()}`;
  const { lookup } = setup(async () => new Response(html));
  const result = await lookup({ ...input, date: '2026-01-01' });
  assert.equal(result.available, false);
  assert.equal(result.itinerary, null);
  assert.match(result.sourceUrl, /year=2026&month=1&date=1$/);
});

test('bounds declared and streamed body size to 1 MiB', async () => {
  await [
    new Response('small', { headers: { 'content-length': '1048577' } }),
    new Response('x'.repeat(1048577)),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const response = iterationValue;

    const { lookup } = setup(async () => response);
    await rejectsCode(lookup(input), 'BODY_TOO_LARGE');
  }, Promise.resolve());
});

test('strict manual redirects prevent SSRF, login, other flights/dates and loops', async () => {
  await [
    'http://www.flightstats.com/v2/flight-tracker/BA/117',
    'https://evil.test/',
    'https://127.0.0.1/',
    '/v2/account/login',
    '/v2/flight-tracker/BA/118',
    '/v2/flight-tracker/BA/117?year=2026&month=11&date=5',
    'https://user:pass@www.flightstats.com/v2/flight-tracker/BA/117',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const location = iterationValue;

    let calls = 0;
    const s = setup(async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location } });
    });
    await rejectsCode(s.lookup(input), 'UNSAFE_REDIRECT');
    assert.equal(calls, 1);
  }, Promise.resolve());
  let count = 0;
  const loop = setup(async (url) => {
    count += 1;
    loop.advance(1000);
    return new Response(null, { status: 302, headers: { location: url } });
  });
  await rejectsCode(loop.lookup(input), 'UNSAFE_REDIRECT');
  assert.equal(count, 3);
  let hops = 0;
  const valid = setup(async (url) => {
    valid.advance(1000);
    hops += 1;
    return hops <= 2
      ? new Response(null, { status: 302, headers: { location: url } })
      : new Response(fixture);
  });
  assert.equal((await valid.lookup(input)).available, true);
  assert.equal(hops, 3);
});

test('global deadline covers resolver, fetch, body and queue even when mocks ignore abort', async () => {
  const never = () => new Promise(() => {});
  const resolver = setup(undefined, { timeoutMs: 25, resolveFlight: never });
  await rejectsCode(resolver.lookup({ ...input, flight: 'BAW117' }), 'TIMEOUT');
  let signal;
  const fetching = setup(
    async (_url, opts) => {
      signal = opts.signal;
      return never();
    },
    { timeoutMs: 25 },
  );
  await rejectsCode(fetching.lookup(input), 'TIMEOUT');
  assert.equal(signal.aborted, true);
  let canceled = false;
  const reading = setup(
    async () => new Response(
      new ReadableStream({
        pull: never,
        cancel() {
          canceled = true;
        },
      }),
    ),
    { timeoutMs: 25 },
  );
  await rejectsCode(reading.lookup(input), 'TIMEOUT');
  assert.equal(canceled, true);
  const queued = setup(undefined, { timeoutMs: 25 });
  await queued.lookup(input);
  await rejectsCode(queued.lookup({ ...input, flight: 'BA118' }), 'TIMEOUT');
});

test('source failures have 15s minimum cooldown and do not cache failed promises', async () => {
  let calls = 0;
  const s = setup(async () => {
    calls += 1;
    if (calls === 1) throw Error('network');
    return new Response(fixture);
  });
  await rejectsCode(s.lookup(input), 'SOURCE_UNAVAILABLE');
  s.advance(14999);
  await rejectsCode(s.lookup(input), 'COOLDOWN');
  // Polling during cooldown must not postpone source recovery.
  s.advance(1);
  assert.equal((await s.lookup(input)).available, true);
  assert.equal(calls, 2);
});

test('403/429 honor minimum 60s and Retry-After seconds/HTTP-date', async () => {
  await [
    [403, null, 60],
    [429, '120', 120],
    [429, new Date(1800000090000).toUTCString(), 90],
    [500, '30', 30],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [status, retry, expected] = iterationValue;

    let calls = 0;
    const s = setup(async () => {
      calls += 1;
      return new Response(null, {
        status,
        headers: retry ? { 'retry-after': retry } : {},
      });
    });
    await assert.rejects(
      s.lookup(input),
      (error) => error.code === 'SOURCE_HTTP' && error.retryAfter === expected,
    );
    s.advance(expected * 1000 - 1);
    await rejectsCode(s.lookup({ ...input, flight: 'BA118' }), 'COOLDOWN');
    assert.equal(calls, 1);
  }, Promise.resolve());
});

test('cooldown is shared across lookup instances using the same clock', async () => {
  const now = () => 1800000000000;
  const a = createFlightItineraryLookup({
    now,
    fetchImpl: async () => new Response(null, { status: 403 }),
  });
  const b = createFlightItineraryLookup({
    now,
    fetchImpl: () => {
      throw Error('must not fetch');
    },
  });
  await rejectsCode(a(input), 'SOURCE_HTTP');
  await rejectsCode(b({ ...input, flight: 'BA118' }), 'COOLDOWN');
});

test('production-style shared clock enforces 1 request/s and at most 2 active bodies', async () => {
  const starts = [];
  let active = 0;
  let maxActive = 0;
  const releases = [];
  const { now } = Date;
  const fetchImpl = async () => {
    starts.push(Date.now());
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Response(
      new ReadableStream({
        start(controller) {
          releases.push(() => {
            active -= 1;
            controller.enqueue(new TextEncoder().encode(fixture));
            controller.close();
          });
        },
      }),
    );
  };
  const a = createFlightItineraryLookup({ fetchImpl, now });
  const b = createFlightItineraryLookup({ fetchImpl, now });
  const jobs = [
    a(input),
    b({ ...input, flight: 'BA118' }),
    a({ ...input, flight: 'BA119' }),
  ];
  await new Promise((resolve) => {
    setTimeout(resolve, 1150);
  });
  assert.equal(starts.length, 2);
  releases[0]();
  await new Promise((resolve) => {
    setTimeout(resolve, 1050);
  });
  assert.equal(starts.length, 3);
  releases[1]();
  releases[2]();
  await Promise.all(jobs);
  assert.equal(maxActive, 2);
  assert.ok(starts[1] - starts[0] >= 990);
  assert.ok(starts[2] - starts[1] >= 990);
});
