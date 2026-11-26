import { test, expect } from '@playwright/test';

// Synthetic records stay in this suite; no API or external resource reaches upstream.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const aircraft = (current) => ({
  icao24: 'abc123',
  callsign: 'BAW123',
  country: null,
  latitude: 50,
  longitude: 8,
  altitude: 10000,
  velocity: 200,
  heading: 90,
  verticalRate: 0,
  onGround: false,
  lastPosition: current,
  lastContact: current,
});
const snapshot = (current, present = true) => ({
  flights: present ? [aircraft(current)] : [],
  time: current,
  source: 'ADSB.lol',
  stale: false,
});
const recordedRoute = (current) => ({
  query: 'BA123',
  route: {
    callsign: 'BAW123',
    flightNumber: 'BA123',
    airline: { name: 'British Airways' },
    origin: { icao: 'EGLL', iata: 'LHR', name: 'Heathrow' },
    destination: { icao: 'OTHH', iata: 'DOH', name: 'Hamad' },
  },
  referenceData: true,
  source: 'ADSBDB',
  retrievedAt: current,
  message:
    'Recorded route only; not a verified itinerary, schedule, aircraft assignment or current destination.',
});

async function prepare(page, { target, lookup } = {}) {
  const requests = {
    area: [],
    target: [],
    route: [],
    unexpected: [],
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:3099') {
      if (url.hostname === 'tile.openstreetmap.org') return route.fulfill({ contentType: 'image/png', body: png });
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const current = await page.evaluate(() => Math.floor(Date.now() / 1000));
    if (url.pathname === '/api/config') {
      return route.fulfill({
        json: {
          refreshInterval: 15000,
          personalTrackingDefault: true,
          historyEnabled: false,
          airportHistoryEnabled: false,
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
    if (url.pathname === '/api/flights') {
      requests.area.push(url);
      return route.fulfill({ json: snapshot(current) });
    }
    if (url.pathname === '/api/route') {
      requests.route.push(url);
      expect(route.request().method()).toBe('GET');
      return route.fulfill(
        lookup ? lookup(current) : { json: recordedRoute(current) },
      );
    }
    if (url.pathname === '/api/target') {
      requests.target.push(url);
      expect(route.request().method()).toBe('GET');
      return route.fulfill(
        target
          ? target(current, requests.target.length)
          : { json: snapshot(current) },
      );
    }
    requests.unexpected.push(url.pathname);
    return route.fulfill({
      status: 503,
      json: { message: 'No test fixture for this API.' },
    });
  });
  await page.goto('/');
  await expect(page.locator('#trip-form')).toBeVisible();
  return requests;
}

async function submit(page, kind = 'route', value = 'BA123') {
  await page.locator('#trip-kind').selectOption(kind);
  await page.locator('#trip-query').fill(value);
  await page
    .locator('#trip-form')
    .getByRole('button', { name: 'Find flight', exact: true })
    .click();
}
async function trackRoute(page) {
  await submit(page);
  await page.locator('#trip-track').click();
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
}
async function expectEmptyPlanes(page) {
  await expect(page.locator('.flight-row')).toHaveCount(0);
  await expect(page.locator('#detail-card')).toBeHidden();
  expect(
    await page.locator('canvas.aircraft-canvas').evaluate(
      (canvas) => !canvas
        .getContext('2d')
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((value) => value !== 0),
    ),
  ).toBe(true);
}
function expectTarget(url, kind, value) {
  expect(url.searchParams.get('kind')).toBe(kind);
  expect(url.searchParams.get('value')).toBe(value);
}

test('personal default is idle, exposes explicit search kinds, and never area-polls on map or region changes', async ({
  page,
}) => {
  const requests = await prepare(page);
  await expect(page.locator('#tracking-personal')).toHaveText('My flight');
  await expect(page.locator('#tracking-explore')).toHaveText('Explore all');
  await expect(page.locator('#trip-kind')).toHaveValue('route');
  await expect(page.locator('#trip-kind option')).toHaveText([
    'Flight number',
    'Radio callsign',
    'Aircraft registration',
    'ICAO address',
  ]);
  expect(
    await page
      .locator('#trip-kind option')
      .evaluateAll((options) => options.map((option) => option.value)),
  ).toEqual(['route', 'callsign', 'registration', 'hex']);
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await page.getByRole('button', { name: 'North America', exact: true }).click();
  await page.clock.runFor(120000);
  await expectEmptyPlanes(page);
  expect(requests.area).toHaveLength(0);
  expect(requests.target).toHaveLength(0);
  expect(requests.route).toHaveLength(0);
  expect(requests.unexpected).toEqual([]);
});

test('tracking-mode controls and aircraft filters keep independent active states', async ({
  page,
}) => {
  const requests = await prepare(page);
  await page.locator('#tracking-explore').click();
  await expect.poll(() => requests.area.length).toBe(1);
  await page.locator('[data-filter="airborne"]').click();
  await expect(page.locator('[data-filter="airborne"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#tracking-explore')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#tracking-personal')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await page.locator('#tracking-personal').click();
  await expect(page.locator('#tracking-personal')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('[data-filter="all"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.clock.runFor(60000);
  expect(requests.area).toHaveLength(1);
  expect(requests.target).toHaveLength(0);
});

test('route search is submit-only and labels ADSBDB origin/destination as recorded, not a verified itinerary', async ({
  page,
}) => {
  const requests = await prepare(page);
  await page.locator('#trip-query').pressSequentially('BA123');
  await page.clock.runFor(2000);
  expect(requests.route).toHaveLength(0);
  expect(requests.target).toHaveLength(0);
  await page
    .locator('#trip-form')
    .getByRole('button', { name: 'Find flight', exact: true })
    .click();
  const result = page.locator('#trip-result');
  await expect(result).toContainText('Recorded route');
  await ['ADSBDB', 'Heathrow', 'Hamad', 'LHR', 'DOH'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const text = iterationValue;
      await expect(result).toContainText(text);
    },
    Promise.resolve(),
  );
  await expect(result).toContainText(/not a verified itinerary/i);
  await expect(page.locator('#trip-track')).toHaveText('Track this flight');
  expect(requests.route).toHaveLength(1);
  expect(requests.route[0].searchParams.get('flight')).toBe('BA123');
  expect(requests.target).toHaveLength(0);
  expect(requests.area).toHaveLength(0);
});

test('tracking resolves the route callsign, auto-selects/follows, and pins successful 15-second polls to ICAO', async ({
  page,
}) => {
  const requests = await prepare(page);
  await trackRoute(page);
  expectTarget(requests.target[0], 'callsign', 'BAW123');
  await expect(
    page.getByRole('button', { name: 'Stop following', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#trip-watch-status')).toContainText(
    /watching aircraft/i,
  );
  await expect(page.locator('#trip-watch-status')).toContainText(
    /(?:no|not).*future.*assignment|future.*assignment.*(?:not|unverified)/i,
  );
  await page.clock.runFor(14999);
  expect(requests.target).toHaveLength(1);
  await page.clock.runFor(1);
  await expect.poll(() => requests.target.length).toBe(2);
  expectTarget(requests.target[1], 'hex', 'abc123');
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await page.clock.runFor(1000);
  expect(requests.target).toHaveLength(2);
  await page.getByRole('button', { name: 'Stop following', exact: true }).click();
  await page.clock.runFor(1100);
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await page.clock.runFor(1100);
  expect(requests.target).toHaveLength(2);
  expect(requests.area).toHaveLength(0);
});

test('a missing pinned aircraft clears planes but retains the watch and retries only after 60 seconds', async ({
  page,
}) => {
  const requests = await prepare(page, {
    target: (current, count) => ({ json: snapshot(current, count === 1) }),
  });
  await trackRoute(page);
  await page.clock.runFor(15000);
  await expect.poll(() => requests.target.length).toBe(2);
  await expectEmptyPlanes(page);
  await expect(page.locator('#trip-stop')).toBeVisible();
  await expect(page.locator('#trip-watch-status')).toContainText(/abc123/i);
  await page.clock.runFor(59999);
  expect(requests.target).toHaveLength(2);
  await page.clock.runFor(1);
  await expect.poll(() => requests.target.length).toBe(3);
  requests.target.slice(1).forEach((iterationValue) => {
    const url = iterationValue;
    expectTarget(url, 'hex', 'abc123');
  });
  expect(requests.area).toHaveLength(0);
});

test('moving regions during an initial no-data watch preserves 60-second target polling without area traffic', async ({
  page,
}) => {
  const requests = await prepare(page, {
    target: (current) => ({ json: snapshot(current, false) }),
  });
  await submit(page, 'callsign', 'BAW123');
  await expect(page.locator('#trip-watch-status')).toContainText(
    /looking for BAW123/i,
  );
  await expect(page.locator('#live-label')).toHaveText('NO CURRENT POSITION');
  await expect(page.locator('#trip-stop')).toBeVisible();
  await expectEmptyPlanes(page);
  expect(requests.target).toHaveLength(1);
  await page.getByRole('button', { name: 'North America', exact: true }).click();
  await page.clock.runFor(59999);
  expect(requests.target).toHaveLength(1);
  await page.clock.runFor(1);
  await expect.poll(() => requests.target.length).toBe(2);
  requests.target.forEach((iterationValue) => {
    const url = iterationValue;
    expectTarget(url, 'callsign', 'BAW123');
  });
  await expect(page.locator('#trip-stop')).toBeVisible();
  expect(requests.area).toHaveLength(0);
  expect(requests.route).toHaveLength(0);
});

test('stale exact-target positions clear planes, retain the pinned watch, and recover without fallback', async ({
  page,
}) => {
  const requests = await prepare(page, {
    target: (current, count) => ({
      json:
        count === 2
          ? {
            ...snapshot(current),
            flights: [{ ...aircraft(current), lastPosition: current - 60 }],
          }
          : snapshot(current),
    }),
  });
  await trackRoute(page);
  await page.clock.runFor(15000);
  await expect.poll(() => requests.target.length).toBe(2);
  expectTarget(requests.target[1], 'hex', 'abc123');
  // A fresh snapshot/contact does not make an old reported position current.
  await expectEmptyPlanes(page);
  await expect(page.locator('#trip-watch-status')).toContainText(/abc123/i);
  await expect(page.locator('#trip-stop')).toBeVisible();
  await page.clock.runFor(59999);
  expect(requests.target).toHaveLength(2);
  await page.clock.runFor(1);
  await expect.poll(() => requests.target.length).toBe(3);
  expectTarget(requests.target[2], 'hex', 'abc123');
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expect(
    page.getByRole('button', { name: 'Stop following', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  expect(requests.area).toHaveLength(0);
  expect(requests.route).toHaveLength(1);
});

test('Stop tracking clears aircraft and cancels all polling without falling back to explore', async ({
  page,
}) => {
  const requests = await prepare(page);
  await trackRoute(page);
  await expect(page.locator('#trip-stop')).toHaveText('Stop tracking');
  await page.locator('#trip-stop').click();
  await expectEmptyPlanes(page);
  await page.clock.runFor(120000);
  expect(requests.target).toHaveLength(1);
  expect(requests.area).toHaveLength(0);
});

test('manual registration goes directly to target only on submit, never to route lookup', async ({
  page,
}) => {
  const requests = await prepare(page);
  await page.locator('#trip-kind').selectOption('registration');
  await page.locator('#trip-query').pressSequentially('G-TEST');
  await page.clock.runFor(2000);
  expect(requests.target).toHaveLength(0);
  expect(requests.route).toHaveLength(0);
  await page
    .locator('#trip-form')
    .getByRole('button', { name: 'Find flight', exact: true })
    .click();
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  expectTarget(requests.target[0], 'registration', 'G-TEST');
  expect(requests.route).toHaveLength(0);
  expect(requests.area).toHaveLength(0);
});

test('explore explicitly enables area data; returning to personal cancels and clears both modes', async ({
  page,
}) => {
  const requests = await prepare(page);
  await trackRoute(page);
  await page.locator('#tracking-explore').click();
  // Mode switches retain the client's minimum spacing between live requests.
  await page.clock.runFor(1100);
  await expect.poll(() => requests.area.length).toBeGreaterThan(0);
  await expect(page.locator('.flight-row')).toHaveCount(1);
  await page.locator('#tracking-personal').click();
  await expect(page.locator('#trip-form')).toBeVisible();
  await expectEmptyPlanes(page);
  const areaCount = requests.area.length;
  await page.clock.runFor(120000);
  expect(requests.area).toHaveLength(areaCount);
  expect(requests.target).toHaveLength(1);
});

test('route not found never invents a route, aircraft, or target watch', async ({
  page,
}) => {
  const requests = await prepare(page, {
    lookup: (current) => ({
      json: {
        ...recordedRoute(current),
        route: null,
        message: 'No recorded route found.',
      },
    }),
  });
  await submit(page);
  await expect(page.locator('#trip-result')).toContainText(
    /no.*route|route.*not found/i,
  );
  await expect(page.locator('#trip-track')).toBeHidden();
  await expect(page.locator('#trip-result')).not.toContainText('Heathrow');
  await page.clock.runFor(120000);
  await expectEmptyPlanes(page);
  expect(requests.route).toHaveLength(1);
  expect(requests.target).toHaveLength(0);
  expect(requests.area).toHaveLength(0);
});

test('target 429 respects retryAfter instead of retrying at the success or no-data interval', async ({
  page,
}) => {
  const requests = await prepare(page, {
    target: (current, count) => (count === 1
      ? {
        status: 429,
        headers: { 'Retry-After': '90' },
        json: {
          code: 'UPSTREAM_RATE_LIMITED',
          message: 'ADSB.lol rate limit reached.',
          retryAfter: 90,
        },
      }
      : { json: snapshot(current) }),
  });
  await submit(page, 'callsign', 'BAW123');
  await expect(page.locator('#trip-watch-status')).toContainText(/rate limit/i);
  await expectEmptyPlanes(page);
  await page.clock.runFor(89999);
  expect(requests.target).toHaveLength(1);
  await page.clock.runFor(1);
  await expect.poll(() => requests.target.length).toBe(2);
  expectTarget(requests.target[1], 'callsign', 'BAW123');
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  expect(requests.route).toHaveLength(0);
  expect(requests.area).toHaveLength(0);
});
