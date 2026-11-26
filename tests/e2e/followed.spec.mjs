import { test, expect } from '@playwright/test';

// Synthetic backend records only; all API and external requests are intercepted.
const origin = 'http://127.0.0.1:3099';
const firstId = '00000000-0000-4000-8000-000000000001';
const secondId = '00000000-0000-4000-8000-000000000002';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const normalFlight = (now) => ({
  icao24: 'abc123',
  callsign: 'BAW123',
  country: 'United Kingdom',
  latitude: 50.2,
  longitude: 8.2,
  altitude: 10000,
  velocity: 200,
  heading: 90,
  verticalRate: 0,
  onGround: false,
  lastPosition: now,
  lastContact: now,
  squawk: '1000',
});
const recordedTrail = (now) => [60, 45, 15].map((age, index) => ({
  latitude: 50 + index / 10,
  longitude: 8 + index / 10,
  time: now - age,
  breakBefore: false,
}));
function summary(now, overrides = {}) {
  return {
    id: firstId,
    label: 'BAW123',
    target: { kind: 'callsign', value: 'BAW123' },
    trackingTarget: { kind: 'hex', value: 'ABC123' },
    status: 'tracking',
    createdAt: now - 60,
    updatedAt: now,
    lastPollAt: now,
    nextPollAt: now + 15,
    landedAt: null,
    expiresAt: null,
    airborneSeen: true,
    flight: normalFlight(now),
    time: now,
    source: 'ADSB.lol',
    lastError: null,
    pointCount: 3,
    sampled: false,
    ...overrides,
  };
}
const backend = () => ({
  ids: [firstId],
  overrides: {},
  listFailure: false,
  detailHandler: null,
  postHandler: null,
});

async function prepare(page, state = backend(), frozenTime = new Date()) {
  const stateLocal = state;

  const requests = {
    target: [],
    area: [],
    list: [],
    detail: [],
    saves: [],
    removes: [],
    unexpected: [],
  };
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.addInitScript(() => {
    document.addEventListener(
      'load',
      (event) => {
        if (
          event.target.tagName !== 'SCRIPT'
          || !window.L?.Map
          || window.testFollowedMapHook
        ) return;
        window.testFollowedMapHook = true;
        window.L.Map.addInitHook(function testCallback() {
          window.testFollowedTestMap = this;
        });
      },
      true,
    );
  });
  await page.clock.install({ time: frozenTime });
  await page.clock.pauseAt(frozenTime);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      if (url.hostname === 'tile.openstreetmap.org') return route.fulfill({ contentType: 'image/png', body: png });
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
    const getSummary = (id) => summary(now, {
      ...(id === secondId
        ? {
          id,
          label: 'DLH456',
          createdAt: now - 120,
          target: { kind: 'callsign', value: 'DLH456' },
          trackingTarget: { kind: 'hex', value: 'DEF456' },
          flight: {
            ...normalFlight(now),
            icao24: 'def456',
            callsign: 'DLH456',
            latitude: 48.2,
            longitude: 10.2,
          },
        }
        : {}),
      ...stateLocal.overrides,
    });
    const getDetail = (id) => ({
      ...getSummary(id),
      trail:
        stateLocal.overrides.pointCount === 0
          ? []
          : recordedTrail(now).map((point) => (id === secondId
            ? {
              ...point,
              latitude: point.latitude - 2,
              longitude: point.longitude + 2,
            }
            : point)),
    });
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
          updatedAt: '2026-10-31T00:00:00Z',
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
            flightNumber: 'BA123',
            callsign: 'BAW123',
            origin: null,
            destination: null,
          },
          retrievedAt: now,
        },
      });
    }
    if (url.pathname === '/api/target') {
      requests.target.push(url);
      return route.fulfill({
        json: {
          flights: [normalFlight(now)],
          time: now,
          source: 'ADSB.lol',
          stale: false,
        },
      });
    }
    if (url.pathname === '/api/flights') {
      requests.area.push(url);
      if (stateLocal.explore) {
        return route.fulfill({
          json: {
            flights: [normalFlight(now)],
            time: now,
            source: 'OpenSky Network',
            stale: false,
          },
        });
      }
      return route.fulfill({
        status: 503,
        json: { message: 'Area polling is forbidden in this suite.' },
      });
    }
    if (url.pathname === '/api/followed' && request.method() === 'GET') {
      requests.list.push(url);
      return route.fulfill(
        stateLocal.listFailure
          ? { status: 503, json: { message: 'Shared recordings unavailable.' } }
          : {
            json: {
              watches: stateLocal.ids.map(
                url.searchParams.get('trails') === '1' ? getDetail : getSummary,
              ),
              serverTime: now,
              retentionSeconds: 3600,
            },
          },
      );
    }
    if (url.pathname === '/api/followed' && request.method() === 'POST') {
      requests.saves.push(request.postDataJSON());
      if (!stateLocal.ids.includes(firstId)) stateLocal.ids.push(firstId);
      const detail = getDetail(firstId);
      if (stateLocal.postHandler) return stateLocal.postHandler(route, detail);
      return route.fulfill({ status: 201, json: detail });
    }
    const match = url.pathname.match(/^\/api\/followed\/([^/]+)$/);
    if (match && request.method() === 'DELETE') {
      requests.removes.push(match[1]);
      stateLocal.ids = stateLocal.ids.filter((id) => id !== match[1]);
      return route.fulfill({ json: { removed: true } });
    }
    if (match && request.method() === 'GET') {
      requests.detail.push(match[1]);
      const detail = getDetail(match[1]);
      if (stateLocal.detailHandler) return stateLocal.detailHandler(route, detail);
      return route.fulfill({ json: detail });
    }
    requests.unexpected.push(`${request.method()} ${url.pathname}`);
    return route.fulfill({
      status: 503,
      json: { message: 'No test fixture for this API.' },
    });
  });
  await page.goto('/');
  await expect(page.locator('#tracking-followed')).toHaveText('Followed flights');
  await expect.poll(() => requests.list.length).toBeGreaterThan(0);
  if (stateLocal.ids.length && !stateLocal.listFailure) {
    // Startup restores a detail before opening shared mode. Do not race it with
    // a tab or row click that would start a second selection/read.
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('#followed-detail-note')).toContainText(
      /observed historical path/i,
    );
  }
  return requests;
}

async function openSaved(page, id = firstId) {
  if (
    (await page.locator('#tracking-followed').getAttribute('aria-pressed'))
    !== 'true'
  ) {
    await page.locator('#tracking-followed').click();
  }
  await expect(page.locator('#followed-panel')).toBeVisible();
  const row = page.locator(`[data-watch-id="${id}"]`);
  await expect(row).toBeVisible();
  if ((await row.getAttribute('aria-pressed')) !== 'true') await row.click();
  await expect(page.locator('#followed-detail-note')).toContainText(
    /observed historical path/i,
  );
}
async function painted(page, aircraft = false) {
  // Leaflet uses a non-interactive canvas for trails, not path.leaflet-interactive.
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
}
async function expectPainted(page, expected, aircraft = false) {
  await expect
    .poll(async () => {
      // Async reads can finish after the first tick; keep flushing queued RAF draws.
      await page.clock.runFor(50);
      return painted(page, aircraft);
    })
    .toBe(expected);
}
async function expectRecordedPaths(page, ids) {
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate(() => {
        const paths = [];
        window.testFollowedTestMap.eachLayer((layer) => {
          if (layer instanceof window.L.Polyline && !layer.options.trailHalo) {
            paths.push({
              id: layer.options.trailWatchId,
              points: layer.getLatLngs().map((point) => [point.lat, point.lng]),
            });
          }
        });
        return paths.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      });
    })
    .toEqual(
      [...ids].sort().map((id) => ({
        id,
        points: [0, 1, 2].map((index) => [
          (id === secondId ? 48 : 50) + index / 10,
          (id === secondId ? 10 : 8) + index / 10,
        ]),
      })),
    );
}
async function expectMap(page, { aircraft, trail }) {
  await page.clock.runFor(50);
  await expectPainted(page, aircraft, true);
  await expectPainted(page, trail);
}

async function expectLastKnown(
  page,
  { stale = true, callsign = 'BAW123', coordinates = '50.2000°, 8.2000°' } = {},
) {
  await expectMap(page, { aircraft: true, trail: true });
  await expect(page.locator('#detail-card h2')).toHaveText(callsign);
  await expect(page.locator('#position-tab')).toHaveText(
    stale ? 'Last known position' : 'Live position',
  );
  await expect(page.locator('#detail-card .stale-aircraft')).toHaveCount(
    stale ? 1 : 0,
  );
  if (stale) {
    await expect(page.locator('#detail-card .stale-aircraft')).toContainText(
      'LAST KNOWN · NOT LIVE',
    );
    await expect(page.locator('#detail-panel')).toContainText(
      'Current altitude, speed and flight state are unavailable.',
    );
    await expect(page.locator('#detail-panel')).toContainText(coordinates);
    await expect(page.locator('#detail-panel .metrics')).toHaveCount(0);
    await expect(page.locator('#detail-panel')).not.toContainText(
      /IN THE AIR|Squawk|kts|ft\/min/,
    );
  } else {
    await expect(page.locator('#detail-panel .metrics')).toBeVisible();
  }
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.locator('canvas.aircraft-canvas').evaluateAll((canvases) => {
        const swatch = document.createElement('canvas').getContext('2d');
        swatch.fillStyle = getComputedStyle(document.documentElement)
          .getPropertyValue('--aircraft-stale')
          .trim();
        swatch.fillRect(0, 0, 1, 1);
        const [r, g, b] = swatch.getImageData(0, 0, 1, 1).data;
        return canvases.some((canvas) => {
          const pixels = canvas
            .getContext('2d')
            .getImageData(0, 0, canvas.width, canvas.height).data;
          return Array.from(
            { length: Math.ceil(pixels.length / 4) },
            (_, iterationIndex) => iterationIndex * 4,
          ).some(
            (i) => pixels[i] === r
              && pixels[i + 1] === g
              && pixels[i + 2] === b
              && pixels[i + 3] === 255,
          );
        });
      });
    })
    .toBe(stale);
}
function expectNoFallback(requests, targetCount = 0) {
  expect(requests.list.every((url) => url.searchParams.get('trails') === '1')).toBe(
    true,
  );
  expect(requests.target).toHaveLength(targetCount);
  expect(requests.area).toHaveLength(0);
  expect(requests.unexpected).toEqual([]);
}

[
  ['callsign', 'BAW123'],
  ['registration', 'G-ABCD'],
  ['hex', 'abc123'],
].forEach((iterationValue) => {
  const [kind, value] = iterationValue;

  test(`finding a ${kind} automatically saves and opens the shared recording without a target preview`, async ({
    page,
  }) => {
    const state = backend();
    state.ids = [];
    const requests = await prepare(page, state);
    await expect(page.locator('#save-followed')).toBeHidden();
    await page.locator('#trip-kind').selectOption(kind);
    await page.locator('#trip-query').fill(value);
    await page
      .locator('#trip-form')
      .getByRole('button', { name: 'Find flight', exact: true })
      .click();
    await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
    await expect(page.locator('#save-followed')).toBeHidden();
    await expect(page.locator('#followed-panel')).toBeVisible();
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(requests.saves).toHaveLength(1);
    expect(requests.saves[0]).toMatchObject({ kind, value: value.toUpperCase() });
    expect(
      Object.keys(requests.saves[0]).every((key) => ['kind', 'value', 'label'].includes(key)),
    ).toBe(true);
    expect(requests.detail).toEqual([]); // The successful POST already supplied fresh detail.
    await expectMap(page, { aircraft: true, trail: true });
    const reads = requests.list.length;
    await page.clock.runFor(45000);
    await expect.poll(() => requests.list.length).toBeGreaterThan(reads);
    expectNoFallback(requests);
  });
});

test('successful collection polling runs every five seconds without another selected detail GET', async ({
  page,
}) => {
  const requests = await prepare(page);
  const reads = requests.list.length;
  expect(requests.detail).toEqual([firstId]);
  await page.clock.runFor(4999);
  expect(requests.list).toHaveLength(reads);
  await page.clock.runFor(1);
  await expect.poll(() => requests.list.length).toBe(reads + 1);
  await expect(
    page.locator(`[data-watch-id="${firstId}"] .followed-status`),
  ).toHaveText('LIVE');
  await page.clock.runFor(4999);
  expect(requests.list).toHaveLength(reads + 1);
  await page.clock.runFor(1);
  await expect.poll(() => requests.list.length).toBe(reads + 2);
  await expect(
    page.locator(`[data-watch-id="${firstId}"] .followed-status`),
  ).toHaveText('LIVE');
  expect(requests.detail).toEqual([firstId]);
  expect(requests.list.every((url) => url.search === '?trails=1')).toBe(true);
  expectNoFallback(requests);
});

test('the app clock ages cached cards without a collection read or replacing their DOM', async ({
  page,
}) => {
  const state = backend();
  const frozenTime = new Date('2026-11-03T12:00:00Z');
  const now = frozenTime.getTime() / 1000;
  state.overrides = { flight: normalFlight(now - 29), time: now - 29 };
  const requests = await prepare(page, state, frozenTime);
  const row = page.locator(`[data-watch-id="${firstId}"]`);
  await expect(row.locator('.followed-status')).toHaveText('LIVE');
  await expect(row.locator('.followed-metrics')).toContainText(/ABC123.*ft.*kts/);
  await expect(row.locator('.followed-points')).toContainText('3 observed points');
  const reads = requests.list.length;
  await row.evaluate((button) => {
    window.testCachedFollowedRow = button;
    window.testFollowedListReplacements = 0;
    new MutationObserver((records) => {
      window.testFollowedListReplacements += records.length;
    }).observe(document.querySelector('#followed-list'), { childList: true });
  });
  await page.clock.runFor(1100);
  await expect(row.locator('.followed-status')).toHaveText('LAST KNOWN · NOT LIVE');
  await expect(row.locator('.followed-metrics')).toContainText(/ABC123.*30s ago/);
  await page.clock.runFor(1000);
  await expect(row.locator('.followed-metrics')).toContainText(/31s ago/);
  expect(
    await row.evaluate((button) => button === window.testCachedFollowedRow),
  ).toBe(true);
  expect(await page.evaluate(() => window.testFollowedListReplacements)).toBe(0);
  expect(requests.list).toHaveLength(reads);
  expect(requests.detail).toEqual([firstId]);
  expectNoFallback(requests);
});

test('reload and an independent browser context read the same backend list and explicitly fetch its recorded trail', async ({
  page,
  browser,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('[data-watch-id]')).toHaveCount(1);
  await expect.poll(() => requests.detail).toEqual([firstId]);
  await expectMap(page, { aircraft: true, trail: true });
  await page.reload();
  await expect(page.locator('#followed-detail-note')).toContainText(
    /observed historical path/i,
  );
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  expect(
    requests.detail.filter((id) => id === firstId).length,
  ).toBeGreaterThanOrEqual(2);
  const context = await browser.newContext({
    baseURL: origin,
    serviceWorkers: 'block',
  });
  try {
    const other = await context.newPage();
    const otherRequests = await prepare(other, state);
    await openSaved(other);
    await expect(other.locator('#followed-list')).toContainText('BAW123');
    await expectMap(other, { aircraft: true, trail: true });
    expect(otherRequests.detail).toEqual([firstId]);
    expectNoFallback(otherRequests);
  } finally {
    await context.close();
  }
  expectNoFallback(requests);
});

test('saved historical trails survive a telemetry gap, landing and closing aircraft details', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  state.overrides = {
    flight: null,
    time: null,
    lastError: 'No current position available.',
  };
  await page.locator('#followed-refresh').click();
  await expect(page.locator('#followed-detail-note')).toContainText(
    'No current position available.',
  );
  // Legacy fixtures omit lastKnown: retain the previously observed top-level flight.
  await expectLastKnown(page);
  const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
  state.overrides = {
    status: 'landed',
    flight: null,
    time: null,
    landedAt: now - 60,
    expiresAt: now + 3540,
  };
  await page.locator('#followed-refresh').click();
  await expect(page.locator('#followed-detail-note')).toContainText(
    /landed.*1 hour/i,
  );
  await expectMap(page, { aircraft: false, trail: true });
  await expect(page.locator('#followed-detail-note')).toContainText(
    /not a live current path/i,
  );
  // Refresh current fleet telemetry, then reopen the detail before closing it.
  state.overrides = {};
  await page.locator('#followed-refresh').click();
  await expectMap(page, { aircraft: true, trail: true });
  await page.locator(`[data-watch-id="${firstId}"]`).click();
  await expect(page.locator('#detail-card')).toBeVisible();
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectMap(page, { aircraft: true, trail: true });
  expectNoFallback(requests);
});

test('every saved-detail read keeps expired telemetry as last-known with its recorded path', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
  // Fixed old timestamps must not be regenerated as fresh by the request fixture.
  state.overrides = {
    flight: normalFlight(now - 120),
    time: now - 120,
    lastPollAt: now - 120,
  };
  const reads = requests.detail.length;
  await page.locator(`[data-watch-id="${firstId}"]`).click();
  await expect.poll(() => requests.detail.length).toBe(reads + 1);
  await expectLastKnown(page);
  await page.clock.runFor(15000);
  await expectLastKnown(page);
  await expect(page.locator('#followed-detail-note')).toContainText(
    /observed historical path/i,
  );
  expectNoFallback(requests);
});

test('a backend list failure retains red last-known aircraft, reports the error, and never falls back to target or area polling', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  state.listFailure = true;
  await page.locator('#followed-refresh').click();
  await expect(page.locator('#followed-list').getByRole('alert')).toHaveText(
    'Shared recordings unavailable.',
  );
  const cachedRow = page.locator(`[data-watch-id="${firstId}"]`);
  await expect(cachedRow).toHaveAttribute('aria-pressed', 'true');
  await expect(cachedRow.locator('.followed-status')).toHaveText(
    'LAST KNOWN · NOT LIVE',
  );
  await expect(cachedRow.locator('.followed-points')).toContainText(
    '3 observed points',
  );
  await expectLastKnown(page);
  await page.clock.runFor(45000);
  await expectLastKnown(page);
  state.listFailure = false;
  await page.clock.runFor(15000);
  await page.locator('#followed-refresh').click();
  await expectLastKnown(page, { stale: false });
  expectNoFallback(requests);
});

test('freshness expiry without another observation keeps a red last-known marker and recovers normally', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
  state.overrides = { flight: normalFlight(now), time: now, lastPollAt: now };
  await page.clock.runFor(31000);
  await expectLastKnown(page);
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  state.overrides = {};
  await page.locator('#followed-refresh').click();
  await expectLastKnown(page, { stale: false });
  expectNoFallback(requests);
});

[null, 'Provider unavailable.'].forEach((iterationValue) => {
  const lastError = iterationValue;

  test(`an API lastKnown observation restores a stale aircraft without a browser cache: ${lastError || 'no data'}`, async ({
    page,
  }) => {
    const state = backend();
    const observed = Math.floor(Date.now() / 1000) - 120;
    state.overrides = {
      flight: null,
      time: null,
      lastError,
      lastKnown: { flight: normalFlight(observed), time: observed },
    };
    const requests = await prepare(page, state);
    await expectLastKnown(page);
    await page.reload();
    await openSaved(page);
    await expectLastKnown(page);
    state.overrides = {};
    await page.locator('#followed-refresh').click();
    await expectLastKnown(page, { stale: false });
    expectNoFallback(requests);
  });
});

test('explicit row selection restores overview and retains last-known details through a detail failure and recovery', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await page.locator('#follow-button').click();
  state.detailHandler = (route) => route.fulfill({
    status: 503,
    json: { message: 'Recording detail unavailable.' },
  });
  await page.locator(`[data-watch-id="${firstId}"]`).click();
  await expect(page.locator('#followed-list').getByRole('alert')).toHaveText(
    'Recording detail unavailable.',
  );
  expect(requests.detail).toEqual([firstId, firstId]);
  await expect(
    page.locator(`[data-watch-id="${firstId}"] .followed-status`),
  ).toHaveText('LAST KNOWN · NOT LIVE');
  await expectLastKnown(page);
  await expect(page.locator('#follow-button')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  state.detailHandler = null;
  await page.clock.runFor(15000);
  await expectLastKnown(page, { stale: false });
  await expect(page.locator('#follow-button')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expectNoFallback(requests);
});

test('offline retains red last-known aircraft and camera intent without polling and recovers online', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await page.locator('#follow-button').click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
  });
  await expectLastKnown(page);
  const reads = requests.list.length;
  await page.clock.runFor(45000);
  expect(requests.list).toHaveLength(reads);
  await expect(page.locator('#follow-button')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expectLastKnown(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
  await expectLastKnown(page, { stale: false });
  expectNoFallback(requests);
});

test('a retained last-known aircraft remains selectable while offline', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
  });
  await expectLastKnown(page);
  const detailReads = requests.detail.length;
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectPainted(page, true, true);
  await page.getByRole('button', { name: 'View BAW123', exact: true }).click();
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expectLastKnown(page);
  expect(requests.detail).toHaveLength(detailReads);
  expectNoFallback(requests);
});

test('a never-observed waiting watch has no fabricated aircraft or current readings', async ({
  page,
}) => {
  const state = backend();
  state.overrides = {
    status: 'waiting',
    flight: null,
    time: null,
    lastKnown: null,
    airborneSeen: false,
    pointCount: 0,
  };
  state.detailHandler = (route, detail) => route.fulfill({ json: { ...detail, trail: [] } });
  const requests = await prepare(page, state);
  await expect(page.locator('#followed-detail-note')).toContainText(
    'No assigned aircraft is inferred.',
  );
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectMap(page, { aircraft: false, trail: false });
  await page.clock.runFor(45000);
  await expectMap(page, { aircraft: false, trail: false });
  expectNoFallback(requests);
});

test('removing the selected shared recording deletes it and clears both aircraft and historical trail', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  await page.locator(`[data-remove-watch="${firstId}"]`).click();
  await expect(page.locator('#followed-list')).toContainText(
    'No followed flights recorded.',
  );
  expect(requests.removes).toEqual([firstId]);
  expect(state.ids).toEqual([]);
  await expectMap(page, { aircraft: false, trail: false });
  await expect(page.locator('#followed-detail-note')).toBeHidden();
  await page.locator('#followed-refresh').click();
  await expect(page.locator('[data-watch-id]')).toHaveCount(0);
  await expectMap(page, { aircraft: false, trail: false });
  expectNoFallback(requests);
});

test('a late detail response for an old selection cannot overwrite the newly selected recording', async ({
  page,
}) => {
  const state = backend();
  state.ids.push(secondId);
  let release;
  let delivered;
  let held;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const oldResponseDelivered = new Promise((resolve) => {
    delivered = resolve;
  });
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: true, trail: true });
  state.detailHandler = async (route, detail) => {
    if (detail.id === firstId) {
      held = detail;
      await gate;
    }
    await route.fulfill({ json: detail });
    if (detail.id === firstId) delivered();
  };
  await page.locator(`[data-watch-id="${firstId}"]`).click();
  await expect.poll(() => held?.id).toBe(firstId);
  await page.locator(`[data-watch-id="${secondId}"]`).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expectMap(page, { aircraft: true, trail: true });
  release();
  await oldResponseDelivered;
  await page.clock.runFor(100);
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#detail-panel')).toContainText('48.2000°');
  await expectRecordedPaths(page, [firstId, secondId]);
  expectNoFallback(requests);
});

test('returning to the followed tab restores the selected landed historical path without another row click', async ({
  page,
}) => {
  const state = backend();
  const now = Math.floor(Date.now() / 1000);
  state.overrides = {
    status: 'landed',
    flight: null,
    time: null,
    landedAt: now - 60,
    expiresAt: now + 3540,
  };
  const requests = await prepare(page, state);
  await openSaved(page);
  await expectMap(page, { aircraft: false, trail: true });
  const detailReads = requests.detail.length;
  await page.locator('#tracking-personal').click();
  await expect(page.locator('#trip-form')).toBeVisible();
  await expectMap(page, { aircraft: false, trail: false });
  await page.locator('#tracking-followed').click();
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#followed-detail-note')).toContainText(
    /landed.*1 hour/i,
  );
  await expectMap(page, { aircraft: false, trail: true });
  expect(requests.detail).toHaveLength(detailReads);
  expectNoFallback(requests);
});

test('selecting another saved recording retains the fleet and all cached trails while its detail read is pending', async ({
  page,
}) => {
  const state = backend();
  state.ids.push(secondId);
  let release;
  let held = false;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  state.detailHandler = async (route, detail) => {
    if (detail.id === secondId) {
      held = true;
      await gate;
    }
    await route.fulfill({ json: detail });
  };
  const requests = await prepare(page, state);
  await openSaved(page);
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expectMap(page, { aircraft: true, trail: true });
  await expectRecordedPaths(page, [firstId, secondId]);
  await page.locator(`[data-watch-id="${secondId}"]`).click();
  await expect.poll(() => held).toBe(true);
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expectMap(page, { aircraft: true, trail: true });
  await expectRecordedPaths(page, [firstId, secondId]);
  await expect(page.locator('#detail-card')).toBeHidden();
  release();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expectMap(page, { aircraft: true, trail: true });
  await expectRecordedPaths(page, [firstId, secondId]);
  expectNoFallback(requests);
});

test('a late save response cannot steal an explicit saved-recording selection made while the POST was pending', async ({
  page,
}) => {
  const state = backend();
  state.ids = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  state.postHandler = async (route, detail) => {
    await gate;
    await route.fulfill({ status: 201, json: detail });
  };
  const requests = await prepare(page, state);
  await page.locator('#trip-kind').selectOption('callsign');
  await page.locator('#trip-query').fill('BAW123');
  await page
    .locator('#trip-form')
    .getByRole('button', { name: 'Find flight', exact: true })
    .click();
  await expect.poll(() => requests.saves.length).toBe(1);
  expect(requests.saves[0]).toMatchObject({ kind: 'callsign', value: 'BAW123' });
  // B appears on the backend while A's automatic save response is still held.
  state.ids.push(secondId);
  await page.locator('#tracking-followed').click();
  await page.locator('#followed-refresh').click();
  await openSaved(page, secondId);
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expectMap(page, { aircraft: true, trail: true });
  const savedResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/followed'
      && response.request().method() === 'POST',
  );
  release();
  const response = await savedResponse;
  await response.finished();
  await page.clock.runFor(100);
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect(page.locator('#detail-panel')).toContainText('48.2000°');
  await expectMap(page, { aircraft: true, trail: true });
  expectNoFallback(requests);
});

test('Track this flight saves the route callsign directly without previewing a target', async ({
  page,
}) => {
  const state = backend();
  state.ids = [];
  const requests = await prepare(page, state);
  await page.locator('#trip-query').fill('BA123');
  await page.locator('#trip-form button').click();
  await page.getByRole('button', { name: 'Track this flight', exact: true }).click();
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(requests.saves).toEqual([
    expect.objectContaining({ kind: 'callsign', value: 'BAW123' }),
  ]);
  await expectMap(page, { aircraft: true, trail: true });
  expectNoFallback(requests);
});

test('an automatic save failure reports its outcome without silently starting a temporary preview', async ({
  page,
}) => {
  const state = backend();
  state.ids = [];
  state.postHandler = (route) => route.fulfill({
    status: 503,
    json: { message: 'Recording storage unavailable.' },
  });
  const requests = await prepare(page, state);
  await page.locator('#trip-kind').selectOption('callsign');
  await page.locator('#trip-query').fill('BAW123');
  await page.locator('#trip-form button').click();
  await expect(page.locator('#followed-save-status')).toContainText(
    /could not confirm|not saved/i,
  );
  await expect(page.locator('#followed-save-status')).toContainText(
    'Recording storage unavailable.',
  );
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectMap(page, { aircraft: false, trail: false });
  await page.clock.runFor(45000);
  expect(requests.saves).toHaveLength(1);
  expectNoFallback(requests);
});

test('Explore Follow aircraft saves the selected hex and switches to shared mode', async ({
  page,
}) => {
  const state = backend();
  state.ids = [];
  state.explore = true;
  const requests = await prepare(page, state);
  await page.locator('#tracking-explore').click();
  await page.getByRole('button', { name: 'View BAW123', exact: true }).click();
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(requests.saves).toEqual([
    expect.objectContaining({ kind: 'hex', value: 'abc123' }),
  ]);
  const areaReads = requests.area.length;
  await page.clock.runFor(45000);
  expect(requests.area).toHaveLength(areaReads);
  expect(requests.target).toEqual([]);
  expect(requests.unexpected).toEqual([]);
  await expectMap(page, { aircraft: true, trail: true });
});

test('saved selection and camera intent survive periodic refreshes, gaps and an explicit mode click', async ({
  page,
}) => {
  const state = backend();
  state.ids.push(secondId);
  const requests = await prepare(page, state);
  await openSaved(page, secondId);
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await expect(page.locator('#follow-button')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await page.clock.runFor(15000);
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  state.overrides = {
    flight: null,
    time: null,
    lastError: 'No current position available.',
  };
  await page.clock.runFor(15000);
  await expectLastKnown(page, {
    callsign: 'DLH456',
    coordinates: '48.2000°, 10.2000°',
  });
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  state.overrides = {};
  await page.clock.runFor(15000);
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await page.locator('#tracking-followed').click();
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await page.locator('#follow-button').click();
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  await page.clock.runFor(15000);
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  state.overrides = { flight: null, time: null, lastError: 'Provider unavailable.' };
  await page.clock.runFor(15000);
  await expectLastKnown(page, {
    callsign: 'DLH456',
    coordinates: '48.2000°, 10.2000°',
  });
  await expect(page.locator('#follow-button')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  state.overrides = {};
  await page.clock.runFor(15000);
  await expectLastKnown(page, { stale: false, callsign: 'DLH456' });
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  expect(requests.removes).toEqual([]);
  expect(state.ids).toContain(secondId);
  expectNoFallback(requests);
});

[
  secondId,
  '00000000-0000-4000-8000-000000000099',
  '{"id":"cached-path","trail":[1,2,3]}',
].forEach((iterationValue) => {
  const pointer = iterationValue;

  test(`startup restores only a valid backend selection pointer: ${pointer}`, async ({
    page,
  }) => {
    const state = backend();
    state.ids.push(secondId);
    await page.addInitScript(
      (value) => localStorage.setItem('waypoint.followed-flight', value),
      pointer,
    );
    const requests = await prepare(page, state);
    const expected = pointer === secondId ? secondId : firstId;
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator(`[data-watch-id="${expected}"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect.poll(() => requests.detail).toEqual([expected]);
    await expectMap(page, { aircraft: true, trail: true });
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('waypoint.followed-flight')))
      .toBe(expected);
    expectNoFallback(requests);
  });
});
