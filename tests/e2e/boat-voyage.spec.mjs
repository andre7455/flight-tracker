import { test, expect } from '@playwright/test';

// Synthetic public reference data only; neither AIS nor VesselFinder is contacted.
const origin = 'http://127.0.0.1:3099';
const epoch = Date.parse('2026-11-03T12:00:00Z');
const mmsi = '244123456';
const otherMmsi = '244654321';
const sourceUrl = 'https://www.vesselfinder.com/vessels/details/9811000';
const voyage = {
  destination: 'ROTTERDAM',
  estimatedArrival: 'Nov 4, 12:30',
  lastPort: 'ANTWERP',
  lastDeparture: 'Nov 3, 07:15',
  lastArrival: null,
  positionReceived: '3 hours ago',
};
const reference = (id = mmsi, overrides = {}) => ({
  mmsi: id,
  source: 'VesselFinder',
  sourceUrl,
  retrievedAt: epoch / 1000,
  referenceData: true,
  available: true,
  voyage: { ...voyage },
  message: 'Public voyage reference, not live positions.',
  ...overrides,
});
const vessel = {
  mmsi,
  name: 'Fixture Ferry',
  callsign: 'PTEST',
  imo: '9811000',
  shipType: 60,
  destination: 'AIS DESTINATION',
  eta: {
    month: 11,
    day: 5,
    hour: 10,
    minute: 0,
  },
  latitude: 52,
  longitude: 4,
  speed: 12,
  course: 90,
  heading: 90,
  navigationStatus: 0,
  observedAt: epoch / 1000,
  referenceAt: epoch / 1000,
  source: 'AISStream',
};

async function prepare(page, { configured = false, mobile = false } = {}) {
  const requests = {
    voyage: [],
    boats: [],
    mutations: [],
    external: [],
    unexpected: [],
  };
  const state = { reply: (id) => ({ json: reference(id) }) };
  if (mobile) await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({
    reducedMotion: 'reduce',
    colorScheme: mobile ? 'dark' : 'light',
  });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  await page.addInitScript(() => {
    // Hold JSON after the real fetch resolves, so abort alone cannot hide a stale-response bug.
    const fetch = window.fetch.bind(window);
    window.testVoyageResponses = [];
    window.testHoldVoyage = false;
    window.fetch = async (input, options) => {
      const response = await fetch(input, options);
      if (
        new URL(String(input), window.location.href).pathname !== '/api/boat-voyage'
      ) return response;
      const json = response.json.bind(response);
      response.json = async () => {
        const data = await json();
        if (window.testHoldVoyage) {
          await new Promise((resolve) => {
            window.testVoyageResponses.push({
              mmsi: data.mmsi,
              signal: options.signal,
              release: resolve,
            });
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
    const method = request.method();
    if (url.origin !== origin) {
      if (
        ![
          'tile.openstreetmap.org',
          'fonts.googleapis.com',
          'fonts.gstatic.com',
        ].includes(url.hostname)
      ) {
        requests.external.push(request.url());
      }
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (method !== 'GET') requests.mutations.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/boat-voyage') {
      requests.voyage.push({ url, method });
      return route.fulfill(state.reply(url.searchParams.get('mmsi')));
    }
    if (url.pathname === '/api/config') {
      return route.fulfill({
        json: {
          refreshInterval: 15000,
          personalTrackingDefault: true,
          followedFlightsEnabled: true,
          historyEnabled: false,
          boats: {
            configured,
            provider: 'AISStream',
            maxDataAgeSeconds: 180,
            targetLimit: 200,
          },
        },
      });
    }
    if (url.pathname === '/api/boats') {
      requests.boats.push(url);
      return route.fulfill(
        configured
          ? {
            json: {
              vessels: [vessel],
              time: epoch / 1000,
              source: 'AISStream',
              maxDataAgeSeconds: 180,
              status: {
                configured: true,
                areaConnected: true,
                targetConnected: false,
                message: 'Receiving AIS observations',
              },
            },
          }
          : {
            status: 503,
            json: {
              code: 'AIS_NOT_CONFIGURED',
              message: 'Boat tracking requires AISSTREAM_API_KEY.',
            },
          },
      );
    }
    if (/^\/api\/boats\/viewers\//.test(url.pathname) && method === 'DELETE') {
      return route.fulfill({ json: { removed: true } });
    }
    if (
      ['/api/boat-follows', '/api/followed'].includes(url.pathname)
      && method === 'GET'
    ) {
      return route.fulfill({
        json: { watches: [], serverTime: epoch / 1000, retentionSeconds: 3600 },
      });
    }
    if (url.pathname === '/api/airports') {
      return route.fulfill({
        json: {
          airports: [],
          total: 0,
          source: 'OurAirports',
          updatedAt: '2026-11-03T00:00:00Z',
        },
      });
    }
    if (['/api/flights', '/api/target'].includes(url.pathname)) {
      return route.fulfill({
        json: {
          flights: [],
          time: epoch / 1000,
          source: 'OpenSky Network',
          stale: false,
        },
      });
    }
    requests.unexpected.push(`${method} ${url.pathname}`);
    return route.fulfill({
      status: 503,
      json: { message: 'No fixture for this API.' },
    });
  });
  await page.goto('/');
  if (mobile) await page.locator('#mobile-toggle').click();
  await page.locator('#mode-boats').click();
  await expect(page.locator('#boat-mmsi')).toBeVisible();
  return { requests, state };
}

async function lookup(page, id = mmsi) {
  await page.locator('#boat-mmsi').fill(id);
  await page.locator('#boat-voyage-mmsi').click();
  await expect(page.locator('#boat-voyage-card')).toBeVisible();
}
function field(page, label) {
  return page
    .locator('#boat-voyage-card dl > div')
    .filter({ has: page.locator('dt', { hasText: label }) })
    .locator('dd');
}
function expectIsolated(requests) {
  expect(requests.external).toEqual([]);
  expect(requests.unexpected).toEqual([]);
  expect(requests.boats.filter((url) => url.searchParams.has('mmsi'))).toEqual([]);
  expect(
    requests.mutations.filter(
      (item) => !item.startsWith('DELETE /api/boats/viewers/'),
    ),
  ).toEqual([]);
  requests.voyage.forEach((iterationValue) => {
    const request = iterationValue;

    expect(request.method).toBe('GET');
    expect(request.url.origin).toBe(origin);
    expect([...request.url.searchParams.keys()]).toEqual(['mmsi']);
    expect(request.url.searchParams.get('mmsi')).toMatch(/^\d{9}$/);
  });
}

test('manual reference lookup works without AIS configuration and never auto-fetches or creates a preview/follow', async ({
  page,
}) => {
  const { requests } = await prepare(page);
  await expect(page.locator('#boat-results')).toContainText('AISSTREAM_API_KEY');
  await page.locator('#boat-mmsi').fill(mmsi);
  await page.clock.runFor(500);
  expect(requests.voyage).toEqual([]);
  await expect(page.locator('#boat-voyage-card')).toBeHidden();
  await page.locator('#boat-voyage-mmsi').click();
  await expect(field(page, 'Reported destination')).toHaveText(voyage.destination);
  await expect(page.locator('#boat-card')).toBeHidden();
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await page.clock.runFor(1000);
  expect(requests.voyage).toHaveLength(1);
  expectIsolated(requests);
});

test('invalid manual MMSI does not request voyage data', async ({ page }) => {
  const { requests } = await prepare(page);
  await ['', '12345678', 'abcdefghi'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const value = iterationValue;

      await page.locator('#boat-mmsi').fill(value);
      await page.locator('#boat-voyage-mmsi').click();
      await expect(page.locator('#notice')).toContainText('nine-digit MMSI');
    },
    Promise.resolve(),
  );
  expect(requests.voyage).toEqual([]);
  await expect(page.locator('#boat-voyage-card')).toBeHidden();
  expectIsolated(requests);
});

test('a known AIS vessel offers an explicit separate voyage lookup without changing tracking', async ({
  page,
}) => {
  const { requests } = await prepare(page, { configured: true });
  await page.locator(`#boat-results [data-mmsi="${mmsi}"]`).click();
  await expect(page.locator('#boat-card h2')).toHaveText(vessel.name);
  expect(requests.voyage).toEqual([]);
  await page.locator('#boat-voyage').click();
  await expect(field(page, 'Reported destination')).toHaveText(voyage.destination);
  expect(requests.voyage).toHaveLength(1);
  expect(requests.voyage[0].url.searchParams.get('mmsi')).toBe(mmsi);
  await page.locator('#boat-voyage-close').click();
  await expect(page.locator('#boat-card h2')).toBeVisible();
  expectIsolated(requests);
});

test('source fields are escaped verbatim, dates stay unqualified, and missing actual arrival is not guessed from ETA', async ({
  page,
}) => {
  const { requests, state } = await prepare(page);
  const hostile = '<img src=x onerror="window.__voyageXss=1"> & <script>window.__voyageXss=1</script>';
  state.reply = (id) => ({
    json: reference(id, {
      voyage: { ...voyage, destination: hostile, lastPort: hostile },
      message: hostile,
    }),
  });
  await lookup(page);
  await expect(field(page, 'Reported destination')).toHaveText(hostile);
  await expect(
    field(page, 'Last reported port — not a confirmed origin'),
  ).toHaveText(hostile);
  await expect(
    field(page, 'Estimated arrival (ETA) — not an actual arrival'),
  ).toHaveText('Nov 4, 12:30');
  await expect(field(page, 'Reported departure from last port (ATD)')).toHaveText(
    'Nov 3, 07:15',
  );
  await expect(field(page, 'Reported arrival at last port (ATA)')).toHaveText(
    'Not publicly available',
  );
  await expect(field(page, 'Age of provider’s associated AIS report')).toHaveText(
    '3 hours ago',
  );
  const card = page.locator('#boat-voyage-card');
  await expect(card.locator('img, script')).toHaveCount(0);
  expect(await page.evaluate(() => window.testVoyageXss)).toBeUndefined();
  await expect(card).toContainText('NOT LIVE POSITIONS');
  await expect(card).toContainText('Times are shown exactly as published');
  await expect(card).toContainText('Retrieved');
  const retrieved = await page.evaluate(async (time) => {
    const moduleUrl = new URL('/js/boat-utils.mjs', window.location.href);
    const { timestamp } = await import(moduleUrl.href);
    return timestamp(time);
  }, epoch / 1000);
  await expect(card).toContainText(`Retrieved ${retrieved}`);
  const link = card.getByRole('link', { name: /View source on VesselFinder/ });
  await expect(link).toHaveAttribute('href', sourceUrl);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
  await expect(link).toHaveAttribute('rel', /noreferrer/);
  expectIsolated(requests);
});

test('a new unavailable lookup clears all previous fields rather than retaining cached voyage data', async ({
  page,
}) => {
  const { requests, state } = await prepare(page);
  await lookup(page);
  await expect(field(page, 'Reported destination')).toHaveText(voyage.destination);
  state.reply = (id) => ({
    json: reference(id, { available: false, voyage: null }),
  });
  await lookup(page, otherMmsi);
  const card = page.locator('#boat-voyage-card');
  await expect(card).toContainText(otherMmsi);
  await expect(card).toContainText('No public voyage details were found');
  await expect(card).not.toContainText(voyage.destination);
  await expect(card.locator('dd')).toHaveCount(0);
  await expect(card.getByRole('link')).toHaveAttribute('href', sourceUrl);
  expectIsolated(requests);
});

[403, 429].forEach((iterationValue) => {
  const status = iterationValue;

  test(`${status} clears previous results and respects cooldown before retrying`, async ({
    page,
  }) => {
    const { requests, state } = await prepare(page);
    await lookup(page);
    await expect(field(page, 'Reported destination')).toHaveText(voyage.destination);
    state.reply = () => ({
      status,
      headers: { 'Retry-After': '60' },
      json: {
        message: `Public provider refused lookup (${status}).`,
        retryAfter: 60,
      },
    });
    await lookup(page, otherMmsi);
    const card = page.locator('#boat-voyage-card');
    await expect(card.getByRole('alert')).toHaveText(
      `Public provider refused lookup (${status}).`,
    );
    await expect(card).not.toContainText(voyage.destination);
    await expect(card.locator('dd, a')).toHaveCount(0);
    expect(requests.voyage).toHaveLength(2);
    state.reply = (id) => ({
      json: reference(id, { voyage: { ...voyage, destination: 'RECOVERED' } }),
    });
    await page.locator('#boat-voyage-retry').click();
    await expect(card.getByRole('alert')).toContainText(/paused|later/i);
    await lookup(page, mmsi);
    await expect(card.getByRole('alert')).toContainText(/paused|later/i);
    expect(requests.voyage).toHaveLength(2);
    await page.clock.fastForward(61000);
    await page.locator('#boat-voyage-retry').click();
    await expect(field(page, 'Reported destination')).toHaveText('RECOVERED');
    expect(requests.voyage).toHaveLength(3);
    expectIsolated(requests);
  });
});

test('switching MMSI aborts the old lookup and a late old response cannot overwrite the new result', async ({
  page,
}) => {
  const { requests, state } = await prepare(page);
  state.reply = (id) => ({
    json: reference(id, {
      voyage: { ...voyage, destination: id === mmsi ? 'STALE PORT' : 'NEW PORT' },
    }),
  });
  await page.evaluate(() => {
    window.testHoldVoyage = true;
  });
  await lookup(page);
  await expect
    .poll(() => page.evaluate(() => window.testVoyageResponses.length))
    .toBe(1);
  await page.evaluate(() => {
    window.testHoldVoyage = false;
  });
  await lookup(page, otherMmsi);
  await expect(field(page, 'Reported destination')).toHaveText('NEW PORT');
  expect(
    await page.evaluate(() => window.testVoyageResponses[0].signal.aborted),
  ).toBe(true);
  await page.evaluate(() => window.testVoyageResponses[0].release());
  await page.clock.runFor(100);
  await expect(field(page, 'Reported destination')).toHaveText('NEW PORT');
  await expect(page.locator('#boat-voyage-card')).not.toContainText('STALE PORT');
  expectIsolated(requests);
});

['close', 'Flights mode', 'navigation', 'hidden', 'offline'].forEach(
  (iterationValue) => {
    const action = iterationValue;

    test(`${action} closes and aborts lookup; a late response cannot reopen it`, async ({
      page,
    }) => {
      const { requests } = await prepare(page);
      await page.evaluate(() => {
        window.testHoldVoyage = true;
      });
      await lookup(page);
      await expect
        .poll(() => page.evaluate(() => window.testVoyageResponses.length))
        .toBe(1);
      if (action === 'close') await page.locator('#boat-voyage-close').click();
      if (action === 'Flights mode') await page.locator('#mode-aircraft').click();
      // Exercise lifecycle events deterministically without destroying
      // the document under assertion.
      if (action === 'navigation') await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      if (action === 'hidden') {
        await page.evaluate(() => {
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          });
          document.dispatchEvent(new Event('visibilitychange'));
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
      await expect(page.locator('#boat-voyage-card')).toBeHidden();
      expect(
        await page.evaluate(() => window.testVoyageResponses[0].signal.aborted),
      ).toBe(true);
      await page.evaluate(() => window.testVoyageResponses[0].release());
      await page.clock.runFor(100);
      await expect(page.locator('#boat-voyage-card')).toBeHidden();
      await expect(page.locator('#boat-voyage-card')).toBeEmpty();
      expectIsolated(requests);
    });
  },
);

test('mobile dark-mode reference card fits the viewport and keeps source and close controls reachable', async ({
  page,
}) => {
  const { requests } = await prepare(page, { mobile: true });
  await lookup(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(field(page, 'Reported destination')).toHaveText(voyage.destination);
  const card = page.locator('#boat-voyage-card');
  const bounds = await card.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  expect(
    await card.evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
  const link = card.getByRole('link', { name: /View source on VesselFinder/ });
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport();
  await page.locator('#boat-voyage-close').scrollIntoViewIfNeeded();
  await page.locator('#boat-voyage-close').click();
  await expect(card).toBeHidden();
  expectIsolated(requests);
});
