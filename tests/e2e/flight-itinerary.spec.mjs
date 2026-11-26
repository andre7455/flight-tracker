import { test, expect } from '@playwright/test';

// Isolated integration harness for the parent's DOM/callback contract. Only this
// document is substituted; the itinerary module, focus controller and CSS are real.
const origin = 'http://127.0.0.1:3099';
const epoch = Date.parse('2026-11-04T00:30:00Z');
const chosenDate = '2026-11-03';
const watches = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    target: { kind: 'hex', value: 'ABC123' },
    flight: { callsign: 'BAW117', icao24: 'abc123' },
    lastKnown: { flight: { callsign: 'BAW117' } },
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    target: { kind: 'callsign', value: 'DLH456' },
    flight: null,
    lastKnown: { flight: { callsign: 'DLH456' } },
  },
];
const itinerary = {
  origin: { iata: 'LHR', name: 'London Heathrow' },
  destination: { iata: 'JFK', name: 'New York Kennedy' },
  departure: { scheduled: '08:20 GMT', estimated: '08:35 GMT', actual: '08:42 GMT' },
  arrival: { scheduled: '11:10 EST', estimated: '11:23 EST', actual: null },
  status: 'En route',
  registration: 'G-TEST',
  aircraftType: 'Boeing 777',
};
function reference(query, date, overrides = {}) {
  const flightNumber = query === 'DLH456' ? 'LH456' : 'BA117';
  const [year, month, day] = date.split('-').map(Number);
  return {
    query,
    flightNumber,
    date,
    source: 'FlightStats',
    sourceUrl: `https://www.flightstats.com/v2/flight-tracker/${flightNumber.slice(0, 2)}/${flightNumber.slice(2)}?year=${year}&month=${month}&date=${day}`,
    retrievedAt: epoch / 1000,
    referenceData: true,
    available: true,
    itinerary: structuredClone(itinerary),
    message: 'Public reference only.',
    ...overrides,
  };
}
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/styles.css"><style>
/* Harness layout only; parent HTML/CSS integration is outside this test's scope. */
main.workspace { display:flex; height:100vh } .sidebar { position:static; transform:none; flex-shrink:0; width:320px; max-width:100vw; overflow:auto }
#followed-fullscreen { position:fixed; top:0; right:0; z-index:1001 }
#flight-panel { display:block } .map-section { flex:1; min-width:0 } #flight-itinerary-panel { min-width:0 }
#flight-itinerary-form { display:flex; flex-wrap:wrap; gap:6px } input { min-width:0; max-width:100%; width:100% }
#followed-panel { padding:12px } #followed-list { padding:8px 0 } #flight-itinerary-result { max-width:100% }
</style></head><body><main class="workspace"><aside class="sidebar"><div id="flight-panel">
<section id="followed-panel" class="followed-panel"><div class="followed-heading"><h2>Followed aircraft</h2></div>
<section id="flight-itinerary-panel"><h3>Departure &amp; arrival details</h3><p id="flight-itinerary-selection"></p>
<form id="flight-itinerary-form"><label for="flight-itinerary-flight">Public flight number or callsign</label>
<input id="flight-itinerary-flight" required maxlength="10"><label for="flight-itinerary-date">Flight date (initially today in UTC)</label>
<input id="flight-itinerary-date" type="date" required><button type="submit">Look up itinerary</button></form>
<div id="flight-itinerary-result" hidden></div></section><div id="followed-list"></div>
<div id="followed-focus-details"></div></section></div></aside><section class="map-section"><div id="map"></div>
<button id="followed-fullscreen" aria-label="Enter fullscreen"><svg><path></path></svg></button>
<div id="detail-card" class="detail-card"></div></section></main>
<script type="module">
import { createFlightItineraryView } from '/js/flight-itinerary.mjs';
import { createFollowedFocus } from '/js/followed-focus.mjs';
window.active = true;
window.view = createFlightItineraryView({ isActive: () => window.active });
window.focusView = createFollowedFocus({ isAvailable: () => window.active });
const config = await (await fetch('/api/config')).json();
let selected;
async function refresh() {
  const data = await (await fetch('/api/followed')).json();
  window.watches = data.watches;
  selected ??= data.watches[0]?.id;
  const list = document.querySelector('#followed-list');
  list.replaceChildren();
  for (const watch of data.watches) {
    const button = document.createElement('button');
    button.textContent = watch.id;
    button.dataset.watchId = watch.id;
    button.onclick = () => { selected = watch.id; window.view.select(watch); };
    list.append(button);
  }
  window.view.select(data.watches.find(watch => watch.id === selected));
  document.querySelector('#detail-card').textContent = 'Re-rendered position detail';
}
await refresh();
if (config.followedFlightsEnabled) setInterval(refresh, 5000);
window.ready = true;
</script></body></html>`;

async function prepare(page, { mobile = false } = {}) {
  const requests = {
    itinerary: [],
    unexpected: [],
    external: [],
    followed: 0,
  };
  const state = {
    watches: structuredClone(watches),
    reply: (query, date) => ({ json: reference(query, date) }),
  };
  if (mobile) await page.setViewportSize({ width: 320, height: 812 });
  await page.emulateMedia({
    colorScheme: mobile ? 'dark' : 'light',
    reducedMotion: 'reduce',
  });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = undefined;
    window.held = [];
    window.hold = false;
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const response = await fetch(input, options);
      if (
        new URL(String(input), window.location.href).pathname
        !== '/api/flight-itinerary'
      ) return response;
      const json = response.json.bind(response);
      response.json = async () => {
        const data = await json();
        if (window.hold) {
          await new Promise((release) => {
            window.held.push({ release, signal: options.signal });
          });
        }
        return data;
      };
      return response;
    };
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      if (!['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname)) requests.external.push(url.href);
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname === '/api/config') return route.fulfill({ json: { followedFlightsEnabled: true } });
    if (url.pathname === '/api/followed' && request.method() === 'GET') {
      requests.followed += 1;
      return route.fulfill({
        json: {
          watches: state.watches,
          serverTime: epoch / 1000,
          retentionSeconds: 3600,
        },
      });
    }
    if (url.pathname === '/api/flight-itinerary') {
      requests.itinerary.push({ method: request.method(), url });
      return route.fulfill(
        state.reply(url.searchParams.get('flight'), url.searchParams.get('date')),
      );
    }
    requests.unexpected.push(`${request.method()} ${url.pathname}`);
    return route.abort();
  });
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.ready)).toBe(true);
  return { requests, state };
}
const result = (page) => page.locator('#flight-itinerary-result');
const flight = (page) => page.locator('#flight-itinerary-flight');
const date = (page) => page.locator('#flight-itinerary-date');
async function submit(page) {
  await page.getByRole('button', { name: 'Look up itinerary', exact: true }).click();
}
async function lookup(page) {
  await date(page).fill(chosenDate);
  await submit(page);
}
function field(page, label) {
  return result(page)
    .locator('dl > div')
    .filter({ has: page.locator('dt', { hasText: label }) })
    .locator('dd');
}
function isolated(requests) {
  expect(requests.external).toEqual([]);
  expect(requests.unexpected).toEqual([]);
  requests.itinerary.forEach((iterationValue) => {
    const { method, url } = iterationValue;

    expect(method).toBe('GET');
    expect(url.origin).toBe(origin);
    expect([...url.searchParams.keys()]).toEqual(['flight', 'date']);
  });
}

test('stable submit-only form preserves manual edits and results through five-second watch refreshes and real focus moves', async ({
  page,
}) => {
  const { requests } = await prepare(page);
  await expect(flight(page)).toHaveValue('BAW117');
  await expect(date(page)).toHaveValue('2026-11-04');
  await page.evaluate(() => {
    window.originalFlight = document.querySelector('#flight-itinerary-flight');
  });
  await flight(page).fill('BA117');
  await date(page).fill(chosenDate);
  await page.clock.runFor(15000);
  await expect(flight(page)).toHaveValue('BA117');
  expect(requests.itinerary).toHaveLength(0);
  await submit(page);
  await expect(result(page)).toContainText(
    'LHR — London Heathrow → JFK — New York Kennedy',
  );
  await expect(result(page)).toContainText(
    'Query: BA117 · Date: 2026-11-03 · Public flight number: BA117',
  );
  await expect(field(page, 'Departure — scheduled')).toHaveText('08:20 GMT');
  await expect(field(page, 'Departure — estimated')).toHaveText('08:35 GMT');
  await expect(field(page, 'Departure — actual')).toHaveText('08:42 GMT');
  await expect(field(page, 'Arrival — scheduled')).toHaveText('11:10 EST');
  await expect(field(page, 'Arrival — estimated')).toHaveText('11:23 EST');
  await expect(field(page, 'Arrival — actual')).toHaveText('Not reported');
  await expect(result(page)).toContainText('NOT LIVE POSITIONS');
  await expect(result(page)).toContainText('not a guarantee');
  await expect(result(page)).toContainText('Retrieved 2026-11-04T00:30:00.000Z');
  await page.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect(page.locator('body')).toHaveClass(/followed-focus/);
  await expect(page.locator('#followed-focus-details #detail-card')).toHaveCount(1);
  await expect(flight(page)).toBeHidden();
  await expect(result(page)).toBeHidden();
  await expect(page.locator('#followed-focus-details')).toBeHidden();
  await page.clock.runFor(15000);
  await expect(result(page)).toContainText('London Heathrow');
  await expect(flight(page)).toHaveValue('BA117');
  expect(
    await page.evaluate(
      () => window.originalFlight === document.querySelector('#flight-itinerary-flight'),
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect(flight(page)).toBeVisible();
  await expect(result(page)).toBeVisible();
  expect(requests.itinerary).toHaveLength(1);
  expect(requests.followed).toBeGreaterThan(4);
  isolated(requests);
});

test('only selection identity or reported callsign changes clear and prefill; dates survive switches', async ({
  page,
}) => {
  const { state, requests } = await prepare(page);
  await lookup(page);
  await expect(result(page)).toContainText('Public flight number: BA117');
  await page.locator(`[data-watch-id="${watches[1].id}"]`).click();
  await expect(flight(page)).toHaveValue('DLH456');
  await expect(date(page)).toHaveValue(chosenDate);
  await expect(result(page)).toBeHidden();
  await submit(page);
  await expect(result(page)).toContainText('Query: DLH456');
  state.watches[1].lastKnown.flight.callsign = 'DLH999';
  await page.clock.runFor(5000);
  await expect(flight(page)).toHaveValue('DLH999');
  await expect(result(page)).toBeHidden();
  expect(requests.itinerary).toHaveLength(2);
  isolated(requests);
});

test('never prefills a hex, registration, arbitrary label, or guesses a public number', async ({
  page,
}) => {
  const { requests } = await prepare(page);
  await page.evaluate(() => window.view.select({
    id: 'unknown',
    label: 'BA117',
    registration: 'G-TEST',
    target: { kind: 'hex', value: 'ABC123' },
  }));
  await expect(flight(page)).toHaveValue('');
  await expect(page.locator('#flight-itinerary-selection')).toContainText(
    'No flight callsign',
  );
  await page.evaluate(() => window.view.select({
    id: 'target',
    target: { kind: 'callsign', value: ' BAW117 ' },
  }));
  await expect(flight(page)).toHaveValue('BAW117');
  expect(requests.itinerary).toHaveLength(0);
  isolated(requests);
});

['flight', 'date'].forEach((iterationValue) => {
  const edit = iterationValue;

  test(`${edit} editing clears old routes without a lookup`, async ({ page }) => {
    const { requests } = await prepare(page);
    await lookup(page);
    await expect(result(page)).toContainText('London Heathrow');
    if (edit === 'flight') await flight(page).fill('BA118');
    else await date(page).fill('2026-11-02');
    await expect(result(page)).toBeHidden();
    await expect(result(page)).toBeEmpty();
    expect(requests.itinerary).toHaveLength(1);
    isolated(requests);
  });
});

['selection', 'reset', 'inactive', 'offline', 'hidden', 'pagehide', 'edit'].forEach(
  (iterationValue) => {
    const action = iterationValue;

    test(`late JSON cannot attach after ${action}`, async ({ page }) => {
      const { requests } = await prepare(page);
      await page.evaluate(() => {
        window.hold = true;
      });
      await lookup(page);
      await expect.poll(() => page.evaluate(() => window.held.length)).toBe(1);
      if (action === 'selection') await page.locator(`[data-watch-id="${watches[1].id}"]`).click();
      if (action === 'reset') await page.evaluate(() => window.view.reset());
      if (action === 'inactive') {
        await page.evaluate(() => {
          window.active = false;
          window.view.reset();
        });
      }
      if (action === 'offline') {
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'onLine', {
            configurable: true,
            value: false,
          });
          window.dispatchEvent(new Event('offline'));
        });
      }
      if (action === 'hidden') {
        await page.evaluate(() => {
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      if (action === 'pagehide') await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      if (action === 'edit') await flight(page).fill('BA118');
      expect(await page.evaluate(() => window.held[0].signal.aborted)).toBe(true);
      await page.evaluate(() => window.held[0].release());
      await expect(result(page)).toBeHidden();
      await expect(result(page)).toBeEmpty();
      if (action === 'reset' || action === 'inactive') {
        await expect(flight(page)).toHaveValue('');
        await expect(date(page)).toHaveValue('2026-11-04');
      }
      isolated(requests);
    });
  },
);

test('an old lookup cannot overwrite a newer selection’s completed result', async ({
  page,
}) => {
  const { state, requests } = await prepare(page);
  state.reply = (query, dateLocal) => ({
    json: reference(query, dateLocal, {
      itinerary: {
        ...structuredClone(itinerary),
        destination: {
          iata: null,
          name: query === 'BAW117' ? 'OLD DESTINATION' : 'NEW DESTINATION',
        },
      },
    }),
  });
  await page.evaluate(() => {
    window.hold = true;
  });
  await lookup(page);
  await expect.poll(() => page.evaluate(() => window.held.length)).toBe(1);
  await page.evaluate(() => {
    window.hold = false;
  });
  await page.locator(`[data-watch-id="${watches[1].id}"]`).click();
  await submit(page);
  await expect(result(page)).toContainText('NEW DESTINATION');
  expect(await page.evaluate(() => window.held[0].signal.aborted)).toBe(true);
  await page.evaluate(() => window.held[0].release());
  await page.clock.runFor(100);
  await expect(result(page)).toContainText('NEW DESTINATION');
  await expect(result(page)).not.toContainText('OLD DESTINATION');
  expect(requests.itinerary).toHaveLength(2);
  isolated(requests);
});

test('12-second deadline invalidates a JSON response that ignores abort', async ({
  page,
}) => {
  await prepare(page);
  await page.evaluate(() => {
    window.hold = true;
  });
  await lookup(page);
  await expect.poll(() => page.evaluate(() => window.held.length)).toBe(1);
  await page.clock.runFor(12001);
  await expect(result(page).getByRole('alert')).toContainText('timed out');
  await page.evaluate(() => window.held[0].release());
  await expect(result(page)).not.toContainText('London Heathrow');
});

test('unavailable and unresolved responses never retain or infer a route', async ({
  page,
}) => {
  const { state, requests } = await prepare(page);
  await lookup(page);
  await expect(result(page)).toContainText('London Heathrow');
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const unresolved = iterationValue;

    state.reply = (query, dateLocal) => ({
      json: reference(query, dateLocal, {
        available: false,
        itinerary: null,
        ...(unresolved ? { flightNumber: null, sourceUrl: null } : {}),
      }),
    });
    await submit(page);
    await expect(result(page)).toContainText('No route has been inferred');
    await expect(result(page).locator('dd')).toHaveCount(0);
    await expect(result(page)).not.toContainText('London Heathrow');
    if (unresolved) await expect(result(page).locator('a')).toHaveCount(0);
  }, Promise.resolve());
  isolated(requests);
});

[
  ['javascript', 'alert(1)'].join(':'),
  'https://www.flightstats.com.evil.test/v2/flight-tracker/BA/117',
  'https://www.flightstats.com/v2/flight-tracker/BA/118?year=2026&month=11&date=3',
  'https://www.flightstats.com/v2/flight-tracker/BA/117?year=2026&month=11&date=4',
].forEach((iterationValue) => {
  const bad = iterationValue;

  test(`rejects untrusted or mismatched source ${bad}`, async ({ page }) => {
    const { state } = await prepare(page);
    state.reply = (query, dateLocal) => ({
      json: reference(query, dateLocal, { sourceUrl: bad }),
    });
    await lookup(page);
    await expect(result(page).getByRole('alert')).toContainText(
      'invalid reference data',
    );
    await expect(result(page).locator('a, dd')).toHaveCount(0);
  });
});

test('all published text is inert and raw source times are not converted', async ({
  page,
}) => {
  const { state, requests } = await prepare(page);
  const hostile = '<img src=x onerror="window.xss=1"> & <script>window.xss=1</script>';
  state.reply = (query, dateLocal) => ({
    json: reference(query, dateLocal, {
      message: hostile,
      itinerary: {
        ...structuredClone(itinerary),
        origin: { iata: null, name: hostile },
        status: hostile,
        departure: {
          scheduled: 'Nov 3, 08:20 +0100',
          estimated: null,
          actual: null,
        },
      },
    }),
  });
  await lookup(page);
  await expect(field(page, 'Status')).toHaveText(hostile);
  await expect(field(page, 'Departure — scheduled')).toHaveText(
    'Nov 3, 08:20 +0100',
  );
  await expect(field(page, 'Departure — actual')).toHaveText('Not reported');
  await expect(result(page).locator('img, script')).toHaveCount(0);
  expect(await page.evaluate(() => window.xss)).toBeUndefined();
  await expect(result(page).getByRole('link')).toHaveAttribute(
    'rel',
    'noopener noreferrer',
  );
  isolated(requests);
});

test('HTTP errors clear routes and Retry-After blocks further submits across selection and reset', async ({
  page,
}) => {
  const { state, requests } = await prepare(page);
  await lookup(page);
  await expect(result(page)).toContainText('London Heathrow');
  state.reply = () => ({
    status: 429,
    headers: { 'Retry-After': '60' },
    json: { message: 'Provider cooldown.', retryAfter: 60 },
  });
  await submit(page);
  await expect(result(page).getByRole('alert')).toHaveText('Provider cooldown.');
  await expect(result(page).locator('a, dd')).toHaveCount(0);
  await page.evaluate(() => window.view.reset());
  await flight(page).fill('BA117');
  await submit(page);
  await expect(result(page).getByRole('alert')).toContainText('paused');
  expect(requests.itinerary).toHaveLength(2);
  state.reply = (query, dateLocal) => ({ json: reference(query, dateLocal) });
  await page.clock.runFor(61000);
  await submit(page);
  await expect(result(page)).toContainText('London Heathrow');
  expect(requests.itinerary).toHaveLength(3);
  isolated(requests);
});

test('malformed JSON, wrong date/query and malformed itinerary clear previous reference', async ({
  page,
}) => {
  const { state } = await prepare(page);
  await lookup(page);
  await expect(result(page)).toContainText('London Heathrow');
  await [
    () => ({ contentType: 'application/json', body: '{' }),
    (query, dateLocal) => ({
      json: reference(query, dateLocal, { date: '2000-01-01' }),
    }),
    (query, dateLocal) => ({
      json: reference(query, dateLocal, { query: 'BA999' }),
    }),
    (query, dateLocal) => ({
      json: reference(query, dateLocal, {
        itinerary: { ...itinerary, arrival: {} },
      }),
    }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const reply = iterationValue;

    state.reply = reply;
    await submit(page);
    await expect(result(page).getByRole('alert')).toContainText(
      'invalid reference data',
    );
    await expect(result(page).locator('a, dd')).toHaveCount(0);
  }, Promise.resolve());
});

test('offline submission clears a previous route and does not request data', async ({
  page,
}) => {
  const { requests } = await prepare(page);
  await lookup(page);
  await expect(result(page)).toContainText('London Heathrow');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
  });
  await expect(result(page)).toBeHidden();
  await submit(page);
  await expect(result(page).getByRole('alert')).toContainText('offline');
  await expect(result(page).locator('a, dd')).toHaveCount(0);
  expect(requests.itinerary).toHaveLength(1);
  isolated(requests);
});

test('320px dark sidebar hides the lookup in fullscreen and restores reachable inputs and results on exit', async ({
  page,
}) => {
  const { requests } = await prepare(page, { mobile: true });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    return document.documentElement.dataset.theme;
  });
  await lookup(page);
  await expect(result(page)).toContainText('London Heathrow');
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const focus = iterationValue;

    if (focus) {
      await page
        .getByRole('button', { name: 'Enter fullscreen', exact: true })
        .click();
      await expect(flight(page)).toBeHidden();
      await expect(date(page)).toBeHidden();
      await expect(result(page)).toBeHidden();
      await expect(page.locator('#followed-focus-details')).toBeHidden();
      await page
        .getByRole('button', { name: 'Exit fullscreen', exact: true })
        .click();
    }
    await expect(flight(page)).toBeVisible();
    await expect(date(page)).toBeVisible();
    await expect(result(page)).toBeVisible();
    const link = result(page).getByRole('link');
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeInViewport();
    expect(
      await result(page).evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    const box = await result(page).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }, Promise.resolve());
  isolated(requests);
});

// Real index/app integration: no HTML, CSS, app controller or Leaflet substitutes.
const appAircraft = [
  {
    id: watches[0].id,
    icao24: 'abc123',
    callsign: 'BAW117',
    latitude: 50,
    longitude: 8,
  },
  {
    id: watches[1].id,
    icao24: 'def456',
    callsign: 'DLH456',
    latitude: 40,
    longitude: -70,
  },
];
const tile = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
function appWatch(item, now, altitude) {
  const flightLocal = {
    ...item,
    country: 'United Kingdom',
    altitude,
    velocity: 200,
    heading: 90,
    verticalRate: 0,
    onGround: false,
    lastPosition: now,
    lastContact: now,
    squawk: '1000',
  };
  const trail = [60, 45, 15].map((age, index) => ({
    latitude: item.latitude - 0.3 + index / 10,
    longitude: item.longitude - 0.3 + index / 10,
    altitude: 6000 + index * 2000,
    time: epoch / 1000 - age,
    breakBefore: false,
  }));
  return {
    id: item.id,
    label: item.callsign,
    target: { kind: 'callsign', value: item.callsign },
    trackingTarget: { kind: 'hex', value: item.icao24.toUpperCase() },
    status: 'tracking',
    createdAt: epoch / 1000 - 120,
    updatedAt: now,
    lastPollAt: now,
    nextPollAt: now + 15,
    landedAt: null,
    expiresAt: null,
    airborneSeen: true,
    source: 'ADSB.lol',
    lastError: null,
    sampled: false,
    pointCount: trail.length,
    trail,
    time: now,
    flight: flightLocal,
    lastKnown: { time: now, flight: flightLocal },
  };
}
async function prepareApp(page, { width = 1280, dark = false } = {}) {
  const requests = {
    itinerary: [],
    lists: [],
    details: [],
    unexpected: [],
    external: [],
    errors: [],
    area: [],
  };
  const state = {
    altitude: 10000,
    reply: (query, dateLocal) => ({ json: reference(query, dateLocal) }),
  };
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({
    reducedMotion: 'reduce',
    colorScheme: dark ? 'dark' : 'light',
  });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  page.on('pageerror', (error) => requests.errors.push(error.message));
  await page.addInitScript(() => {
    // Observe real map layers without replacing the renderer or application.
    document.addEventListener(
      'load',
      (event) => {
        if (
          event.target.tagName !== 'SCRIPT'
          || !window.L?.Map
          || window.testItineraryMapHook
        ) return;
        window.testItineraryMapHook = true;
        window.L.Map.addInitHook(function testCallback() {
          window.testItineraryMap = this;
        });
      },
      true,
    );
    Element.prototype.requestFullscreen = function testCallback() {
      return Promise.reject(
        new DOMException('Deterministic CSS fullscreen fallback', 'NotAllowedError'),
      );
    };
    window.testAppHeld = [];
    window.testAppHold = false;
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const response = await fetch(input, options);
      if (
        new URL(String(input), window.location.href).pathname
        !== '/api/flight-itinerary'
      ) return response;
      const json = response.json.bind(response);
      response.json = async () => {
        const data = await json();
        if (window.testAppHold) {
          await new Promise((release) => {
            window.testAppHeld.push({ release, signal: options.signal });
          });
        }
        return data;
      };
      return response;
    };
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      if (url.hostname === 'tile.openstreetmap.org') return route.fulfill({ contentType: 'image/png', body: tile });
      if (!['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname)) requests.external.push(url.href);
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const now = await page.evaluate(() => Date.now() / 1000);
    if (url.pathname === '/api/config') {
      return route.fulfill({
        json: {
          refreshInterval: 15000,
          personalTrackingDefault: true,
          followedFlightsEnabled: true,
          historyEnabled: false,
        },
      });
    }
    if (url.pathname === '/api/airports') {
      return route.fulfill({
        json: {
          airports: [],
          total: 0,
          source: 'OurAirports',
          updatedAt: '2026-11-04T00:00:00Z',
        },
      });
    }
    if (url.pathname === '/api/photos') {
      return route.fulfill({
        json: {
          icao24: url.searchParams.get('icao24'),
          source: 'Airport-Data.com',
          referenceData: true,
          available: false,
          photo: null,
        },
      });
    }
    if (url.pathname === '/api/route') {
      return route.fulfill({
        json: {
          route: {
            flightNumber: 'BA117',
            callsign: 'BAW117',
            origin: null,
            destination: null,
          },
          retrievedAt: now,
        },
      });
    }
    if (url.pathname === '/api/followed' && request.method() === 'GET') {
      requests.lists.push(url);
      return route.fulfill({
        json: {
          watches: appAircraft.map((item) => appWatch(item, now, state.altitude)),
          serverTime: now,
          retentionSeconds: 3600,
        },
      });
    }
    const detail = appAircraft.find(
      (item) => url.pathname === `/api/followed/${item.id}`,
    );
    if (detail && request.method() === 'GET') {
      requests.details.push(detail.id);
      return route.fulfill({ json: appWatch(detail, now, state.altitude) });
    }
    if (url.pathname === '/api/flight-itinerary') {
      requests.itinerary.push({ method: request.method(), url });
      return route.fulfill(
        state.reply(url.searchParams.get('flight'), url.searchParams.get('date')),
      );
    }
    if (url.pathname === '/api/flights' && request.method() === 'GET') {
      requests.area.push(url);
      return route.fulfill({
        json: {
          flights: [],
          time: now,
          source: 'OpenSky Network',
          stale: false,
        },
      });
    }
    requests.unexpected.push(`${request.method()} ${url.pathname}`);
    return route.abort();
  });
  await page.goto('/');
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#detail-card h2')).toHaveText('BAW117');
  await expect.poll(() => requests.details.length).toBe(1);
  await page.clock.runFor(100);
  expect(requests.itinerary).toHaveLength(0);
  expect(requests.area).toHaveLength(0);
  return { requests, state };
}
async function appSubmit(page) {
  await page.locator('#flight-itinerary-form button[type="submit"]').click();
}
async function expectAppReference(page, query = 'BAW117', canonical = 'BA117') {
  await expect(result(page)).toContainText(
    `Query: ${query} · Date: ${chosenDate} · Public flight number: ${canonical}`,
  );
  await expect(result(page)).toContainText(
    'LHR — London Heathrow → JFK — New York Kennedy',
  );
  await ['departure', 'arrival'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const direction = iterationValue;

      await ['scheduled', 'estimated', 'actual'].reduce(
        async (previousIterationLocal, iterationValueLocal) => {
          await previousIterationLocal;
          const kind = iterationValueLocal;

          await expect(
            field(
              page,
              `${direction[0].toUpperCase()}${direction.slice(1)} — ${kind}`,
            ),
          ).toHaveText(itinerary[direction][kind] || 'Not reported');
        },
        Promise.resolve(),
      );
    },
    Promise.resolve(),
  );
}
async function appFleet(page) {
  await page.clock.runFor(100);
  return page.evaluate(() => {
    const paths = [];
    const planes = [];
    window.testItineraryMap.eachLayer((layer) => {
      if (layer instanceof window.L.Polyline && layer.options.trailWatchId) {
        paths.push({
          layer: window.L.stamp(layer),
          id: layer.options.trailWatchId,
          halo: !!layer.options.trailHalo,
          points: layer.getLatLngs().map((point) => [point.lat, point.lng]),
        });
      }
      if (layer.canvas?.classList.contains('aircraft-canvas')) {
        planes.push(...layer.points.map((point) => point.flight.icao24));
      }
    });
    return { paths: paths.sort((a, b) => a.layer - b.layer), planes: planes.sort() };
  });
}
function appIsolated(requests) {
  isolated(requests);
  expect(requests.errors).toEqual([]);
  expect(requests.lists.length).toBeGreaterThan(0);
  expect(requests.lists.every((url) => url.searchParams.get('trails') === '1')).toBe(
    true,
  );
}
async function appRefresh(page, requests) {
  const count = requests.lists.length;
  await page.clock.runFor(5000);
  await expect.poll(() => requests.lists.length).toBeGreaterThan(count);
  // Flush rendering after the routed collection response, not just the timer callback.
  await expect(page.locator('#detail-card h2')).toHaveText('BAW117');
  await page.clock.runFor(100);
}

test('real app: normal panel lookup survives collection refreshes and fullscreen round-trip without polling the itinerary', async ({
  page,
}) => {
  const { requests, state } = await prepareApp(page);
  await expect(page.locator('#flight-itinerary-panel')).toBeVisible();
  await expect(page.locator('#flight-itinerary-panel h3')).toHaveText(
    'Departure & arrival details',
  );
  expect(
    await page
      .locator('#flight-itinerary-panel')
      .evaluate(
        (node) => !!(
          Math.floor(
            node.compareDocumentPosition(
              document.querySelector('#followed-list'),
            ) / Node.DOCUMENT_POSITION_FOLLOWING,
          ) % 2
        ),
      ),
  ).toBe(true);
  await expect(flight(page)).toHaveValue('BAW117');
  await date(page).fill(chosenDate);
  await flight(page).fill('BA117');
  await page.evaluate(() => {
    window.testAppInput = document.querySelector('#flight-itinerary-flight');
    window.testAppButton = document.querySelector('#flight-itinerary-form button');
  });
  state.altitude = 11000;
  await appRefresh(page, requests);
  await expect(page.locator('#detail-card')).toContainText('36,089');
  await expect(flight(page)).toHaveValue('BA117');
  await expect(date(page)).toHaveValue(chosenDate);
  expect(requests.itinerary).toHaveLength(0);
  await appSubmit(page);
  await expectAppReference(page, 'BA117');
  await Array.from(
    { length: Math.max(0, Math.ceil((3 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration) => {
    await previousIteration;
    await appRefresh(page, requests);
  }, Promise.resolve());
  await expectAppReference(page, 'BA117');
  expect(requests.itinerary).toHaveLength(1);
  await page.locator('.map-tools > #followed-fullscreen').click();
  await expect(page.locator('body')).toHaveClass(/followed-focus/);
  await expect(page.locator('#followed-focus-details #detail-card')).toBeHidden();
  await expect(page.locator('#flight-itinerary-panel')).toBeHidden();
  await expectAppReference(page, 'BA117');
  await appRefresh(page, requests);
  await page.locator('#followed-fullscreen').click();
  await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
  await expectAppReference(page, 'BA117');
  expect(
    await page.evaluate(
      () => window.testAppInput === document.querySelector('#flight-itinerary-flight')
        && window.testAppButton
          === document.querySelector('#flight-itinerary-form button'),
    ),
  ).toBe(true);
  expect(requests.itinerary).toHaveLength(1);
  expect(requests.details).toEqual([appAircraft[0].id]);
  expect(requests.area).toHaveLength(0);
  appIsolated(requests);
});

[1280, 390].forEach((width) => {
  test(`real app: ${width}px aircraft shortcut opens the published-times form without scraping`, async ({
    page,
  }) => {
    const { requests } = await prepareApp(page, { width });
    const before = await appFleet(page);
    await page.getByRole('button', { name: 'Look up departure & arrival', exact: true }).click();
    await expect(flight(page)).toBeFocused();
    await expect(flight(page)).toHaveValue('BAW117');
    await expect(page.locator('#flight-itinerary-panel h3')).toHaveText(
      'Departure & arrival details',
    );
    if (width < 760) {
      await expect(page.locator('.sidebar')).toHaveClass(/open/);
      await expect(page.locator('#mobile-toggle')).toHaveAttribute('aria-expanded', 'true');
    }
    expect(requests.itinerary).toHaveLength(0);
    await date(page).fill(chosenDate);
    await appSubmit(page);
    await expectAppReference(page);
    expect(requests.itinerary).toHaveLength(1);
    expect(await appFleet(page)).toEqual(before);
    appIsolated(requests);
  });
});

test('real app: followed-row selection clears a route, aborts a pending lookup and rejects late JSON', async ({
  page,
}) => {
  const { requests } = await prepareApp(page);
  await date(page).fill(chosenDate);
  await appSubmit(page);
  await expectAppReference(page);
  // A completed reference must also disappear immediately on a real row switch.
  await page
    .locator(`#followed-list [data-watch-id="${appAircraft[1].id}"]`)
    .click();
  await expect(flight(page)).toHaveValue('DLH456');
  await expect(result(page)).toBeHidden();
  await expect(result(page)).toBeEmpty();
  await page
    .locator(`#followed-list [data-watch-id="${appAircraft[0].id}"]`)
    .click();
  await expect(flight(page)).toHaveValue('BAW117');
  await page.evaluate(() => {
    window.testAppHold = true;
  });
  await appSubmit(page);
  await expect.poll(() => page.evaluate(() => window.testAppHeld.length)).toBe(1);
  await page
    .locator(`#followed-list [data-watch-id="${appAircraft[1].id}"]`)
    .click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect(flight(page)).toHaveValue('DLH456');
  await expect(date(page)).toHaveValue(chosenDate);
  await expect(result(page)).toBeHidden();
  await expect(result(page)).toBeEmpty();
  expect(await page.evaluate(() => window.testAppHeld[0].signal.aborted)).toBe(true);
  await page.evaluate(() => {
    window.testAppHold = false;
  });
  await appSubmit(page);
  await expectAppReference(page, 'DLH456', 'LH456');
  await page.evaluate(() => window.testAppHeld[0].release());
  await page.clock.runFor(100);
  await expectAppReference(page, 'DLH456', 'LH456');
  expect(requests.itinerary).toHaveLength(3);
  appIsolated(requests);
});

test('real app: leaving followed mode aborts and prevents a late result from returning', async ({
  page,
}) => {
  const { requests } = await prepareApp(page);
  await page.evaluate(() => {
    window.testAppHold = true;
  });
  await date(page).fill(chosenDate);
  await appSubmit(page);
  await expect.poll(() => page.evaluate(() => window.testAppHeld.length)).toBe(1);
  await page.locator('#tracking-personal').click();
  await expect(page.locator('#followed-panel')).toBeHidden();
  expect(await page.evaluate(() => window.testAppHeld[0].signal.aborted)).toBe(true);
  await page.evaluate(() => window.testAppHeld[0].release());
  await page.clock.runFor(100);
  await expect(result(page)).toBeEmpty();
  await expect(flight(page)).toHaveValue('');
  appIsolated(requests);
});

test('real app: itinerary source errors clear only reference data, preserving both aircraft and full recorded paths', async ({
  page,
}) => {
  const { requests, state } = await prepareApp(page);
  await date(page).fill(chosenDate);
  await appSubmit(page);
  await expectAppReference(page);
  const before = await appFleet(page);
  expect(before.planes).toEqual(['abc123', 'def456']);
  expect([...new Set(before.paths.map((path) => path.id))].sort()).toEqual(
    appAircraft.map((item) => item.id),
  );
  expect(before.paths.every((path) => path.points.length >= 2)).toBe(true);
  await [
    () => ({ status: 502, json: { message: 'FlightStats source unavailable.' } }),
    (query, dateLocal) => ({
      json: reference(query, dateLocal, {
        sourceUrl: ['javascript', 'alert(1)'].join(':'),
      }),
    }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const reply = iterationValue;

    state.reply = reply;
    await appSubmit(page);
    await expect(result(page).getByRole('alert')).toBeVisible();
    await expect(result(page).locator('dd, a')).toHaveCount(0);
    await expect(page.locator('#detail-card h2')).toHaveText('BAW117');
    expect(await appFleet(page)).toEqual(before);
  }, Promise.resolve());
  appIsolated(requests);
});

[320, 390].forEach((iterationValue) => {
  const width = iterationValue;

  ['personal', 'explore'].forEach((iterationValueLocal) => {
    const mode = iterationValueLocal;

    test(`real app: ${width}px dark map fullscreen opens followed from ${mode} without the mobile drawer`, async ({
      page,
    }) => {
      const { requests } = await prepareApp(page, { width, dark: true });
      // Select the starting mode using the real mobile UI, then close it before
      // entering focus from the map. No controller calls or forced clicks.
      await page.locator('#mobile-toggle').click();
      await page.locator(`#tracking-${mode}`).click();
      await page.locator('#mobile-toggle').click();
      await expect(page.locator('#mobile-toggle')).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(page.locator('.sidebar')).not.toHaveClass(/open/);
      await expect(
        page.locator('.map-tools > #followed-fullscreen'),
      ).toBeInViewport();
      await page.locator('.map-tools > #followed-fullscreen').click();
      await expect(page.locator('body')).toHaveClass(/followed-focus/);
      await expect(page.locator('#mobile-toggle')).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(page.locator('.sidebar')).not.toHaveClass(/open/);
      await expect(page.locator('#tracking-followed')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.locator('#flight-itinerary-panel h3')).toBeHidden();
      await expect(page.locator('#followed-focus-details')).toBeHidden();
      await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
      await expect(flight(page)).toHaveValue('BAW117');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      expect(requests.itinerary).toHaveLength(0);
      await appRefresh(page, requests);
      await expect(page.locator('#flight-itinerary-panel')).toBeHidden();
      await page.locator('#followed-fullscreen').click();
      await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
      await page.locator('#mobile-toggle').click();
      await expect(page.locator('#flight-itinerary-panel')).toBeVisible();
      await date(page).fill(chosenDate);
      await appSubmit(page);
      await expectAppReference(page);
      await [flight(page), date(page), result(page).getByRole('link')].reduce(
        async (previousIteration, iterationValueLocalLocal) => {
          await previousIteration;
          const control = iterationValueLocalLocal;

          await control.scrollIntoViewIfNeeded();
          await expect(control).toBeInViewport();
          const box = await control.boundingBox();
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        },
        Promise.resolve(),
      );
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      expect(
        await page
          .locator('#followed-panel')
          .evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      expect(
        await result(page).evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      await appRefresh(page, requests);
      await expectAppReference(page);
      await expect(page.locator('#flight-itinerary-panel')).toBeVisible();
      await expect(flight(page)).toHaveValue('BAW117');
      await expect(date(page)).toHaveValue(chosenDate);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      expect(
        await result(page).evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      const normalBounds = await result(page).boundingBox();
      expect(normalBounds.x).toBeGreaterThanOrEqual(0);
      expect(normalBounds.x + normalBounds.width).toBeLessThanOrEqual(width);
      expect(requests.itinerary).toHaveLength(1);
      appIsolated(requests);
    });
  });
});
