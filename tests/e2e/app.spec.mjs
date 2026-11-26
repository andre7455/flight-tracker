import { test, expect } from '@playwright/test';

// Test fixtures only. The production application never substitutes synthetic data.
const flights = () => [
  {
    icao24: 'abc123',
    callsign: 'BAW123',
    country: 'United Kingdom',
    longitude: 8,
    latitude: 50,
    altitude: 10000,
    velocity: 200,
    heading: 90,
    verticalRate: 0,
    onGround: false,
    lastPosition: Math.floor(Date.now() / 1000),
    lastContact: Math.floor(Date.now() / 1000),
    squawk: '1000',
  },
  {
    icao24: 'def456',
    callsign: 'DLH456',
    country: 'Germany',
    longitude: 10,
    latitude: 48,
    altitude: 0,
    velocity: 0,
    heading: 0,
    verticalRate: 0,
    onGround: true,
    lastPosition: Math.floor(Date.now() / 1000),
    lastContact: Math.floor(Date.now() / 1000),
    squawk: null,
  },
];
async function mockFeed(page, { history = false } = {}) {
  await page.route('**/api/photos?*', (route) => route.fulfill({
    json: {
      icao24: new URL(route.request().url()).searchParams.get('icao24'),
      source: 'Airport-Data.com',
      referenceData: true,
      available: false,
      photo: null,
    },
  }));
  await page.route('**/api/airports?*', (route) => route.fulfill({
    json: {
      airports: [],
      total: 0,
      source: 'OurAirports',
      updatedAt: '2026-10-31T00:00:00Z',
    },
  }));
  await page.route('**/api/config', (route) => route.fulfill({
    json: {
      refreshInterval: 15000,
      personalTrackingDefault: false,
      historyEnabled: history,
    },
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: {
      flights: flights(),
      time: Math.floor(Date.now() / 1000),
      source: 'OpenSky Network',
      cached: false,
      stale: false,
    },
  }));
  // External map/font availability must not determine interaction test outcomes.
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  }));
}
test('loads the geographic map, draws aircraft and shows details', async ({
  page,
}) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mockFeed(page);
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
  await expect(page.locator('.leaflet-container')).toBeVisible();
  await expect(page.locator('canvas.aircraft-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expect(page.locator('#detail-card')).toContainText('32,808');
  await expect(page.locator('#detail-card')).toContainText('389');
  await page.getByRole('tab', { name: 'Recent flights' }).click();
  await expect(page.locator('#detail-panel')).toContainText('credentials');
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  expect(errors).toEqual([]);
});
test('search and status filters affect aircraft results', async ({ page }) => {
  await mockFeed(page);
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'In the air', exact: true }).click();
  await expect(page.locator('.flight-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'All aircraft', exact: true }).click();
  await page.locator('#search').fill('Germany');
  await expect(page.locator('.flight-row')).toHaveCount(1);
  await expect(page.locator('.flight-row')).toContainText('DLH456');
  await page.locator('#search').fill('not-an-aircraft');
  await expect(page.getByText('No matching aircraft')).toBeVisible();
});
test('recent flights display provider-reported previous routes', async ({
  page,
}) => {
  await mockFeed(page, { history: true });
  await page.route('**/api/history?*', (route) => route.fulfill({
    json: {
      flights: [
        {
          icao24: 'abc123',
          callsign: 'BAW98',
          departureAirport: 'EGLL',
          arrivalAirport: 'EDDF',
          departureTime: 1793332800,
          arrivalTime: 1793338200,
        },
      ],
    },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await page.getByRole('tab', { name: 'Recent flights' }).click();
  await expect(page.locator('.history-route')).toContainText('EGLL');
  await expect(page.locator('.history-route')).toContainText('EDDF');
  await expect(page.locator('#detail-panel')).toContainText('overnight');
});
test('outages show a truthful error and no substitute aircraft', async ({
  page,
}) => {
  await mockFeed(page);
  await page.route('**/api/flights?*', (route) => route.fulfill({
    status: 429,
    json: {
      code: 'UPSTREAM_RATE_LIMITED',
      message: 'OpenSky rate limit reached.',
      retryAfter: 60,
    },
  }));
  await page.goto('/');
  await expect(page.locator('#live-label')).toHaveText('UNAVAILABLE');
  await expect(page.locator('#notice')).toContainText('rate limit');
  await expect(page.locator('.flight-row')).toHaveCount(0);
  await expect(page.locator('#flight-list')).toContainText(
    'Live flight data unavailable',
  );
});
test('mobile map and flight drawer work without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFeed(page);
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await page.getByRole('button', { name: /Show flights/ }).click();
  await expect(page.locator('.sidebar')).toHaveClass(/open/);
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/);
  await expect(page.locator('#detail-card')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
test('upstream text is escaped in list and details', async ({ page }) => {
  await mockFeed(page);
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: {
      flights: [{ ...flights()[0], callsign: '<img src=x onerror=alert(1)>' }],
      time: Math.floor(Date.now() / 1000),
      stale: false,
    },
  }));
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(1);
  await expect(page.locator('.flight-callsign')).toHaveText(
    '<img src=x onerror=alert(1)>',
  );
  await expect(page.locator('#flight-list img')).toHaveCount(0);
});

test('a failed refresh clears previously live aircraft and selected details', async ({
  page,
}) => {
  await mockFeed(page);
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#detail-card')).toBeVisible();
  await page.route('**/api/flights?*', (route) => route.fulfill({
    status: 502,
    json: { message: 'Provider unavailable.' },
  }));
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('#live-label')).toHaveText('UNAVAILABLE');
  await expect(page.locator('.flight-row')).toHaveCount(0);
  await expect(page.locator('#detail-card')).toBeHidden();
  await expect(page.locator('#flight-count')).toHaveText('0');
  await expect(page.locator('#notice')).toContainText('No aircraft are displayed');
  expect(
    await page.locator('canvas.aircraft-canvas').evaluate(
      (canvas) => !canvas
        .getContext('2d')
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((value) => value !== 0),
    ),
  ).toBe(true);
});

['old snapshot', 'future snapshot', 'stale fallback'].forEach((iterationValue) => {
  const kind = iterationValue;

  test(`rejects ${kind} even when returned with HTTP 200`, async ({ page }) => {
    await mockFeed(page);
    await page.route('**/api/flights?*', (route) => route.fulfill({
      json: {
        flights: flights(),
        time:
            Math.floor(Date.now() / 1000)
            + (() => {
              if (kind === 'old snapshot') return -60;
              return kind === 'future snapshot' ? 60 : 0;
            })(),
        stale: kind === 'stale fallback',
      },
    }));
    await page.goto('/');
    await expect(page.locator('#live-label')).toHaveText('UNAVAILABLE');
    await expect(page.locator('.flight-row')).toHaveCount(0);
  });
});

test('drops missing or outdated aircraft positions from a fresh snapshot', async ({
  page,
}) => {
  await mockFeed(page);
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: {
      flights: [
        { ...flights()[0], lastPosition: Math.floor(Date.now() / 1000) - 60 },
        { ...flights()[1], lastPosition: null },
      ],
      time: Math.floor(Date.now() / 1000),
    },
  }));
  await page.goto('/');
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
  await expect(page.locator('.flight-row')).toHaveCount(0);
});

test('freshness watchdog clears aircraft while a refresh is still pending', async ({
  page,
}) => {
  await mockFeed(page);
  await page.clock.install();
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await page.route('**/api/flights?*', () => {});
  await page.clock.fastForward(31000);
  await expect(page.locator('.flight-row')).toHaveCount(0);
  await expect(page.locator('#live-label')).toHaveText('UNAVAILABLE');
  await expect(page.locator('#notice')).toContainText('expired');
});

test('going offline immediately clears aircraft', async ({ page, context }) => {
  await mockFeed(page);
  await page.goto('/');
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await context.setOffline(true);
  await expect(page.locator('.flight-row')).toHaveCount(0);
  await expect(page.locator('#live-label')).toHaveText('UNAVAILABLE');
});
