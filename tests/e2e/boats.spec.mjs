import { test, expect } from '@playwright/test';

// Synthetic fixtures only. No API request reaches the server or a real provider.
const origin = 'http://127.0.0.1:3099';
const epoch = Date.parse('2026-11-03T12:00:00Z');
const nowUnix = epoch / 1000;
const mmsi = '244123456';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const vessel = (overrides = {}) => ({
  mmsi,
  name: 'Test Ferry',
  callsign: 'PTEST',
  imo: '1234567',
  shipType: 60,
  destination: 'ROTTERDAM',
  eta: {
    month: 11,
    day: 4,
    hour: 12,
    minute: 30,
  },
  draught: 5,
  latitude: 52,
  longitude: 4,
  speed: 12,
  course: 90,
  heading: 90,
  navigationStatus: 0,
  observedAt: nowUnix,
  referenceAt: nowUnix - 60,
  source: 'AISStream',
  ...overrides,
});
const snapshot = (vessels, time) => ({
  vessels,
  time,
  source: 'AISStream',
  maxDataAgeSeconds: 180,
  status: {
    configured: true,
    areaConnected: true,
    targetConnected: false,
    message: 'Receiving AIS observations',
  },
});
const watch = (overrides = {}) => ({
  id: mmsi,
  label: mmsi,
  source: 'AISStream',
  status: 'waiting',
  createdAt: nowUnix,
  updatedAt: nowUnix,
  arrivedAt: null,
  expiresAt: null,
  underwaySeen: false,
  vessel: null,
  pointCount: 0,
  sampled: false,
  trail: [],
  ...overrides,
});
const backend = () => ({
  configured: true,
  vessels: [vessel()],
  watches: new Map(),
  failure: null,
  detailHandler: null,
});

async function prepare(page, state = backend()) {
  const requests = {
    boats: [],
    leases: [],
    lists: [],
    details: [],
    saves: [],
    removes: [],
    flight: [],
    unexpected: [],
  };
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  await page.addInitScript(() => {
    // Observe the actual map without changing its behavior or adding a production hook.
    document.addEventListener(
      'load',
      (event) => {
        if (
          event.target.tagName !== 'SCRIPT'
          || !window.L?.Map
          || window.testBoatTestHook
        ) return;
        window.testBoatTestHook = true;
        window.L.Map.addInitHook(function testCallback() {
          window.testBoatTestMap = this;
        });
      },
      true,
    );
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin !== origin) {
      if (url.hostname === 'tile.openstreetmap.org') return route.fulfill({ contentType: 'image/png', body: png });
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
    if (url.pathname === '/api/config' && method === 'GET') {
      return route.fulfill({
        json: {
          refreshInterval: 15000,
          personalTrackingDefault: true,
          followedFlightsEnabled: true,
          historyEnabled: false,
          boats: {
            configured: state.configured,
            provider: 'AISStream',
            maxDataAgeSeconds: 180,
            targetLimit: 200,
          },
        },
      });
    }
    if (url.pathname === '/api/boats' && method === 'GET') {
      requests.boats.push(url);
      if (!state.configured) {
        return route.fulfill({
          status: 503,
          json: {
            code: 'AIS_NOT_CONFIGURED',
            message:
              'Boat tracking requires AISSTREAM_API_KEY. No vessel positions are available.',
          },
        });
      }
      if (state.failure) return route.fulfill({ status: 502, json: { message: state.failure } });
      const target = url.searchParams.get('mmsi');
      return route.fulfill({
        json: snapshot(
          state.vessels.filter((item) => !target || item.mmsi === target),
          now,
        ),
      });
    }
    const lease = url.pathname.match(/^\/api\/boats\/viewers\/([^/]+)$/);
    if (lease && method === 'DELETE') {
      requests.leases.push(decodeURIComponent(lease[1]));
      return route.fulfill({ json: { removed: true } });
    }
    if (url.pathname === '/api/boat-follows' && method === 'GET') {
      requests.lists.push(url);
      return route.fulfill({
        json: {
          watches: [...state.watches.values()].map(
            ({ trail, ...summary }) => summary,
          ),
          serverTime: now,
          retentionSeconds: 3600,
        },
      });
    }
    if (url.pathname === '/api/boat-follows' && method === 'POST') {
      const body = request.postDataJSON();
      requests.saves.push(body);
      if (!state.watches.has(body.mmsi)) {
        state.watches.set(body.mmsi, watch({ id: body.mmsi, label: body.mmsi }));
      }
      return route.fulfill({ status: 201, json: state.watches.get(body.mmsi) });
    }
    const saved = url.pathname.match(/^\/api\/boat-follows\/(\d{9})$/);
    if (saved && method === 'GET') {
      requests.details.push(saved[1]);
      const item = state.watches.get(saved[1]);
      if (state.detailHandler) return state.detailHandler(route, item);
      return route.fulfill(
        item
          ? { json: item }
          : { status: 404, json: { message: 'Watch not found.' } },
      );
    }
    if (saved && method === 'DELETE') {
      requests.removes.push(saved[1]);
      state.watches.delete(saved[1]);
      return route.fulfill({ json: { removed: true } });
    }
    requests.flight.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/airports' && method === 'GET') {
      return route.fulfill({
        json: {
          airports: [
            {
              icao: 'EGLL',
              iata: 'LHR',
              name: 'London Heathrow Airport',
              latitude: 51.47,
              longitude: -0.46,
              country: 'GB',
              municipality: 'London',
              type: 'large_airport',
              scheduledService: true,
            },
          ],
          total: 1,
          source: 'OurAirports',
          updatedAt: '2026-11-03T00:00:00Z',
        },
      });
    }
    if (['/api/flights', '/api/target'].includes(url.pathname) && method === 'GET') {
      return route.fulfill({
        json: {
          flights: [
            {
              icao24: 'abc123',
              callsign: 'BAW123',
              country: 'United Kingdom',
              latitude: 50,
              longitude: 8,
              altitude: 10000,
              velocity: 200,
              heading: 90,
              verticalRate: 0,
              onGround: false,
              lastPosition: now,
              lastContact: now,
              squawk: '1000',
            },
          ],
          time: now,
          source: url.pathname === '/api/target' ? 'ADSB.lol' : 'OpenSky Network',
          stale: false,
        },
      });
    }
    if (url.pathname === '/api/followed' && method === 'GET') {
      return route.fulfill({
        json: { watches: [], serverTime: now, retentionSeconds: 3600 },
      });
    }
    if (url.pathname === '/api/photos' && method === 'GET') {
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
    requests.unexpected.push(`${method} ${url.pathname}`);
    return route.fulfill({
      status: 503,
      json: { message: 'No test fixture for this API.' },
    });
  });
  await page.goto('/');
  await expect(page.locator('#tracking-followed')).toBeVisible();
  await expect(page.locator('#mode-aircraft')).toHaveText('Flights');
  await expect(page.locator('#mode-boats')).toHaveText('Boats');
  await expect(page.locator('.airport-map-marker')).toHaveCount(1);
  await page.clock.runFor(500);
  return requests;
}

async function openBoats(page) {
  await page.locator('#mode-boats').click();
  await expect(page.locator('#boat-panel')).toBeVisible();
  await expect(page.locator('#flight-panel')).toBeHidden();
}
async function expectPainted(page, expected, aircraft = false) {
  await expect
    .poll(async () => {
      // Async API reads may finish after the first tick; flush their queued RAFs too.
      await page.clock.runFor(50);
      return page
        .locator(
          aircraft
            ? 'canvas.aircraft-canvas'
            : '.leaflet-overlay-pane canvas:not(.aircraft-canvas)',
        )
        .evaluateAll((canvases) => canvases.some((canvas) => {
          const pixels = canvas
            .getContext('2d')
            .getImageData(0, 0, canvas.width, canvas.height).data;
          return pixels.some((value, index) => index % 4 === 3 && value > 0);
        }));
    })
    .toBe(expected);
}
async function advanceTo(page, seconds) {
  const elapsed = await page.evaluate(() => Date.now());
  await page.clock.fastForward(epoch + seconds * 1000 - elapsed);
}
function expectNoUnexpected(requests) {
  expect(requests.unexpected).toEqual([]);
}

test('Flights is the default; nearby boats isolate flight controls, markers and API polling', async ({
  page,
}) => {
  const requests = await prepare(page);
  await expect(page.locator('#flight-panel')).toBeVisible();
  await expect(page.locator('#boat-panel')).toBeHidden();
  await page.clock.fastForward(20000);
  expect(requests.boats).toEqual([]);
  expect(requests.lists).toEqual([]);
  expect(requests.details).toEqual([]);
  const flightReads = requests.flight.length;
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  await expect(page.locator('#boat-results')).toContainText('Test Ferry');
  await expect(page.locator('#boat-nearby')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#trip-form')).toBeHidden();
  await expect(page.locator('#airport-search')).toBeHidden();
  await expect(page.locator('.airport-map-marker:visible')).toHaveCount(0);
  await expectPainted(page, false, true);
  await expectPainted(page, true);
  const area = requests.boats.at(-1).searchParams;
  expect(area.get('viewer')).toBeTruthy();
  ['lamin', 'lamax', 'lomin', 'lomax'].forEach((iterationValue) => {
    const key = iterationValue;

    expect(area.has(key)).toBe(true);
    expect(Number.isFinite(Number(area.get(key)))).toBe(true);
  });
  expect(area.has('mmsi')).toBe(false);
  await page.clock.fastForward(11000);
  await expect.poll(() => requests.boats.length).toBeGreaterThan(1);
  expect(requests.flight).toHaveLength(flightReads);
  expectNoUnexpected(requests);
});

test('unconfigured AIS explicitly names AISSTREAM_API_KEY without aircraft or vessel fallback', async ({
  page,
}) => {
  const state = backend();
  state.configured = false;
  const requests = await prepare(page, state);
  const flightReads = requests.flight.length;
  await openBoats(page);
  await expect(page.locator('#boat-results')).toContainText('AISSTREAM_API_KEY');
  await expect(page.locator('#notice')).toContainText('AISSTREAM_API_KEY');
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await expect(page.locator('#boat-card')).toBeHidden();
  await expectPainted(page, false);
  await expectPainted(page, false, true);
  await page.clock.fastForward(11000);
  await expect.poll(() => requests.boats.length).toBeGreaterThan(1);
  expect(requests.flight).toHaveLength(flightReads);
  expect(requests.saves).toEqual([]);
  expectNoUnexpected(requests);
});

test('name and AIS destination search filter loaded boats locally without keystroke requests', async ({
  page,
}) => {
  const state = backend();
  state.vessels.push(
    vessel({ mmsi: '244654321', name: 'Other Cargo', destination: 'ANTWERP' }),
  );
  const requests = await prepare(page, state);
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(2);
  const reads = requests.boats.length;
  const flightReads = requests.flight.length;
  await ['test ferry', 'rotterdam', 'PTEST', mmsi].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      await page.locator('#boat-search').fill(query);
      if (query !== 'PTEST') await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
      await expect(
        page.locator(`#boat-results [data-mmsi="${mmsi}"]`),
      ).toBeVisible();
    },
    Promise.resolve(),
  );
  await page.locator('#boat-search').fill('no-such-vessel');
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await page.locator('#boat-search').fill('');
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(2);
  await page.clock.runFor(500);
  expect(requests.boats).toHaveLength(reads);
  expect(requests.flight).toHaveLength(flightReads);
  expectNoUnexpected(requests);
});

test('global MMSI preview and camera following preserve zoom and poll only the exact MMSI', async ({
  page,
}) => {
  const requests = await prepare(page);
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => Boolean(window.testBoatTestMap)))
    .toBe(true);
  const zoom = await page.evaluate(() => window.testBoatTestMap.getZoom());
  await page.locator('#boat-mmsi').fill(mmsi);
  await page
    .locator('#boat-mmsi-form')
    .getByRole('button', { name: 'Find vessel', exact: true })
    .click();
  await expect(page.locator('#boat-card h2')).toHaveText('Test Ferry');
  await expect(page.locator('#boat-mode-note')).toContainText(
    `Global MMSI preview ${mmsi}`,
  );
  const firstTarget = requests.boats.findIndex((url) => url.searchParams.has('mmsi'));
  expect(firstTarget).toBeGreaterThanOrEqual(0);
  await page.locator('#boat-follow').click();
  await expect(page.locator('#boat-follow')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => window.testBoatTestMap.getZoom())).toBe(zoom);
  await page.locator('#zoom-in').click();
  await page.clock.runFor(500);
  expect(await page.evaluate(() => window.testBoatTestMap.getZoom())).toBe(zoom + 1);
  const center = await page.evaluate(() => {
    const point = window.testBoatTestMap.getCenter();
    return { lat: point.lat, lng: point.lng };
  });
  expect(center.lat).toBeCloseTo(52, 5);
  expect(center.lng).toBeCloseTo(4, 5);
  const reads = requests.boats.length;
  await page.clock.runFor(9000);
  expect(requests.boats).toHaveLength(reads);
  await page.clock.runFor(1000);
  await expect.poll(() => requests.boats.length).toBe(reads + 1);
  requests.boats.slice(firstTarget).forEach((iterationValue) => {
    const url = iterationValue;

    expect(url.searchParams.get('mmsi')).toBe(mmsi);
    expect(url.searchParams.get('viewer')).toBeTruthy();
    ['lamin', 'lamax', 'lomin', 'lomax', 'q'].forEach((iterationValueLocal) => {
      const key = iterationValueLocal;
      expect(url.searchParams.has(key)).toBe(false);
    });
  });
  expectNoUnexpected(requests);
});

test('boat positions survive the aircraft 30-second cutoff and expire at 180 seconds', async ({
  page,
}) => {
  const requests = await prepare(page);
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  await advanceTo(page, 31);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  await expectPainted(page, true);
  await advanceTo(page, 179);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  await advanceTo(page, 180);
  await page.clock.runFor(1000);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await expectPainted(page, false);
  expectNoUnexpected(requests);
});

test('a failed boat refresh clears live positions and never substitutes aircraft', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await openBoats(page);
  await page.locator(`#boat-results [data-mmsi="${mmsi}"]`).click();
  await expect(page.locator('#boat-card')).toContainText('Observed position');
  await expectPainted(page, true);
  const flightReads = requests.flight.length;
  state.failure = 'AIS provider unavailable.';
  await page.locator('#boat-refresh').click();
  await expect(page.locator('#notice')).toContainText(state.failure);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await expect(page.locator('#boat-card')).toContainText('No fresh position');
  await expect(page.locator('#boat-card')).not.toContainText('Observed position');
  await expectPainted(page, false);
  await expectPainted(page, false, true);
  expect(requests.flight).toHaveLength(flightReads);
  expectNoUnexpected(requests);
});

test('save an MMSI before its first report; reload shares the watch, arrival history and removal', async ({
  page,
}) => {
  const state = backend();
  state.vessels = [];
  const requests = await prepare(page, state);
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
  await page.locator('#boat-mmsi').fill(mmsi);
  await page.locator('#boat-save-mmsi').click();
  await expect.poll(() => requests.saves.length).toBe(1);
  expect(requests.saves).toEqual([{ mmsi }]);
  await expect(page.locator('#notice')).toContainText(`MMSI ${mmsi} saved`);
  await page.locator('#boat-saved').click();
  await expect(page.locator(`[data-boat-watch="${mmsi}"]`)).toContainText('waiting');
  await page.locator(`[data-boat-watch="${mmsi}"]`).click();
  await expect(page.locator('#boat-card')).toContainText(
    'waiting for its first observed position',
  );
  await expectPainted(page, false);

  state.watches.set(
    mmsi,
    watch({
      label: 'Test Ferry',
      status: 'arrived',
      updatedAt: nowUnix,
      arrivedAt: nowUnix - 30,
      expiresAt: nowUnix - 30 + 3600,
      underwaySeen: true,
      pointCount: 3,
      // Historical positions must not become a live marker, even after reload.
      vessel: vessel({ observedAt: nowUnix - 300, navigationStatus: 5 }),
      trail: [420, 360, 300].map((age, index) => ({
        latitude: 51.8 + index / 10,
        longitude: 3.8 + index / 10,
        time: nowUnix - age,
        breakBefore: index === 0,
      })),
    }),
  );
  await page.reload();
  await expect(page.locator('#tracking-followed')).toBeVisible();
  await openBoats(page);
  await page.locator('#boat-saved').click();
  const row = page.locator(`[data-boat-watch="${mmsi}"]`);
  await expect(row).toContainText('Test Ferry');
  await expect(row).toContainText('Moored after underway (AIS)');
  await expect(row).toContainText('3 observed points');
  await expect(row).toContainText('no current position');
  const areaReads = requests.boats.length;
  const detailReads = requests.details.length;
  await row.click();
  await expect.poll(() => requests.details.length).toBeGreaterThan(detailReads);
  await expect(page.locator('#boat-history-note')).toBeVisible();
  await expect(page.locator('#boat-history-note')).toContainText(
    'Saved observed historical path',
  );
  await expect(page.locator('#boat-history-note')).toContainText('retained until');
  await expect(page.locator('#boat-history-note')).toContainText(
    'Gaps are not connected',
  );
  await expect(page.locator('#boat-card')).toContainText(
    'Moored after backend-observed underway',
  );
  await expect(page.locator('#boat-card')).toContainText('No fresh position');
  await expect(page.locator('#boat-mode-note')).toContainText('retained for 1 hour');
  await expectPainted(page, true);
  await expectPainted(page, false, true);
  await page.locator('#boat-close').click();
  await expect(page.locator('#boat-card')).toBeHidden();
  await expectPainted(page, true);
  await page.locator(`[data-remove-boat="${mmsi}"]`).click();
  await expect.poll(() => requests.removes).toEqual([mmsi]);
  await expect(row).toHaveCount(0);
  await expect(page.locator('#boat-history-note')).toBeHidden();
  await expectPainted(page, false);
  await page.locator('#boat-refresh').click();
  await expect(row).toHaveCount(0);
  expect(state.watches.size).toBe(0);
  expect(requests.boats).toHaveLength(areaReads);
  expectNoUnexpected(requests);
});

test('a custom-labelled saved watch without a vessel is searchable by its MMSI id', async ({
  page,
}) => {
  const state = backend();
  state.watches.set(mmsi, watch({ label: 'Harbour watch', vessel: null }));
  const requests = await prepare(page, state);
  await openBoats(page);
  await page.locator('#boat-saved').click();
  const row = page.locator(`[data-boat-watch="${mmsi}"]`);
  await expect(row.locator('strong')).toHaveText('Harbour watch');
  await expect(row.locator('span')).toContainText(`${mmsi} · waiting`);
  expect(state.watches.get(mmsi)).not.toHaveProperty('mmsi');
  const reads = requests.lists.length;
  await page.locator('#boat-search').fill(mmsi);
  await expect(row).toBeVisible();
  await expect(row.locator('span')).toContainText(`${mmsi} · waiting`);
  await expect(row).toContainText('no current position');
  await page.clock.runFor(50);
  expect(requests.lists).toHaveLength(reads);
  expectNoUnexpected(requests);
});

test('closing the boat card before saved detail resolves preserves the camera but accepts historical path', async ({
  page,
}) => {
  const state = backend();
  const trail = [
    {
      latitude: -35,
      longitude: 140,
      time: nowUnix - 420,
      breakBefore: true,
    },
    {
      latitude: -35.1,
      longitude: 140.1,
      time: nowUnix - 360,
      breakBefore: false,
    },
  ];
  state.watches.set(
    mmsi,
    watch({
      label: 'Distant history',
      vessel: null,
      pointCount: trail.length,
      trail,
    }),
  );
  let release;
  let held = false;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  state.detailHandler = async (route, item) => {
    held = true;
    await gate;
    await route.fulfill({ json: item });
  };
  const requests = await prepare(page, state);
  await openBoats(page);
  await page.locator('#boat-saved').click();
  await page.locator(`[data-boat-watch="${mmsi}"]`).click();
  try {
    await expect.poll(() => held).toBe(true);
    await expect(page.locator('#boat-card')).toBeVisible();
    await page.locator('#boat-close').click();
    await expect(page.locator('#boat-card')).toBeHidden();
    const center = await page.evaluate(() => {
      const point = window.testBoatTestMap.getCenter();
      return { lat: point.lat, lng: point.lng };
    });
    expect(Math.abs(center.lat - trail.at(-1).latitude)).toBeGreaterThan(10);
    release();
    await expect(page.locator('#boat-history-note')).toBeVisible();
    await expect(page.locator('#boat-history-note')).toContainText(
      'Saved observed historical path',
    );
    await expect(page.locator('#boat-history-note')).toContainText(
      'not a current position or planned route',
    );
    await page.clock.runFor(500);
    const mapState = await page.evaluate(() => {
      const map = window.testBoatTestMap;
      const point = map.getCenter();
      const paths = [];
      let markers = 0;
      map.eachLayer((layer) => {
        if (layer instanceof window.L.Polyline) {
          paths.push(
            layer.getLatLngs().map((position) => ({
              latitude: position.lat,
              longitude: position.lng,
            })),
          );
        }
        if (layer instanceof window.L.CircleMarker) markers += 1;
      });
      return { center: { lat: point.lat, lng: point.lng }, paths, markers };
    });
    expect(mapState.center.lat).toBeCloseTo(center.lat, 6);
    expect(mapState.center.lng).toBeCloseTo(center.lng, 6);
    // The offscreen historical layer is retained without moving the camera to it.
    expect(mapState.paths).toContainEqual(
      trail.map(({ latitude, longitude }) => ({ latitude, longitude })),
    );
    expect(mapState.markers).toBe(0);
    await expect(page.locator('#boat-card')).toBeHidden();
    await expect(page.locator(`[data-boat-watch="${mmsi}"]`)).toContainText(
      'no current position',
    );
    await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(0);
    expectNoUnexpected(requests);
  } finally {
    release();
  }
});

test('returning to Flights deletes the boat lease, stops AIS reads and leaves flight mode usable', async ({
  page,
}) => {
  const requests = await prepare(page);
  await openBoats(page);
  await expect(page.locator('#boat-results [data-mmsi]')).toHaveCount(1);
  const viewer = requests.boats.at(-1).searchParams.get('viewer');
  await page.locator('#mode-aircraft').click();
  await expect(page.locator('#boat-panel')).toBeHidden();
  await expect(page.locator('#flight-panel')).toBeVisible();
  await expect(page.locator('#boat-card')).toBeHidden();
  await expect.poll(() => requests.leases).toContain(viewer);
  const boatReads = requests.boats.length;
  const listReads = requests.lists.length;
  const detailReads = requests.details.length;
  await expectPainted(page, false);
  await expect(page.locator('#trip-form')).toBeVisible();
  await page.locator('#tracking-explore').click();
  await expect(page.locator('#flight-list')).toContainText('BAW123');
  await expect(page.locator('.airport-map-marker')).toHaveCount(1);
  await expectPainted(page, true, true);
  const flightReads = requests.flight.length;
  await page.clock.fastForward(31000);
  await expect.poll(() => requests.flight.length).toBeGreaterThan(flightReads);
  expect(requests.boats).toHaveLength(boatReads);
  expect(requests.lists).toHaveLength(listReads);
  expect(requests.details).toHaveLength(detailReads);
  await expect(page.locator('#flight-list')).toContainText('BAW123');
  expectNoUnexpected(requests);
});

test('AIS text and saved labels are escaped in rows, details and map tooltips', async ({
  page,
}) => {
  const malicious = '<img src=x onerror="window.__boatXss=1">';
  const state = backend();
  state.vessels = [
    vessel({ name: malicious, destination: malicious, callsign: malicious }),
  ];
  state.watches.set(mmsi, watch({ label: malicious }));
  const requests = await prepare(page, state);
  await openBoats(page);
  const row = page.locator(`#boat-results [data-mmsi="${mmsi}"]`);
  await expect(row).toContainText(malicious);
  await row.click();
  await expect(page.locator('#boat-card h2')).toHaveText(malicious);
  await expect(page.locator('#boat-card')).toContainText(
    `AIS-reported destination: ${malicious}`,
  );
  await expectPainted(page, true);
  await page.evaluate(() => {
    window.testBoatTestMap.eachLayer((layer) => {
      if (layer.getTooltip?.()) layer.openTooltip();
    });
  });
  await expect(
    page.locator('.leaflet-tooltip:not(.aircraft-tooltip)'),
  ).toContainText(malicious);
  await expect(page.locator('.leaflet-tooltip img')).toHaveCount(0);
  await page.locator('#boat-saved').click();
  await expect(page.locator(`[data-boat-watch="${mmsi}"]`)).toContainText(malicious);
  await page.locator(`[data-boat-watch="${mmsi}"]`).click();
  await expect(page.locator('#boat-card h2')).toHaveText(malicious);
  await expect(page.locator('#boat-panel img, #boat-card img')).toHaveCount(0);
  expect(await page.evaluate(() => window.testBoatXss)).toBeUndefined();
  expectNoUnexpected(requests);
});
