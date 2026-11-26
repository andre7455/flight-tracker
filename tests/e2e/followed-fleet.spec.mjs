import { test, expect } from '@playwright/test';

// Synthetic collection records supply every watch's recorded path and fleet telemetry.
const origin = 'http://127.0.0.1:3099';
const epoch = Date.parse('2026-11-03T12:00:00Z');
const firstId = '00000000-0000-4000-8000-000000000001';
const secondId = '00000000-0000-4000-8000-000000000002';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const aircraft = [
  {
    id: firstId,
    icao24: 'abc123',
    callsign: 'BAW123',
    latitude: 50,
    longitude: 8,
  },
  {
    id: secondId,
    icao24: 'def456',
    callsign: 'DLH456',
    latitude: 40,
    longitude: -70,
  },
];
const backend = () => ({
  ids: [firstId, secondId],
  overrides: {},
  failure: false,
  listFailure: false,
  detailFailure: false,
});
function summary(id, now, state) {
  const item = aircraft.find((itemLocal) => itemLocal.id === id) || aircraft[0];
  const record = {
    id,
    label: item.callsign,
    target: { kind: 'callsign', value: item.callsign },
    trackingTarget: { kind: 'hex', value: item.icao24.toUpperCase() },
    status: 'tracking',
    createdAt: now - (id === firstId ? 60 : 120),
    updatedAt: now,
    lastPollAt: now,
    nextPollAt: now + 15,
    landedAt: null,
    expiresAt: null,
    airborneSeen: true,
    time: now,
    source: 'ADSB.lol',
    lastError: null,
    pointCount: 3,
    sampled: false,
    flight: {
      icao24: item.icao24,
      callsign: item.callsign,
      country: 'Test country',
      latitude: item.latitude,
      longitude: item.longitude,
      altitude: 10000,
      velocity: 200,
      heading: 90,
      verticalRate: 0,
      onGround: false,
      lastPosition: now,
      lastContact: now,
      squawk: '1000',
    },
  };
  record.lastKnown = { flight: { ...record.flight }, time: record.time };
  const override = state.overrides[id];
  return {
    ...record,
    ...(typeof override === 'function' ? override(record, now) : override),
  };
}

function recordedTrail(item, now, offset = 0.3, spacing = 0.1) {
  return [60, 45, 15].map((age, index) => ({
    latitude: item.latitude - offset + index * spacing,
    longitude: item.longitude - offset + index * spacing,
    time: now - age,
    breakBefore: false,
  }));
}

function recordedWatch(id, now, state) {
  const record = summary(id, now, state);
  const item = aircraft.find((itemLocal) => itemLocal.id === id) || aircraft[0];
  return {
    ...record,
    trail:
      state.trails?.[id]
      || (id === firstId && state.trail)
      || (record.pointCount === 0 ? [] : recordedTrail(item, now)),
  };
}

async function prepare(page, state = backend()) {
  const stateLocal = state;

  const requests = {
    list: [],
    detail: [],
    saves: [],
    removes: [],
    forbidden: [],
    unexpected: [],
  };
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  await page.addInitScript(() => {
    document.addEventListener(
      'load',
      (event) => {
        if (
          event.target.tagName !== 'SCRIPT'
          || !window.L?.Map
          || window.testFleetTestHook
        ) return;
        window.testFleetTestHook = true;
        window.L.Map.addInitHook(function testCallback() {
          window.testFleetTestMap = this;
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
    const now = await page.evaluate(() => Date.now() / 1000);
    if (url.pathname === '/api/config' && method === 'GET') {
      return route.fulfill({
        json: {
          refreshInterval: 15000,
          personalTrackingDefault: true,
          followedFlightsEnabled: true,
          historyEnabled: false,
        },
      });
    }
    if (url.pathname === '/api/airports' && method === 'GET') {
      return route.fulfill({
        json: {
          airports: stateLocal.airports || [],
          total: stateLocal.airports?.length || 0,
          source: 'OurAirports',
          updatedAt: '2026-11-03T00:00:00Z',
        },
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
    if (url.pathname === '/api/route' && method === 'GET') {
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
    if (['/api/target', '/api/flights'].includes(url.pathname)) {
      requests.forbidden.push(`${method} ${url.pathname}`);
      return route.fulfill({
        status: 503,
        json: { message: 'Provider reads forbidden in fleet tests.' },
      });
    }
    if (url.pathname === '/api/followed' && method === 'GET') {
      requests.list.push(url);
      return route.fulfill(
        stateLocal.failure || stateLocal.listFailure
          ? { status: 503, json: { message: 'Shared recordings unavailable.' } }
          : {
            json: {
              watches: stateLocal.ids.map((id) => (url.searchParams.get('trails') === '1'
                ? recordedWatch(id, now, stateLocal)
                : summary(id, now, stateLocal))),
              serverTime: now,
              retentionSeconds: 3600,
            },
          },
      );
    }
    if (url.pathname === '/api/followed' && method === 'POST') requests.saves.push(request.postDataJSON());
    const match = url.pathname.match(/^\/api\/followed\/([^/]+)$/);
    if (match && method === 'GET') {
      requests.detail.push(match[1]);
      if (stateLocal.failure || stateLocal.detailFailure) {
        return route.fulfill({
          status: 503,
          json: { message: 'Shared recordings unavailable.' },
        });
      }
      return route.fulfill({ json: recordedWatch(match[1], now, stateLocal) });
    }
    if (match && method === 'DELETE') {
      requests.removes.push(match[1]);
      stateLocal.ids = stateLocal.ids.filter((id) => id !== match[1]);
      return route.fulfill({ json: { removed: true } });
    }
    requests.unexpected.push(`${method} ${url.pathname}`);
    return route.fulfill({
      status: 503,
      json: { message: 'No test fixture for this API.' },
    });
  });
  await page.goto('/');
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expect.poll(() => requests.detail).toEqual([firstId]);
  await page.clock.runFor(100);
  return requests;
}
async function refresh(page, requests) {
  const reads = requests.list.length;
  await page.locator('#followed-refresh').click();
  await expect.poll(() => requests.list.length).toBeGreaterThan(reads);
  await page.clock.runFor(100);
}
async function expectRows(page, count = 2) {
  await expect(page.locator('#list-heading-label')).toHaveText('FOLLOWED AIRCRAFT');
  await expect(page.locator('#flight-count')).toHaveText(String(count));
  await expect(page.locator('#flight-list [data-icao]')).toHaveCount(count);
}
async function expectFleet(page, visible = [true, true], items = aircraft) {
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate((itemsLocal) => {
        const map = window.testFleetTestMap;
        const canvas = document.querySelector('canvas.aircraft-canvas');
        if (!map || !canvas) return [];
        const rect = canvas.getBoundingClientRect();
        const mapRect = map.getContainer().getBoundingClientRect();
        const ratio = canvas.width / rect.width;
        return itemsLocal.map((item) => {
          const p = map.latLngToContainerPoint([item.latitude, item.longitude]);
          if (!map.getBounds().contains([item.latitude, item.longitude])) return false;
          const x = Math.round((mapRect.left + p.x - rect.left) * ratio);
          const y = Math.round((mapRect.top + p.y - rect.top) * ratio);
          if (x < 10 || y < 10 || x + 10 >= canvas.width || y + 10 >= canvas.height) return false;
          const pixels = canvas
            .getContext('2d')
            .getImageData(x - 10, y - 10, 20, 20).data;
          return pixels.some((value, index) => index % 4 === 3 && value > 0);
        });
      }, items);
    })
    .toEqual(visible);
}
async function expectOverview(page, items = aircraft, positions = items) {
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await expectFleet(page, [true, true], items);
  await expect
    .poll(() => page.evaluate((itemsLocal) => {
      const map = window.testFleetTestMap;
      const rect = map.getContainer().getBoundingClientRect();
      const detail = document
        .querySelector('#detail-card')
        .getBoundingClientRect();
      return itemsLocal.every((item) => {
        const p = map.latLngToContainerPoint([item.latitude, item.longitude]);
        const x = rect.left + p.x;
        const y = rect.top + p.y;
        return (
          p.x >= 20
            && p.y >= 20
            && p.x <= rect.width - 20
            && p.y <= rect.height - 20
            && !(
              x >= detail.left - 10
              && x <= detail.right + 10
              && y >= detail.top - 10
              && y <= detail.bottom + 10
            )
        );
      });
    }, positions))
    .toBe(true);
}
async function expectPath(page, items = aircraft) {
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate(() => {
        const paths = [];
        window.testFleetTestMap.eachLayer((layer) => {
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
      items.map((item) => ({
        id: item.id,
        points: item.trail
          ? item.trail.map((point) => [point.latitude, point.longitude])
          : [0, 1, 2].map((index) => [
            item.latitude - 0.3 + index / 10,
            item.longitude - 0.3 + index / 10,
          ]),
      })),
    );
}
function expectOnlySavedReads(requests, removals = []) {
  expect(requests.list.length).toBeGreaterThan(0);
  expect(requests.list.every((url) => url.searchParams.get('trails') === '1')).toBe(
    true,
  );
  expect(requests.forbidden).toEqual([]);
  expect(requests.saves).toEqual([]);
  expect(requests.removes).toEqual(removals);
  expect(requests.unexpected).toEqual([]);
}
async function mapPoint(page, item) {
  return page.evaluate((itemLocal) => {
    const map = window.testFleetTestMap;
    const p = map.latLngToContainerPoint([itemLocal.latitude, itemLocal.longitude]);
    const rect = map.getContainer().getBoundingClientRect();
    return { x: rect.left + p.x, y: rect.top + p.y };
  }, item);
}

// Inspect the actual renderer data as well as its painted pixels: a stale label
// alone must not pass while the aircraft is still drawn in its normal color.
async function expectMarker(page, item, stale) {
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate(
        ({ item: itemLocal2, stale: staleLocal }) => {
          const map = window.testFleetTestMap;
          const markers = [];
          map.eachLayer((layer) => {
            if (layer.canvas?.classList.contains('aircraft-canvas')) {
              markers.push(
                ...layer.points.filter(
                  (point) => point.flight.icao24 === itemLocal2.icao24,
                ),
              );
            }
          });
          if (markers.length !== 1) return null;
          const { flight } = markers[0];
          const canvas = document.querySelector('canvas.aircraft-canvas');
          const rect = canvas.getBoundingClientRect();
          const mapRect = map.getContainer().getBoundingClientRect();
          const p = map.latLngToContainerPoint([
            itemLocal2.latitude,
            itemLocal2.longitude,
          ]);
          const ratio = canvas.width / rect.width;
          const x = Math.round((mapRect.left + p.x - rect.left) * ratio);
          const y = Math.round((mapRect.top + p.y - rect.top) * ratio);
          if (x < 6 || y < 6 || x + 6 >= canvas.width || y + 6 >= canvas.height) return null;
          const pixels = canvas
            .getContext('2d')
            .getImageData(x - 6, y - 6, 12, 12).data;
          let red = 0;
          Array.from(
            { length: Math.max(0, Math.ceil((pixels.length - 0) / 4)) },
            (_, iterationIndex) => 0 + iterationIndex * 4,
          ).forEach((i) => {
            if (
              pixels[i] > 170
              && pixels[i + 1] < 115
              && pixels[i + 2] < 135
              && pixels[i + 3] > 200
            ) red += 1;
          });
          return {
            stale: flight.stale === true,
            latitude: flight.latitude,
            longitude: flight.longitude,
            colorCorrect: staleLocal ? red >= 3 : red === 0,
          };
        },
        { item, stale },
      );
    })
    .toEqual({
      stale,
      latitude: item.latitude,
      longitude: item.longitude,
      colorCorrect: true,
    });
}

async function expectStaleDetails(page) {
  const status = page.locator('#detail-card .flight-state');
  await expect(status).toBeVisible();
  await expect(status).toContainText(/LAST KNOWN/i);
  await expect(status).toContainText(/\d+\s*(?:s|m|h|d) ago/i);
  await expect(page.locator('#detail-panel')).not.toContainText(
    /IN THE AIR|ON THE GROUND/,
  );
  await ['ALTITUDE', 'GROUND SPEED'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const label = iterationValue;

      const values = page
        .locator('#detail-panel .metrics > div')
        .filter({ hasText: label })
        .locator('.metric-value');
      await (
        await values.all()
      ).reduce(async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const value = iterationValueLocal;
        await expect(value).not.toContainText(/\d/);
      }, Promise.resolve());
    },
    Promise.resolve(),
  );
}

async function expectStaleTooltip(page, item) {
  const point = await mapPoint(page, item);
  await page.mouse.move(point.x, point.y);
  await expect(page.locator('.aircraft-tooltip')).toContainText(item.callsign);
  await expect(page.locator('.aircraft-tooltip')).toContainText(/LAST KNOWN/i);
  await expect(page.locator('.aircraft-tooltip')).toContainText(
    /(?:\d+\s*(?:s|m|h|second|minute|hour)|just now|ago)/i,
  );
  await expect(page.locator('.aircraft-tooltip')).not.toContainText(
    /32,808|389|IN THE AIR|On ground/,
  );
  await page.mouse.move(0, 0);
}

function historical(record, now, age = 90) {
  return {
    status: 'lost',
    flight: null,
    time: null,
    lastKnown: {
      time: now - age,
      flight: { ...record.flight, lastPosition: now - age, lastContact: now - age },
    },
  };
}

test('startup and a newly added fleet fit all current aircraft, while refresh preserves manual zoom', async ({
  page,
}) => {
  const state = backend();
  state.ids = [firstId];
  const requests = await prepare(page, state);
  await expectRows(page, 1);
  state.ids.push(secondId);
  await refresh(page, requests);
  await expectRows(page);
  await expectFleet(page);
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await page.evaluate(() => window.testFleetTestMap.setView([50, 8], 7, { animate: false }));
  const view = await page.evaluate(() => ({
    center: window.testFleetTestMap.getCenter(),
    zoom: window.testFleetTestMap.getZoom(),
  }));
  await refresh(page, requests);
  await expectRows(page);
  expect(
    await page.evaluate(() => ({
      center: window.testFleetTestMap.getCenter(),
      zoom: window.testFleetTestMap.getZoom(),
    })),
  ).toEqual(view);
  await page.locator('#followed-show-all').click();
  await expect(page.locator('#followed-show-all')).toHaveText('Show all aircraft');
  await expectFleet(page);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

test('a global fleet fits below zoom 2 and leaving for My flight restores normal map constraints', async ({
  page,
}) => {
  const state = backend();
  const globalFleet = [
    { ...aircraft[0], latitude: 65, longitude: -160 },
    { ...aircraft[1], latitude: -45, longitude: 160 },
  ];
  state.trails = Object.fromEntries(
    globalFleet.map((item) => [item.id, recordedTrail(item, epoch / 1000)]),
  );
  globalFleet.forEach((iterationValue) => {
    const item = iterationValue;

    state.overrides[item.id] = (record) => ({
      flight: {
        ...record.flight,
        latitude: item.latitude,
        longitude: item.longitude,
      },
    });
  });
  const requests = await prepare(page, state);
  await expectRows(page);
  await expectOverview(page, globalFleet);
  expect(await page.evaluate(() => window.testFleetTestMap.getZoom())).toBeLessThan(
    2,
  );
  expect(
    await page.evaluate(() => ({
      minZoom: window.testFleetTestMap.getMinZoom(),
      maxBounds: window.testFleetTestMap.options.maxBounds ?? null,
    })),
  ).toEqual({ minZoom: 0, maxBounds: null });

  await page.locator('#tracking-personal').click();
  await expect(page.locator('#tracking-personal')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.locator('#followed-panel')).toBeHidden();
  expect(
    await page.evaluate(() => {
      const map = window.testFleetTestMap;
      const bounds = window.L.latLngBounds(map.options.maxBounds);
      return {
        minZoom: map.getMinZoom(),
        south: bounds.getSouth(),
        west: bounds.getWest(),
        north: bounds.getNorth(),
        east: bounds.getEast(),
      };
    }),
  ).toEqual({
    minZoom: 2,
    south: -85,
    west: -180,
    north: 85,
    east: 180,
  });
  await page.evaluate(() => window.testFleetTestMap.setZoom(0, { animate: false }));
  expect(await page.evaluate(() => window.testFleetTestMap.getZoom())).toBe(2);

  await page.locator('#tracking-followed').click();
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expectOverview(page, globalFleet);
  expect(await page.evaluate(() => window.testFleetTestMap.getZoom())).toBeLessThan(
    2,
  );
  expect(
    await page.evaluate(() => window.testFleetTestMap.options.maxBounds ?? null),
  ).toBeNull();
  expectOnlySavedReads(requests);
});

test('mobile global fleet markers stay visible above the details card on entry and selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = backend();
  const globalFleet = [
    { ...aircraft[0], latitude: 65, longitude: -160 },
    { ...aircraft[1], latitude: -45, longitude: 160 },
  ];
  state.trails = Object.fromEntries(
    globalFleet.map((item) => [item.id, recordedTrail(item, epoch / 1000)]),
  );
  globalFleet.forEach((iterationValue) => {
    const item = iterationValue;

    state.overrides[item.id] = (record) => ({
      flight: {
        ...record.flight,
        latitude: item.latitude,
        longitude: item.longitude,
      },
    });
  });
  const requests = await prepare(page, state);
  await expect(page.locator('#detail-card')).toBeVisible();
  await expect(page.locator('#mobile-toggle')).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expectOverview(page, globalFleet);
  expect(await page.evaluate(() => window.testFleetTestMap.getZoom())).toBeLessThan(
    2,
  );

  const point = await mapPoint(page, globalFleet[1]);
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expectOverview(page, globalFleet);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  expect(requests.detail).toEqual([firstId, secondId]);
  expectOnlySavedReads(requests);
});

test('main list and map selection use existing watch details without losing either drawn aircraft', async ({
  page,
}) => {
  const requests = await prepare(page);
  await expectRows(page);
  await expectFleet(page);
  await expectPath(page);
  await page.locator('#flight-list [data-icao="def456"]').click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expectPath(page);
  await expectRows(page);
  await expectFleet(page);
  const point = await mapPoint(page, aircraft[0]);
  await page.mouse.move(point.x, point.y);
  await expect(page.locator('.aircraft-tooltip')).toContainText('BAW123');
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expect(page.locator(`[data-watch-id="${firstId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expectPath(page);
  await expectFleet(page);
  expect(requests.detail).toEqual([firstId, secondId, firstId]);
  expectOnlySavedReads(requests);
});

test('followed aircraft stay above overlapping airports with persistent callsigns and first click priority', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    window.testFleetPaint = { planes: [], labels: [] };
    ['fill', 'fillText'].forEach((iterationValue) => {
      const method = iterationValue;

      const native = CanvasRenderingContext2D.prototype[method];
      CanvasRenderingContext2D.prototype[method] = function testCallback(...args) {
        if (this.canvas.classList.contains('aircraft-canvas')) {
          const transform = this.getTransform();
          if (method === 'fill' && args[0] instanceof Path2D) {
            const ratio = this.canvas.width / this.canvas.getBoundingClientRect().width;
            window.testFleetPaint.planes.push(
              Math.hypot(transform.a, transform.b) / ratio,
            );
          } else if (method === 'fillText') {
            window.testFleetPaint.labels.push(String(args[0]));
          }
        }
        return native.apply(this, args);
      };
    });
  });
  const state = backend();
  state.airports = [
    ...aircraft.map((item, index) => ({
      icao: index ? 'KJFK' : 'EGLL',
      iata: index ? 'JFK' : 'LHR',
      name: `Overlap airport ${item.callsign}`,
      latitude: item.latitude,
      longitude: item.longitude,
      country: index ? 'US' : 'GB',
      municipality: 'Fixture city',
      type: 'large_airport',
      scheduledService: true,
    })),
    {
      icao: 'EINN',
      iata: 'SNN',
      name: 'Separate fixture airport',
      latitude: 48,
      longitude: -30,
      country: 'IE',
      municipality: 'Fixture city',
      type: 'large_airport',
      scheduledService: true,
    },
  ];
  const requests = await prepare(page, state);
  await expectOverview(page);
  await page.clock.runFor(500);
  await expect(page.locator('.airport-map-marker')).toHaveCount(3);
  await state.airports.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const airport = iterationValue;

    await expect(
      page.getByRole('button', {
        name: `Airport ${airport.icao}: ${airport.name}`,
        exact: true,
      }),
    ).toBeVisible();
  }, Promise.resolve());
  // No hover or list selection should be needed to paint either callsign.
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    window.testFleetPaint = { planes: [], labels: [] };
    window.testFleetTestMap.fire('move');
  });
  await page.clock.runFor(100);
  const paint = await page.evaluate(() => window.testFleetPaint);
  expect(paint.planes).toHaveLength(2);
  paint.planes.forEach((iterationValue) => {
    const scale = iterationValue;
    expect.soft(scale, 'followed plane scale').toBeGreaterThanOrEqual(0.9 - 1e-6);
  });
  aircraft.forEach((iterationValue) => {
    const item = iterationValue;

    expect
      .soft(
        paint.labels.some((text) => text.includes(item.callsign)),
        `${item.callsign} canvas badge`,
      )
      .toBe(true);
  });
  const panes = await page.evaluate(() => {
    const canvas = document.querySelector('canvas.aircraft-canvas');
    const aircraftPane = canvas.closest('.leaflet-pane');
    const airportPane = window.testFleetTestMap.getPane('airports');
    return {
      dedicated: aircraftPane !== window.testFleetTestMap.getPane('overlayPane'),
      aircraft: Number(getComputedStyle(aircraftPane).zIndex),
      airports: Number(getComputedStyle(airportPane).zIndex),
      pointerEvents: getComputedStyle(canvas).pointerEvents,
    };
  });
  expect.soft(panes.dedicated, 'dedicated aircraft pane').toBe(true);
  expect
    .soft(panes.aircraft, 'aircraft above airports')
    .toBeGreaterThan(panes.airports);
  expect.soft(panes.pointerEvents).toBe('none');

  // Decode Playwright's composited screenshot, not the aircraft canvas: canvas
  // pixels alone still pass when an airport is painted over the entire plane.
  const screenshot = await page
    .locator('#map')
    .screenshot({ type: 'png', scale: 'css', animations: 'disabled' });
  await testInfo.attach('followed-aircraft-over-airports', {
    body: screenshot,
    contentType: 'image/png',
  });
  const pigment = await page.evaluate(
    async ({ image, items }) => {
      const bitmap = new Image();
      const loaded = new Promise((resolve, reject) => {
        bitmap.onload = resolve;
        bitmap.onerror = reject;
      });
      bitmap.src = image;
      await loaded;
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.naturalWidth;
      canvas.height = bitmap.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const styles = getComputedStyle(document.documentElement);
      const colors = ['--aircraft-selected', '--aircraft'].map((name) => {
        const swatch = document.createElement('canvas').getContext('2d');
        swatch.fillStyle = styles.getPropertyValue(name).trim();
        swatch.fillRect(0, 0, 1, 1);
        return [...swatch.getImageData(0, 0, 1, 1).data].slice(0, 3);
      });
      return items.map((item, index) => {
        const p = window.testFleetTestMap.latLngToContainerPoint([
          item.latitude,
          item.longitude,
        ]);
        const pixels = ctx.getImageData(
          Math.round(p.x) - 8,
          Math.round(p.y) - 8,
          16,
          16,
        ).data;
        let count = 0;
        Array.from(
          { length: Math.max(0, Math.ceil((pixels.length - 0) / 4)) },
          (_, iterationIndex) => 0 + iterationIndex * 4,
        ).forEach((i) => {
          if (
            colors[index].every(
              (channel, offset) => Math.abs(channel - pixels[i + offset]) <= 10,
            )
          ) count += 1;
        });
        return count;
      });
    },
    {
      image: `data:image/png;base64,${screenshot.toString('base64')}`,
      items: aircraft,
    },
  );
  pigment.entries().forEach((iterationValue) => {
    const [index, count] = iterationValue;

    expect
      .soft(count, `${aircraft[index].callsign} composited aircraft pigment`)
      .toBeGreaterThanOrEqual(12);
  });

  await [aircraft[1], aircraft[0]].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const item = iterationValue;

      const point = await mapPoint(page, item);
      // Real mouse events must reach the aircraft even though the DOM target is an airport.
      await page.mouse.click(point.x, point.y);
      await expect(page.locator('#detail-card h2')).toHaveText(item.callsign);
      await expect(page.locator('#airport-card')).toBeHidden();
      await expectFleet(page);
    },
    Promise.resolve(),
  );
  expect(requests.detail).toEqual([firstId, secondId, firstId]);
  expectOnlySavedReads(requests);

  const airportReads = [];
  await page.route('**/api/airport-flights?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    airportReads.push(params.get('airport'));
    return route.fulfill({
      json: {
        airport: state.airports[2],
        direction: params.get('direction'),
        date: params.get('date'),
        historical: true,
        source: 'OpenSky Network',
        flights: [],
      },
    });
  });
  const away = await mapPoint(page, state.airports[2]);
  await page.mouse.click(away.x, away.y);
  await expect(page.locator('#airport-card')).toBeVisible();
  await expect(page.locator('#airport-card')).toContainText(
    'Separate fixture airport',
  );
  await expect(page.locator('#airport-board')).toContainText(
    'No completed flights were reported',
  );
  expect(airportReads).toEqual(['EINN']);
  expectOnlySavedReads(requests);
});

test('Show all separates nearby followed aircraft and their badges retain click priority over airports', async ({
  page,
}, testInfo) => {
  const nearby = [aircraft[0], { ...aircraft[1], latitude: 50.03, longitude: 8.03 }];
  const state = backend();
  state.trails = Object.fromEntries(
    nearby.map((item) => [item.id, recordedTrail(item, epoch / 1000, 0.003, 0.001)]),
  );
  state.overrides[secondId] = (record) => ({
    flight: { ...record.flight, latitude: 50.03, longitude: 8.03 },
  });
  state.airports = [
    {
      icao: 'EDDF',
      iata: 'FRA',
      name: 'Nearby fixture airport',
      latitude: 50,
      longitude: 8,
      country: 'DE',
      municipality: 'Fixture city',
      type: 'large_airport',
      scheduledService: true,
    },
  ];
  await page.addInitScript(() => {
    window.testNearbyLabels = [];
    const native = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function testCallback(...args) {
      if (this.canvas.classList.contains('aircraft-canvas')) window.testNearbyLabels.push(String(args[0]));
      return native.apply(this, args);
    };
  });
  const requests = await prepare(page, state);
  await page.locator('#follow-button').click();
  await page.evaluate(() => window.testFleetTestMap.setZoom(7, { animate: false }));
  await page.locator('#followed-show-all').click();
  await expectOverview(page, nearby);
  expect(
    await page.evaluate(() => window.testFleetTestMap.getZoom()),
  ).toBeGreaterThan(7);

  const geometry = await page.evaluate(() => {
    const map = window.testFleetTestMap;
    const points = [];
    map.eachLayer((layer) => {
      if (layer.canvas?.classList.contains('aircraft-canvas')) {
        points.push(
          ...layer.points.map(({ flight, p, labelBounds }) => ({
            icao24: flight.icao24,
            x: p.x,
            y: p.y,
            label: labelBounds,
          })),
        );
      }
    });
    return points;
  });
  expect(geometry).toHaveLength(2);
  expect(
    Math.hypot(geometry[0].x - geometry[1].x, geometry[0].y - geometry[1].y),
  ).toBeGreaterThan(36);
  const [a, b] = geometry.map((point) => point.label);
  expect(a).toBeTruthy();
  expect(b).toBeTruthy();
  expect(
    a.right < b.left || b.right < a.left || a.bottom < b.top || b.bottom < a.top,
  ).toBe(true);
  await geometry.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const point = iterationValue;

    const unobscured = await page.evaluate(({ x, y, label }) => {
      const rect = window.testFleetTestMap.getContainer().getBoundingClientRect();
      return [
        [x, y],
        [label.left, label.top],
        [label.right, label.bottom],
      ].every(([px, py]) => {
        const target = document.elementFromPoint(rect.left + px, rect.top + py);
        return (
          px >= 0
          && py >= 0
          && px < rect.width
          && py < rect.height
          && target
          && window.testFleetTestMap.getContainer().contains(target)
        );
      });
    }, point);
    expect(unobscured, `${point.icao24} plane and badge unobscured`).toBe(true);
  }, Promise.resolve());
  await nearby.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const item = iterationValue;

    expect(
      await page.evaluate(
        (callsign) => window.testNearbyLabels.includes(callsign),
        item.callsign,
      ),
    ).toBe(true);
  }, Promise.resolve());
  await testInfo.attach('nearby-followed-aircraft-and-distinct-badges', {
    body: await page
      .locator('#map')
      .screenshot({ type: 'png', scale: 'css', animations: 'disabled' }),
    contentType: 'image/png',
  });

  // Put real airport DOM markers under the badge centers, outside plane hit radii.
  const badgeAirports = await page.evaluate(
    (points) => points.map((point, index) => {
      const { label } = point;
      const latlng = window.testFleetTestMap.containerPointToLatLng([
        (label.left + label.right) / 2,
        (label.top + label.bottom) / 2,
      ]);
      return {
        icao: index ? 'EDDM' : 'EDDB',
        iata: index ? 'MUC' : 'BER',
        name: `Badge fixture airport ${index}`,
        latitude: latlng.lat,
        longitude: latlng.lng,
        country: 'DE',
        municipality: 'Fixture city',
        type: 'large_airport',
        scheduledService: true,
      };
    }),
    geometry,
  );
  state.airports.push(...badgeAirports);
  await page.evaluate(() => window.testFleetTestMap.fire('moveend'));
  await page.clock.runFor(600);
  await expect(page.locator('.airport-map-marker')).toHaveCount(3);
  await [nearby[1], nearby[0]].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const item = iterationValue;

    const point = geometry.find((pointLocal) => pointLocal.icao24 === item.icao24);
    const x = (point.label.left + point.label.right) / 2;
    const y = (point.label.top + point.label.bottom) / 2;
    geometry.forEach((iterationValueLocal) => {
      const plane = iterationValueLocal;
      expect(Math.hypot(x - plane.x, y - plane.y)).toBeGreaterThan(15);
    });
    const click = await page.evaluate(
      ({ x: xLocal, y: yLocal }) => {
        const rect = window.testFleetTestMap.getContainer().getBoundingClientRect();
        return {
          x: rect.left + xLocal,
          y: rect.top + yLocal,
          airport: Boolean(
            document
              .elementFromPoint(rect.left + xLocal, rect.top + yLocal)
              ?.closest('.airport-map-marker'),
          ),
        };
      },
      { x, y },
    );
    expect(click.airport, 'badge click has an underlying airport DOM target').toBe(
      true,
    );
    await page.mouse.click(click.x, click.y);
    await expect(page.locator('#detail-card h2')).toHaveText(item.callsign);
    await expect(page.locator('#airport-card')).toBeHidden();
    await expectOverview(page, nearby);
    await nearby
      .map((itemLocal) => itemLocal.callsign)
      .reduce(async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const callsign = iterationValueLocal;

        expect(
          await page.evaluate(
            (value) => window.testNearbyLabels.includes(value),
            callsign,
          ),
        ).toBe(true);
      }, Promise.resolve());
  }, Promise.resolve());
  expect(requests.detail).toEqual([firstId, secondId, firstId]);
  expectOnlySavedReads(requests);
});

test('Keep centered changes only the camera; Show all restores fleet bounds and disables centering', async ({
  page,
}) => {
  const requests = await prepare(page);
  await expectRows(page);
  await expectFleet(page);
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await page.locator('#follow-button').click();
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  await page.evaluate(() => window.testFleetTestMap.setZoom(7, { animate: false }));
  await refresh(page, requests);
  await expectRows(page);
  await expectFleet(page, [true, false]);
  await expectPath(page);
  await page.locator('#followed-show-all').click();
  await expect(page.locator('#follow-button')).toHaveText('Keep centered');
  await expectFleet(page);
  await refresh(page, requests);
  await expectFleet(page);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

test('clicking the already-active Followed flights tab restores overview after Keep centered', async ({
  page,
}) => {
  const requests = await prepare(page);
  await expectOverview(page);
  await page.locator('#follow-button').click();
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  await page.evaluate(() => window.testFleetTestMap.setZoom(7, { animate: false }));
  await expectFleet(page, [true, false]);
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.locator('#tracking-followed').click();
  await expectOverview(page);
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expectPath(page);
  await refresh(page, requests);
  await expectOverview(page);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

['main list', 'saved recording'].forEach((iterationValue) => {
  const source = iterationValue;

  test(`selecting another detail from the ${source} restores overview after Keep centered without narrowing it`, async ({
    page,
  }) => {
    const requests = await prepare(page);
    await page.locator('#follow-button').click();
    await expect(page.locator('#follow-button')).toHaveText('Stop centering');
    await page.evaluate(() => window.testFleetTestMap.setZoom(7, { animate: false }));
    await expectFleet(page, [true, false]);

    await page
      .locator(
        source === 'main list'
          ? '#flight-list [data-icao="def456"]'
          : `[data-watch-id="${secondId}"]`,
      )
      .click();
    await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
    await expect(page.locator(`[data-watch-id="${secondId}"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expectPath(page);
    await expectRows(page);
    await expectOverview(page);
    await refresh(page, requests);
    await expectOverview(page);
    expect(requests.detail).toContain(secondId);
    expectOnlySavedReads(requests);
  });
});

['entry', 'Show all', 'active tab', 'selection'].forEach((iterationValue) => {
  const entry = iterationValue;

  test(`fleet overview after ${entry} refits moved positions with unchanged ICAO membership`, async ({
    page,
  }) => {
    const state = backend();
    const requests = await prepare(page, state);
    if (entry !== 'entry') {
      await page.evaluate(() => window.testFleetTestMap.setView([50, 8], 7, { animate: false }));
      await expectFleet(page, [true, false]);
      if (entry === 'Show all') await page.locator('#followed-show-all').click();
      if (entry === 'active tab') await page.locator('#tracking-followed').click();
      if (entry === 'selection') {
        await page.locator(`[data-watch-id="${secondId}"]`).click();
        await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
      }
    }
    await expectOverview(page);
    const moved = { ...aircraft[1], latitude: -35, longitude: 140 };
    expect(
      await page.evaluate(
        (item) => window.testFleetTestMap
          .getBounds()
          .contains([item.latitude, item.longitude]),
        moved,
      ),
    ).toBe(false);
    state.overrides[secondId] = (record) => ({
      flight: {
        ...record.flight,
        latitude: moved.latitude,
        longitude: moved.longitude,
      },
    });

    await refresh(page, requests);
    await expectRows(page);
    await expectMarker(page, moved, false);
    await expectOverview(page, [aircraft[0], moved]);
    expectOnlySavedReads(requests);
  });
});

test('overview refits an unchanged fleet when a moved aircraft is inside map bounds but behind details', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expectOverview(page);
  const moved = {
    ...aircraft[1],
    ...(await page.evaluate(() => {
      const map = window.testFleetTestMap;
      const rect = map.getContainer().getBoundingClientRect();
      const detail = document.querySelector('#detail-card').getBoundingClientRect();
      const point = map.containerPointToLatLng([
        detail.left + 30 - rect.left,
        detail.top + 100 - rect.top,
      ]);
      return { latitude: point.lat, longitude: point.lng };
    })),
  };
  expect(
    await page.evaluate(
      (item) => window.testFleetTestMap
        .getBounds()
        .contains([item.latitude, item.longitude]),
      moved,
    ),
  ).toBe(true);
  state.overrides[secondId] = (record) => ({
    flight: {
      ...record.flight,
      latitude: moved.latitude,
      longitude: moved.longitude,
    },
  });

  await refresh(page, requests);
  await expectRows(page);
  await expectMarker(page, moved, false);
  await expectOverview(page, [aircraft[0], moved]);
  expectOnlySavedReads(requests);
});

['pan', 'zoom'].forEach((iterationValue) => {
  const gesture = iterationValue;

  test(`refresh preserves a manual ${gesture} even when unchanged fleet positions move out of view`, async ({
    page,
  }) => {
    const state = backend();
    const requests = await prepare(page, state);
    await expectOverview(page);
    const initial = await page.evaluate(() => ({
      center: window.testFleetTestMap.getCenter(),
      zoom: window.testFleetTestMap.getZoom(),
    }));
    if (gesture === 'zoom') {
      await page.locator('#zoom-in').click();
    } else {
      const rect = await page.locator('#map').boundingBox();
      const x = rect.x + rect.width * 0.3;
      const y = rect.y + rect.height * 0.6;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 100, y + 50, { steps: 10 });
      await page.clock.runFor(100);
      await page.mouse.up();
    }
    await page.clock.runFor(1000);
    const view = await page.evaluate(() => ({
      center: window.testFleetTestMap.getCenter(),
      zoom: window.testFleetTestMap.getZoom(),
    }));
    expect(view).not.toEqual(initial);
    const moved = { ...aircraft[1], latitude: -35, longitude: 140 };
    expect(
      await page.evaluate(
        (item) => window.testFleetTestMap
          .getBounds()
          .contains([item.latitude, item.longitude]),
        moved,
      ),
    ).toBe(false);
    state.overrides[secondId] = (record) => ({
      flight: {
        ...record.flight,
        latitude: moved.latitude,
        longitude: moved.longitude,
      },
    });

    await refresh(page, requests);
    await expectRows(page);
    expect(
      await page.evaluate(() => ({
        center: window.testFleetTestMap.getCenter(),
        zoom: window.testFleetTestMap.getZoom(),
      })),
    ).toEqual(view);
    await page.locator('#followed-show-all').click();
    await expectMarker(page, moved, false);
    await expectFleet(page, [true, true], [aircraft[0], moved]);
    await expect(page.locator('#follow-button')).toHaveText('Keep centered');
    expectOnlySavedReads(requests);
  });
});

test('each watch independently turns red at strict snapshot, position and contact freshness boundaries', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expectRows(page);
  await expectFleet(page);
  await ['time', 'lastPosition', 'lastContact'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const field = iterationValue;

      // The nonselected watch is never fetched individually; its summary alone must be checked.
      await [
        [-29, true],
        [-30, false],
        [5, true],
        [6, false],
      ].reduce(async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const [offset, fresh] = iterationValueLocal;

        state.overrides[secondId] = (record, now) => (field === 'time'
          ? { time: now + offset }
          : { flight: { ...record.flight, [field]: now + offset } });
        await refresh(page, requests);
        await expectRows(page);
        await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
        await expectFleet(page);
        await expectMarker(page, aircraft[0], false);
        await expectMarker(page, aircraft[1], !fresh);
      }, Promise.resolve());
    },
    Promise.resolve(),
  );
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

['time', 'lastPosition', 'lastContact'].forEach((iterationValue) => {
  const field = iterationValue;

  test(`freshness watchdog marks only the expired ${field} red without another backend read`, async ({
    page,
  }) => {
    const state = backend();
    state.overrides[firstId] = (record, now) => (field === 'time'
      ? { time: now - 29 }
      : { flight: { ...record.flight, [field]: now - 29 } });
    const requests = await prepare(page, state);
    await expectRows(page);
    const reads = requests.list.length;
    await page.clock.runFor(1100);
    await expectRows(page);
    await expectFleet(page);
    await expectMarker(page, aircraft[0], true);
    await expectMarker(page, aircraft[1], false);
    await expectStaleDetails(page);
    await expectPath(page);
    await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
    expect(requests.list.length).toBe(reads);
    expect(requests.detail).toEqual([firstId]);
    expectOnlySavedReads(requests);
  });
});

test('closing details retains both paths; removing that watch leaves only the survivor path', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expectFleet(page);
  await expectPath(page);
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectPath(page);
  await expectRows(page);
  await expectFleet(page);
  await page.locator('#flight-list [data-icao="abc123"]').click();
  await expect(page.locator('#detail-card')).toBeVisible();
  await expectPath(page);
  await page.locator(`[data-remove-watch="${firstId}"]`).click();
  await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(1);
  await expectRows(page, 1);
  await expectPath(page, [aircraft[1]]);
  await expectFleet(page, [false, true]);
  await refresh(page, requests);
  await expectFleet(page, [false, true]);
  expect(state.ids).toEqual([secondId]);
  expectOnlySavedReads(requests, [firstId]);
});

['light', 'dark'].forEach((iterationValue) => {
  const colorScheme = iterationValue;

  test(`last-known aircraft is painted red with an aged tooltip in ${colorScheme} mode`, async ({
    page,
  }) => {
    const state = backend();
    state.overrides[firstId] = historical;
    const requests = await prepare(page, state);
    await page.emulateMedia({ colorScheme });
    await expectRows(page);
    await expectFleet(page);
    await expectMarker(page, aircraft[0], true);
    await expectMarker(page, aircraft[1], false);
    await expectStaleDetails(page);
    await expectStaleTooltip(page, aircraft[0]);
    await expectPath(page);
    expect(requests.detail).toEqual([firstId]);
    expectOnlySavedReads(requests);
  });
});

test('lost response with a fresh lastKnown is still historical, and reload restores it from the API', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expectMarker(page, aircraft[0], false);
  state.overrides[firstId] = (record, now) => historical(record, now, 0);
  await refresh(page, requests);
  await expectMarker(page, aircraft[0], true);
  await expectStaleDetails(page);
  await expectStaleTooltip(page, aircraft[0]);
  const reads = requests.detail.length;
  await page.reload();
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect.poll(() => requests.detail.length).toBeGreaterThan(reads);
  await expectRows(page);
  await expectFleet(page);
  await expectMarker(page, aircraft[0], true);
  await expectStaleDetails(page);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

test('lastError forces a fresh observation stale; centering stays locked and recovery clears the warning', async ({
  page,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await page.locator('#follow-button').click();
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  state.overrides[firstId] = { lastError: 'Provider unavailable.' };
  await refresh(page, requests);
  await expectMarker(page, aircraft[0], true);
  await expectStaleDetails(page);
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  expect(
    await page.evaluate(() => {
      const center = window.testFleetTestMap.getCenter();
      return [center.lat, center.lng];
    }),
  ).toEqual([aircraft[0].latitude, aircraft[0].longitude]);
  await expectPath(page);
  // Keep the historical record fixed across polling: elapsed time must not
  // extrapolate the marker or append synthetic observations to the trail.
  const now = await page.evaluate(() => Date.now() / 1000);
  state.overrides[firstId] = (record) => historical(record, now);
  state.trail = [60, 45, 15].map((age, index) => ({
    latitude: aircraft[0].latitude - 0.3 + index / 10,
    longitude: aircraft[0].longitude - 0.3 + index / 10,
    time: now - age,
    breakBefore: false,
  }));
  await refresh(page, requests);
  await page.clock.runFor(45000);
  await expectMarker(page, aircraft[0], true);
  await expectPath(page);
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  delete state.overrides[firstId];
  await refresh(page, requests);
  await expectMarker(page, aircraft[0], false);
  await expect(page.locator('#detail-panel')).toContainText('IN THE AIR');
  await expect(page.locator('#detail-card')).not.toContainText(/LAST KNOWN/i);
  await expect(page.locator('#detail-panel .metrics')).toContainText('32,808');
  await expect(page.locator('#follow-button')).toHaveText('Stop centering');
  const point = await mapPoint(page, aircraft[0]);
  await page.mouse.move(point.x, point.y);
  await expect(page.locator('.aircraft-tooltip')).not.toContainText(/LAST KNOWN/i);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

['listFailure', 'detailFailure'].forEach((iterationValue) => {
  const failure = iterationValue;

  test(`${failure} retains observed aircraft as stale and recovers without unselected detail reads`, async ({
    page,
  }) => {
    const state = backend();
    const requests = await prepare(page, state);
    state[failure] = true;
    if (failure === 'detailFailure') await page.locator(`[data-watch-id="${firstId}"]`).click();
    else await refresh(page, requests);
    await expect(page.locator('#followed-list').getByRole('alert')).toHaveText(
      'Shared recordings unavailable.',
    );
    expect(requests.detail).toEqual(
      failure === 'detailFailure' ? [firstId, firstId] : [firstId],
    );
    await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
    await expect(page.locator('#followed-list .followed-status')).toHaveText([
      'LAST KNOWN · NOT LIVE',
      'LAST KNOWN · NOT LIVE',
    ]);
    await expectMarker(page, aircraft[0], true);
    await expectStaleDetails(page);
    await expectStaleTooltip(page, aircraft[0]);
    await expectPath(page);
    if (failure === 'listFailure') await expectMarker(page, aircraft[1], true);
    state[failure] = false;
    // Failed reads honor the service's 15-second retry window.
    await page.clock.runFor(15100);
    await refresh(page, requests);
    await expectRows(page);
    await expectFleet(page);
    await expectMarker(page, aircraft[0], false);
    await expectMarker(page, aircraft[1], false);
    await expect(page.locator('#detail-card')).not.toContainText(/LAST KNOWN/i);
    expect(requests.detail.every((id) => id === firstId)).toBe(true);
    expectOnlySavedReads(requests);
  });
});

test('offline keeps observed coordinates red without provider reads or trail growth, then recovers online', async ({
  page,
  context,
}) => {
  const state = backend();
  const requests = await prepare(page, state);
  await expectFleet(page);
  const reads = { list: requests.list.length, detail: requests.detail.length };
  await context.setOffline(true);
  await expectMarker(page, aircraft[0], true);
  await expectMarker(page, aircraft[1], true);
  await expectStaleDetails(page);
  await expectStaleTooltip(page, aircraft[0]);
  await page.clock.runFor(45000);
  await expectFleet(page);
  await expectMarker(page, aircraft[0], true);
  await expectPath(page);
  expect({ list: requests.list.length, detail: requests.detail.length }).toEqual(
    reads,
  );
  await context.setOffline(false);
  await expect
    .poll(async () => {
      await page.clock.runFor(100);
      return requests.list.length;
    })
    .toBeGreaterThan(reads.list);
  await expectMarker(page, aircraft[0], false);
  await expectMarker(page, aircraft[1], false);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});

test('never-observed and landed watches have no marker; removing a stale watch cannot resurrect it', async ({
  page,
}) => {
  const state = backend();
  state.overrides[firstId] = historical;
  state.overrides[secondId] = {
    status: 'waiting',
    flight: null,
    time: null,
    lastKnown: null,
    airborneSeen: false,
    pointCount: 0,
  };
  const requests = await prepare(page, state);
  await expectRows(page, 1);
  await expectFleet(page, [true, false]);
  await expectMarker(page, aircraft[0], true);
  await expectPath(page, [aircraft[0]]);
  await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
  state.overrides[secondId] = (record, now) => ({
    ...historical(record, now),
    status: 'landed',
    landedAt: now - 60,
    expiresAt: now + 3540,
  });
  await refresh(page, requests);
  await expectRows(page, 1);
  await expectFleet(page, [true, false]);
  await expectPath(page); // Landing removes the marker, not the retained historical path.
  await page.locator(`[data-remove-watch="${firstId}"]`).click();
  await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(1);
  await expectRows(page, 0);
  await expectFleet(page, [false, false]);
  await expectPath(page, [aircraft[1]]);
  await refresh(page, requests);
  await page.clock.runFor(15100);
  await expectRows(page, 0);
  await expectFleet(page, [false, false]);
  expect(state.ids).toEqual([secondId]);
  await expectPath(page, [aircraft[1]]);
  // The collection drops a landed recording only once retention expires.
  state.ids = [];
  await refresh(page, requests);
  await expectPath(page, []);
  await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(0);
  expectOnlySavedReads(requests, [firstId]);
});

test('all followed paths stay painted across selection, closing, collection growth, reload and deletion', async ({
  page,
}) => {
  const state = backend();
  state.trails = Object.fromEntries(
    aircraft.map((item) => [
      item.id,
      [0, 15000, 0].map((altitude, index) => ({
        latitude: item.latitude - 4 + index * 2,
        longitude: item.longitude - 16 + index * 8,
        altitude,
        time: epoch / 1000 - 60 + index * 15,
        breakBefore: false,
      })),
    ]),
  );
  const items = () => aircraft.map((item) => ({ ...item, trail: state.trails[item.id] }));
  const requests = await prepare(page, state);
  await expectPath(page, items());
  // Collection data paints the unselected watch, without a detail read.
  expect(requests.detail).toEqual([firstId]);
  await expectOverview(page, aircraft, [
    ...aircraft,
    ...Object.values(state.trails).flat(),
  ]);
  await page.evaluate(() => {
    const renderers = new Set();
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer.options?.trailWatchId && !layer.options.trailHalo) {
        renderers.add(layer.options.renderer);
      }
    });
    window.testFleetGradients = [];
    renderers.forEach((iterationValue) => {
      const renderer = iterationValue;

      const { _ctx: ctx } = renderer;
      const native = ctx.createLinearGradient;
      ctx.createLinearGradient = function testCallback(...args) {
        const gradient = native.apply(this, args);
        const stops = [];
        window.testFleetGradients.push(stops);
        const add = gradient.addColorStop;
        gradient.addColorStop = function testCallbackLocal(offset, color) {
          stops.push([offset, color]);
          return add.call(this, offset, color);
        };
        return gradient;
      };
    });
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer.options?.trailWatchId) layer.redraw();
    });
  });
  await page.clock.runFor(100);
  const gradients = await page.evaluate(() => window.testFleetGradients);
  // Both aircraft cross intermediate altitude stops, rather than using flat edge colors.
  expect(
    gradients.filter((stops) => stops.length > 2).length,
  ).toBeGreaterThanOrEqual(4);
  expect(gradients).toEqual(
    expect.arrayContaining([
      [
        [0, 'rgb(34, 197, 94)'],
        [1 / 3, 'rgb(250, 204, 21)'],
        [2 / 3, 'rgb(239, 68, 68)'],
        [1, 'rgb(0, 0, 0)'],
      ],
      [
        [0, 'rgb(0, 0, 0)'],
        [1 / 3, 'rgb(239, 68, 68)'],
        [2 / 3, 'rgb(250, 204, 21)'],
        [1, 'rgb(34, 197, 94)'],
      ],
    ]),
  );
  await expect
    .poll(() => page.evaluate(() => {
      const map = window.testFleetTestMap;
      const painted = [];
      map.eachLayer((layer) => {
        if (!layer.options?.trailWatchId || layer.options.trailHalo) return;
        const points = layer.getLatLngs();
        const p = map.latLngToContainerPoint([
          (points[0].lat + points[1].lat) / 2,
          (points[0].lng + points[1].lng) / 2,
        ]);
        const { _container: canvas } = layer.options.renderer;
        const rect = canvas.getBoundingClientRect();
        const mapRect = map.getContainer().getBoundingClientRect();
        const ratio = canvas.width / rect.width;
        const x = Math.round((mapRect.left + p.x - rect.left) * ratio);
        const y = Math.round((mapRect.top + p.y - rect.top) * ratio);
        const pixels = canvas
          .getContext('2d')
          .getImageData(x - 3, y - 3, 6, 6).data;
        if (
          pixels.some((value, index) => index % 4 === 3 && value > 0)
        ) painted.push(layer.options.trailWatchId);
      });
      return painted.sort();
    }))
    .toEqual([firstId, secondId]);
  await page.locator(`[data-watch-id="${secondId}"]`).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expectPath(page, items());
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expectPath(page, items());
  const detailsBeforeRefresh = [...requests.detail];
  aircraft.forEach((iterationValue) => {
    const item = iterationValue;

    state.trails[item.id].push({
      latitude: item.latitude + 1,
      longitude: item.longitude + 1,
      altitude: 10000,
      time: epoch / 1000,
      breakBefore: false,
    });
  });
  await refresh(page, requests);
  await expectPath(page, items());
  expect(requests.detail).toEqual(detailsBeforeRefresh);
  await page.reload();
  await expectPath(page, items());
  expect(requests.detail).toEqual([...detailsBeforeRefresh, secondId]);
  await page.locator(`[data-remove-watch="${firstId}"]`).click();
  await expectPath(page, [items()[1]]);
  await refresh(page, requests);
  await expectPath(page, [items()[1]]);
  expect(requests.detail.filter((id) => id === firstId)).toEqual([firstId]);
  expectOnlySavedReads(requests, [firstId]);
});

test('unchanged collection trails retain their Leaflet layers while changed geometry is refreshed', async ({
  page,
}) => {
  const state = backend();
  state.trails = Object.fromEntries(
    aircraft.map((item) => [item.id, recordedTrail(item, epoch / 1000)]),
  );
  const requests = await prepare(page, state);
  await expectPath(page);
  await page.evaluate(() => {
    window.testCachedTrailLayers = [];
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer instanceof window.L.Polyline && layer.options.trailWatchId) {
        window.testCachedTrailLayers.push(layer);
      }
    });
  });
  const retainedLayers = () => page.evaluate(() => {
    const layers = [];
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer instanceof window.L.Polyline && layer.options.trailWatchId) layers.push(layer);
    });
    return (
      layers.length > 0
        && layers.length === window.testCachedTrailLayers.length
        && layers.every((layer, index) => layer === window.testCachedTrailLayers[index])
    );
  });
  await refresh(page, requests);
  expect(await retainedLayers()).toBe(true);
  await page.locator(`[data-watch-id="${secondId}"]`).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  expect(await retainedLayers()).toBe(true);
  expect(requests.detail).toEqual([firstId, secondId]);
  state.trails[secondId].push({
    latitude: 41,
    longitude: -69,
    time: epoch / 1000,
    breakBefore: false,
  });
  await refresh(page, requests);
  await expectPath(
    page,
    aircraft.map((item) => ({ ...item, trail: state.trails[item.id] })),
  );
  expect(await retainedLayers()).toBe(false);
  expect(requests.detail).toEqual([firstId, secondId]);
  expectOnlySavedReads(requests);
});

test('historical altitude colors render green through red to black, with unknowns neutral and gaps intact', async ({
  page,
}) => {
  const state = backend();
  state.ids = [firstId];
  state.trail = [0, 0, 5000, 5000, 10000, 10000, 15000, 15000, null, null].map(
    (altitude, index) => ({
      latitude: 50 + index * 0.01,
      longitude: 8 + index * 0.01,
      altitude,
      time: epoch / 1000 - 150 + index * 15,
      breakBefore: index === 6,
    }),
  );
  const requests = await prepare(page, state);
  await expect(page.locator('#altitude-legend')).toBeVisible();
  await expect(page.locator('#altitude-legend')).toContainText('gray = unknown');
  await expect(page.locator('#followed-detail-note')).toContainText(
    'red at 10 km, black at 15 km',
  );
  const paths = () => page.evaluate(() => {
    const pathsLocal = [];
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer instanceof window.L.Polyline && !layer.options.trailHalo) {
        pathsLocal.push({
          altitudes: layer.options.altitudes,
          points: layer.getLatLngs().map((point) => [point.lat, point.lng]),
        });
      }
    });
    return pathsLocal;
  });
  const expected = [
    [0, 1, 2, 3, 4, 5],
    [6, 7, 8, 9],
  ].map((indices) => ({
    altitudes: indices.map((index) => state.trail[index].altitude),
    points: indices.map((index) => [50 + index * 0.01, 8 + index * 0.01]),
  }));
  expect(await paths()).toEqual(expected);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.clock.runFor(100);
  expect(await paths()).toEqual(expected);
  expect(
    await page.evaluate(() => {
      let halos = 0;
      window.testFleetTestMap.eachLayer((layer) => {
        if (layer.options?.trailHalo && layer.options.color === '#fff') halos += 1;
      });
      return halos;
    }),
  ).toBe(2);
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#altitude-legend')).toBeVisible();
  expect(await paths()).toEqual(expected);
  expect(
    await page.evaluate(() => {
      let halos = 0;
      window.testFleetTestMap.eachLayer((layer) => {
        if (layer.options?.trailHalo) halos += 1;
      });
      return halos;
    }),
  ).toBe(2);
  expectOnlySavedReads(requests);
});

test('altitude canvas paints solid connected gradients in both directions and redraws on pan and zoom', async ({
  page,
}) => {
  const state = backend();
  state.ids = [firstId];
  state.trail = [0, 15000, 0, null, null, 5000, 15000, 15000].map(
    (altitude, index) => ({
      latitude: 50 + index * 0.02,
      longitude: 8 + index * 0.03,
      altitude,
      time: epoch / 1000 - 150 + index * 15,
      breakBefore: index === 6,
    }),
  );
  const requests = await prepare(page, state);
  await page.evaluate((trail) => {
    const map = window.testFleetTestMap;
    map.fitBounds(
      trail.map((point) => [point.latitude, point.longitude]),
      { padding: [100, 100], maxZoom: 12, animate: false },
    );
    let renderer;
    map.eachLayer((layer) => {
      if (layer.options?.altitudes) renderer = layer.options.renderer;
    });
    const { _ctx: ctx } = renderer;
    const gradients = new WeakMap();
    window.testTrailStrokes = [];
    // Leaflet can update paths immediately before its scheduled full repaint.
    // Retain the latest complete draw pass, not those transient update calls.
    const { _draw: draw } = renderer;
    Object.defineProperty(renderer, '_draw', {
      configurable: true,
      writable: true,
      value: function redraw(...args) {
        window.testTrailStrokes = [];
        return draw.apply(this, args);
      },
    });
    let path = [];
    // Wrap native calls, rather than replacing rendering with a fake canvas.
    const { createLinearGradient } = ctx;
    ctx.createLinearGradient = function testCallback(...coordinates) {
      const gradient = createLinearGradient.apply(this, coordinates);
      const entry = { coordinates, stops: [] };
      gradients.set(gradient, entry);
      const { addColorStop } = gradient;
      gradient.addColorStop = function testCallbackLocal(offset, color) {
        entry.stops.push([offset, color]);
        return addColorStop.call(this, offset, color);
      };
      return gradient;
    };
    ['beginPath', 'moveTo', 'lineTo'].forEach((iterationValue) => {
      const method = iterationValue;

      const native = ctx[method];
      ctx[method] = function testCallback(...args) {
        if (method === 'beginPath') path = [];
        else path.push([method, ...args]);
        return native.apply(this, args);
      };
    });
    const { stroke } = ctx;
    ctx.stroke = function testCallback(...args) {
      window.testTrailStrokes.push({
        path: path.map((command) => [...command]),
        dash: this.getLineDash(),
        style: gradients.get(this.strokeStyle) || this.strokeStyle,
        width: this.lineWidth,
        cap: this.lineCap,
      });
      return stroke.apply(this, args);
    };
  }, state.trail);
  await page.clock.runFor(100);

  const readDrawing = () => page.evaluate((trail) => {
    const map = window.testFleetTestMap;
    const points = trail.map((point) => {
      const p = map.latLngToLayerPoint([point.latitude, point.longitude]);
      return [p.x, p.y];
    });
    return { strokes: window.testTrailStrokes, points };
  }, state.trail);
  const green = 'rgb(34, 197, 94)';
  const yellow = 'rgb(250, 204, 21)';
  const red = 'rgb(239, 68, 68)';
  const black = 'rgb(0, 0, 0)';
  const gray = '#88929e';
  const stops = [
    [
      [0, green],
      [1 / 3, yellow],
      [2 / 3, red],
      [1, black],
    ],
    [
      [0, black],
      [1 / 3, red],
      [2 / 3, yellow],
      [1, green],
    ],
    ...Array.from({ length: 3 }, () => [
      [0, gray],
      [1, gray],
    ]),
    [
      [0, black],
      [1, black],
    ],
  ];
  const edges = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 4],
    [4, 5],
    [6, 7],
  ];
  const assertDrawing = ({ strokes, points }) => {
    const colored = strokes.filter((stroke) => typeof stroke.style === 'object');
    // Every observed edge is stroked end-to-end, including the shared endpoints;
    // no strokes may bridge the coverage gap or fabricate known colors at nulls.
    expect(colored).toHaveLength(edges.length);
    colored.forEach((stroke, index) => {
      const [start, end] = edges[index].map((i) => points[i]);
      expect(stroke.path).toEqual([
        ['moveTo', ...start],
        ['lineTo', ...end],
      ]);
      expect(stroke.style.coordinates).toEqual([...start, ...end]);
      expect(stroke.style.stops).toEqual(stops[index]);
      expect(stroke.width).toBe(3);
    });
    const halos = strokes.filter((stroke) => typeof stroke.style === 'string');
    expect(halos.map((stroke) => stroke.path)).toEqual(
      [
        [0, 1, 2, 3, 4, 5],
        [6, 7],
      ].map((run) => run.map((index, i) => [i ? 'lineTo' : 'moveTo', ...points[index]])),
    );
    halos.forEach((iterationValue) => {
      const halo = iterationValue;

      expect(halo.style).toBe('#ffffff');
      expect(halo.width).toBe(5);
    });
    strokes.forEach((iterationValue) => {
      const stroke = iterationValue;

      expect(stroke.dash).toEqual([]);
      expect(stroke.cap).toBe('round');
    });
  };
  await page.evaluate(() => {
    window.testTrailStrokes = [];
    window.testFleetTestMap.eachLayer((layer) => {
      if (layer.options?.altitudes) layer.redraw();
    });
  });
  await page.clock.runFor(100);
  const initial = await readDrawing();
  assertDrawing(initial);
  await ['pan', 'zoom'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const gesture = iterationValue;

    await page.evaluate((gestureLocal) => {
      window.testTrailStrokes = [];
      const map = window.testFleetTestMap;
      if (gestureLocal === 'pan') map.panBy([24, 16], { animate: false });
      else map.setZoom(map.getZoom() + 1, { animate: false });
    }, gesture);
    await page.clock.runFor(100);
    const drawing = await readDrawing();
    assertDrawing(drawing);
    if (gesture === 'zoom') expect(drawing.points).not.toEqual(initial.points);
  }, Promise.resolve());
  expectOnlySavedReads(requests);
});

async function expectPhase(page, phase, text, status = 'LIVE', id = firstId) {
  const card = page.locator(`#followed-list [data-watch-id="${id}"]`);
  const badge = card.locator('.followed-phase');
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveAttribute('data-flight-phase', phase);
  await expect(badge).toHaveText(text);
  await expect(badge).toBeVisible();
  await expect(card.locator('.followed-status')).toHaveText(status);
}

test('phase badges use only backend airborne phases and never infer a phase from telemetry', async ({
  page,
}) => {
  const state = backend();
  state.overrides[firstId] = { phase: 'climbing' };
  state.overrides[secondId] = { phase: 'descending' };
  const requests = await prepare(page, state);
  await expectPhase(page, 'climbing', 'Climbing');
  await expectPhase(page, 'descending', 'Descending', 'LIVE', secondId);
  const cases = [
    ['cruising', 'cruising', 'Cruising'],
    ['descending', 'descending', 'Descending'],
    [undefined, 'unknown', 'Collecting data'],
    [null, 'unknown', 'Collecting data'],
    ['unknown', 'unknown', 'Collecting data'],
    ['landed', 'unknown', 'Collecting data'],
    ['lost', 'unknown', 'Collecting data'],
    ['CLIMBING', 'unknown', 'Collecting data'],
    ['unexpected', 'unknown', 'Collecting data'],
  ];
  await cases.reduce(async (previous, [backendPhase, phase, text]) => {
    await previous;
    state.overrides[firstId] = (record) => ({
      phase: backendPhase,
      flight: { ...record.flight, altitude: 200, verticalRate: 25 },
    });
    state.trails = {
      [firstId]: recordedTrail(aircraft[0], epoch / 1000).map((point, index) => ({
        ...point, altitude: 100 + index * 100,
      })),
    };
    await refresh(page, requests);
    await expectPhase(page, phase, text);
    await expectPhase(page, 'descending', 'Descending', 'LIVE', secondId);
  }, Promise.resolve());
  expectOnlySavedReads(requests);
});

test('phase badges prioritize landed, lost observations and never-observed waiting over cached backend phases', async ({
  page,
}) => {
  const state = backend();
  state.overrides[firstId] = { phase: 'cruising' };
  const requests = await prepare(page, state);
  await expectPhase(page, 'cruising', 'Cruising');
  const cases = [
    [(record, now) => ({ time: now - 60 }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [(record, now) => ({ flight: { ...record.flight, lastPosition: now - 60 } }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [(record, now) => ({ flight: { ...record.flight, lastContact: now - 60 } }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [() => ({ flight: null, time: null }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [() => ({ lastError: 'Provider unavailable' }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [() => ({
      phase: 'lost', flight: null, lastKnown: null, time: null,
    }), 'lost', 'Lost', 'NO CURRENT TELEMETRY'],
    [(record) => ({ flight: { ...record.flight, onGround: true } }), 'unknown', 'Collecting data', 'LIVE'],
    [() => ({ status: 'error', flight: null, time: null }), 'lost', 'Lost', 'LAST KNOWN · NOT LIVE'],
    [() => ({ status: 'landed', lastError: 'Old provider error', time: 0 }), 'landed', 'Landed', 'LANDED · RECORDED'],
    [() => ({
      status: 'waiting', flight: null, lastKnown: null, time: null, airborneSeen: false, pointCount: 0,
    }), 'unknown', 'Collecting data', 'WAITING'],
  ];
  await cases.reduce(async (previous, [overrides, phase, text, status]) => {
    await previous;
    state.overrides[firstId] = (record, now) => ({
      phase: 'climbing', ...overrides(record, now),
    });
    await refresh(page, requests);
    await expectPhase(page, phase, text, status);
  }, Promise.resolve());
  expectOnlySavedReads(requests);
});

['time', 'lastPosition', 'lastContact'].forEach((field) => {
  test(`phase watchdog changes expired ${field} to Lost in place without a collection read`, async ({
    page,
  }) => {
    const state = backend();
    state.overrides[firstId] = (record, now) => ({
      phase: 'descending',
      ...(field === 'time'
        ? { time: now - 29 }
        : { flight: { ...record.flight, [field]: now - 29 } }),
    });
    state.overrides[secondId] = { phase: 'cruising' };
    const requests = await prepare(page, state);
    await expectPhase(page, 'descending', 'Descending');
    const badge = await page.locator(`#followed-list [data-watch-id="${firstId}"] .followed-phase`).elementHandle();
    const reads = requests.list.length;
    const details = [...requests.detail];
    await page.clock.runFor(1100);
    await expectPhase(page, 'lost', 'Lost', 'LAST KNOWN · NOT LIVE');
    expect(await badge.evaluate((node) => node === document.querySelector(
      '#followed-list [data-watch-id="00000000-0000-4000-8000-000000000001"] .followed-phase',
    ))).toBe(true);
    await expectPhase(page, 'cruising', 'Cruising', 'LIVE', secondId);
    expect(requests.list).toHaveLength(reads);
    expect(requests.detail).toEqual(details);
    expectOnlySavedReads(requests);
  });
});

test('phase badges become Lost on collection failure and recover to the new backend phase', async ({
  page,
}) => {
  const state = backend();
  state.overrides[firstId] = { phase: 'climbing' };
  const requests = await prepare(page, state);
  await expectPhase(page, 'climbing', 'Climbing');
  state.listFailure = true;
  await refresh(page, requests);
  await expect(page.locator('#followed-list').getByRole('alert')).toHaveText('Shared recordings unavailable.');
  await expectPhase(page, 'lost', 'Lost', 'LAST KNOWN · NOT LIVE');
  state.listFailure = false;
  state.overrides[firstId] = { phase: 'descending' };
  await page.clock.runFor(15000);
  await expectPhase(page, 'descending', 'Descending');
  expectOnlySavedReads(requests);
});

['hidden', 'offline'].forEach((environment) => {
  test(`phase badges become Lost while ${environment} and refresh on recovery`, async ({ page }) => {
    const state = backend();
    state.overrides[firstId] = { phase: 'climbing' };
    state.overrides[secondId] = {
      status: 'waiting', flight: null, lastKnown: null, time: null, pointCount: 0,
    };
    const requests = await prepare(page, state);
    await expectPhase(page, 'climbing', 'Climbing');
    const reads = requests.list.length;
    await page.evaluate((mode) => {
      if (mode === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        window.dispatchEvent(new Event('offline'));
      }
    }, environment);
    await page.clock.runFor(1100);
    await expectPhase(page, 'lost', 'Lost', 'LAST KNOWN · NOT LIVE');
    await expectPhase(page, 'unknown', 'Collecting data', 'WAITING', secondId);
    expect(requests.list).toHaveLength(reads);
    state.overrides[firstId] = { phase: 'cruising' };
    await page.evaluate((mode) => {
      if (mode === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
        window.dispatchEvent(new Event('online'));
      }
    }, environment);
    await expect.poll(() => requests.list.length).toBe(reads + 1);
    await expectPhase(page, 'cruising', 'Cruising');
    expectOnlySavedReads(requests);
  });
});

test('phase badges follow changed collection responses while mobile fullscreen cards remain visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = undefined;
  });
  const state = backend();
  state.overrides[firstId] = { phase: 'climbing' };
  state.overrides[secondId] = { phase: 'descending' };
  const requests = await prepare(page, state);
  await page.locator('#mobile-toggle').click();
  await expect(page.locator('#mobile-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expectPhase(page, 'climbing', 'Climbing');
  await page.locator('#mobile-toggle').click();
  await page.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect(page.locator('body')).toHaveClass(/followed-focus/);
  await expectPhase(page, 'climbing', 'Climbing');
  await expectPhase(page, 'descending', 'Descending', 'LIVE', secondId);
  const reads = requests.list.length;
  state.overrides[firstId] = { phase: 'cruising' };
  state.overrides[secondId] = { phase: 'climbing' };
  await page.clock.runFor(5000);
  await expect.poll(() => requests.list.length).toBeGreaterThan(reads);
  await expectPhase(page, 'cruising', 'Cruising');
  await expectPhase(page, 'climbing', 'Climbing', 'LIVE', secondId);
  const badge = page.locator(`#followed-list [data-watch-id="${firstId}"] .followed-phase`);
  const box = await badge.boundingBox();
  expect(box).not.toBeNull();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await page.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
  await page.locator('#mobile-toggle').click();
  await expect(page.locator('#mobile-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expectPhase(page, 'cruising', 'Cruising');
  expectOnlySavedReads(requests);
});

test('duplicate ICAO summaries produce one aircraft, and total GET failure retains one red last-known marker', async ({
  page,
}) => {
  const state = backend();
  state.overrides[secondId] = (record) => ({
    flight: { ...record.flight, ...aircraft[0] },
  });
  const requests = await prepare(page, state);
  await expectRows(page, 1);
  await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(2);
  await expectFleet(page, [true, false]);
  // Overlapping duplicate markers look identical in pixels. Inspect the renderer's
  // hit-test points through the test-only map hook as an independent count.
  expect(
    await page.evaluate(() => {
      const drawn = [];
      window.testFleetTestMap.eachLayer((layer) => {
        if (layer.canvas?.classList.contains('aircraft-canvas')) {
          drawn.push(...layer.points.map((point) => point.flight.icao24));
        }
      });
      return drawn;
    }),
  ).toEqual(['abc123']);
  await expectMarker(page, aircraft[0], false);
  state.failure = true;
  await refresh(page, requests);
  await expect(page.locator('#followed-list').getByRole('alert')).toHaveText(
    'Shared recordings unavailable.',
  );
  await expectRows(page, 1);
  await expectFleet(page, [true, false]);
  await expectMarker(page, aircraft[0], true);
  await expectStaleDetails(page);
  await page.clock.runFor(45000);
  await expectMarker(page, aircraft[0], true);
  await expectPath(page);
  expect(requests.detail.every((id) => id === firstId)).toBe(true);
  expectOnlySavedReads(requests);
});
