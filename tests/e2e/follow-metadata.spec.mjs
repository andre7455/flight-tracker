import { test, expect } from '@playwright/test';

const flight = (overrides = {}) => ({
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
  ...overrides,
});
const snapshot = (flights) => ({
  flights,
  time: Math.floor(Date.now() / 1000),
  stale: false,
  source: 'OpenSky Network',
});

async function prepare(page) {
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
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.route('**/api/config', (route) => route.fulfill({
    json: {
      refreshInterval: 15000,
      personalTrackingDefault: false,
      historyEnabled: false,
    },
  }));
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: snapshot([
      flight(),
      flight({
        icao24: 'def456',
        callsign: 'DLH456',
        longitude: 10,
        latitude: 48,
      }),
    ]),
  }));
}
async function select(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'View BAW123' }).click();
}
async function expectCentered(page) {
  await expect(page.locator('.leaflet-zoom-anim')).toHaveCount(0);
  // Verify the actual rendered selected aircraft occupies the map center, without
  // exposing a production debugging API or relying on Leaflet private state.
  await expect
    .poll(() => page.locator('canvas.aircraft-canvas').evaluate((canvas) => {
      const ctx = canvas.getContext('2d');
      const { data } = ctx.getImageData(
        Math.round(canvas.width / 2) - 10,
        Math.round(canvas.height / 2) - 10,
        20,
        20,
      );
      let pixels = 0;
      Array.from(
        { length: Math.max(0, Math.ceil((data.length - 0) / 4)) },
        (_, iterationIndex) => 0 + iterationIndex * 4,
      ).forEach((i) => {
        if (
          data[i] === 25
            && data[i + 1] === 79
            && data[i + 2] === 70
            && data[i + 3] > 240
        ) pixels += 1;
      });
      return pixels;
    }))
    .toBeGreaterThan(4);
}
async function tileZoom(page) {
  return page
    .locator('.leaflet-tile')
    .last()
    .evaluate((image) => Number(new URL(image.src).pathname.split('/')[1]));
}

test('follow stays centered through button, wheel and double-click zoom, with no zoom polling loop', async ({
  page,
}) => {
  await prepare(page);
  let focused = 0;
  await page.route('**/api/flights?icao24=abc123', (route) => {
    focused += 1;
    return route.fulfill({ json: snapshot([flight()]) });
  });
  await select(page);
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop following' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect.poll(() => focused).toBe(1);
  await expectCentered(page);
  const zoom = await tileZoom(page);
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect.poll(() => tileZoom(page)).toBe(zoom + 1);
  await expectCentered(page);
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect.poll(() => tileZoom(page)).toBe(zoom);
  await expectCentered(page);
  const bounds = await page.locator('#map').boundingBox();
  await page.mouse.move(bounds.x + 100, bounds.y + bounds.height * 0.35);
  await page.mouse.wheel(0, -300);
  await expect.poll(() => tileZoom(page)).toBeGreaterThan(zoom);
  await expectCentered(page);
  const wheelZoom = await tileZoom(page);
  await page.mouse.dblclick(bounds.x + 120, bounds.y + bounds.height * 0.35);
  await expect.poll(() => tileZoom(page)).toBe(wheelZoom + 1);
  await expectCentered(page);
  await page.waitForTimeout(1000);
  expect(focused).toBe(1);
});

test('follow tracks fresh updates outside the old viewport and can be stopped', async ({
  page,
}) => {
  await prepare(page);
  let position = { latitude: 50, longitude: 8 };
  await page.route('**/api/flights?icao24=abc123', (route) => route.fulfill({ json: snapshot([flight(position)]) }));
  await select(page);
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await expect(page.locator('#flight-count')).toHaveText('1');
  await expectCentered(page);
  const zoom = await tileZoom(page);
  position = { latitude: 56, longitude: 20 };
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('#detail-card')).toContainText('56.0000°, 20.0000°');
  await expectCentered(page);
  expect(await tileZoom(page)).toBe(zoom);
  await page.getByRole('button', { name: 'Stop following' }).click();
  await expect(
    page.getByRole('button', { name: 'Follow aircraft', exact: true }),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#list-heading-label')).toHaveText('IN THIS AREA');
  await expect(page.locator('.flight-row')).toHaveCount(2);
});

test('following survives manual map drags and ends when closing selection or changing regions', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/flights?icao24=abc123', (route) => route.fulfill({ json: snapshot([flight()]) }));
  await select(page);
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await expectCentered(page);
  const bounds = await page.locator('#map').boundingBox();
  await page.mouse.move(bounds.x + 120, bounds.y + 250);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 220, bounds.y + 300, { steps: 6 });
  await page.mouse.up();
  await expectCentered(page);
  await page.getByRole('button', { name: 'North America', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Follow aircraft', exact: true }),
  ).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expect(page.locator('#list-heading-label')).toHaveText('IN THIS AREA');
});

['missing', 'failure'].forEach((iterationValue) => {
  const outcome = iterationValue;

  test(`follow stops safely on ${outcome} current aircraft data`, async ({
    page,
  }) => {
    await prepare(page);
    let lost = false;
    await page.route('**/api/flights?icao24=abc123', (route) => route.fulfill(
      lost && outcome === 'failure'
        ? { status: 502, json: { message: 'Provider unavailable.' } }
        : { json: snapshot(lost ? [] : [flight()]) },
    ));
    await select(page);
    await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
    await expect(page.locator('#flight-count')).toHaveText('1');
    lost = true;
    await page.getByRole('button', { name: 'Refresh flights' }).click();
    await expect(page.locator('#detail-card')).toBeHidden();
    await expect(page.locator('.flight-row')).toHaveCount(0);
    await expect(page.locator('#list-heading-label')).toHaveText('IN THIS AREA');
    await expect(page.locator('#notice')).toContainText(
      outcome === 'missing' ? 'Following stopped' : 'No aircraft are displayed',
    );
  });
});

test('aircraft info combines reference identity/operator with live telemetry without guessing a destination', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/aircraft?*', (route) => route.fulfill({
    json: {
      icao24: 'abc123',
      callsign: 'BAW123',
      source: 'ADSBDB',
      retrievedAt: Math.floor(Date.now() / 1000),
      aircraft: {
        registration: 'G-TEST',
        type: 'Airbus A320',
        icaoType: 'A320',
        manufacturer: 'Airbus',
        owner: '<img src=x onerror=alert(1)>',
        country: 'United Kingdom',
      },
      airline: {
        name: 'British Airways',
        icao: 'BAW',
        iata: 'BA',
        callsign: 'SPEEDBIRD',
      },
      referenceData: true,
    },
  }));
  await select(page);
  await page.getByRole('tab', { name: 'Aircraft info' }).click();
  await expect(page.locator('#detail-panel')).toContainText('G-TEST');
  await expect(page.locator('#detail-panel')).toContainText('British Airways');
  await expect(page.locator('#detail-panel')).toContainText('REFERENCE DATA');
  await expect(page.locator('#detail-panel')).toContainText(
    'no verified current-flight source',
  );
  await expect(page.locator('#detail-panel img')).toHaveCount(0);
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
  await page.getByRole('tab', { name: 'Live position' }).click();
  await expect(page.locator('#detail-panel')).toContainText('32,808');
});

test('reference-data outage does not clear fresh live aircraft and supports retry', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/aircraft?*', (route) => route.fulfill({
    status: 502,
    json: { message: 'Aircraft lookup unavailable.' },
  }));
  await select(page);
  await page.getByRole('tab', { name: 'Aircraft info' }).click();
  await expect(page.locator('#detail-panel')).toContainText(
    'Aircraft lookup unavailable.',
  );
  await expect(page.locator('.flight-row')).toHaveCount(2);
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
  await expect(
    page.getByRole('button', { name: 'Retry aircraft lookup' }),
  ).toBeVisible();
});

test('landing clears the rendered trail and takeoff or reselecting starts a new path', async ({
  page,
}) => {
  await prepare(page);
  const start = Math.floor(Date.now() / 1000);
  let step = 0;
  let ground = false;
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: snapshot([
      flight({
        latitude: 50 + step / 10,
        onGround: ground,
        lastPosition: start + step,
        lastContact: start + step,
      }),
    ]),
  }));
  const painted = () => page
    .locator('.leaflet-overlay-pane canvas:not(.aircraft-canvas)')
    .evaluate((canvas) => {
      const pixels = canvas
        .getContext('2d')
        .getImageData(0, 0, canvas.width, canvas.height).data;
      return pixels.some((value, index) => index % 4 === 3 && value > 0);
    });
  await select(page);
  await expect.poll(painted).toBe(false);
  step = 1;
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('#detail-panel')).toContainText('50.1000°');
  await expect.poll(painted).toBe(true);
  step = 2;
  ground = true;
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('.flight-state strong')).toHaveText('ON THE GROUND');
  await expect.poll(painted).toBe(false);
  step = 3;
  ground = false;
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('.flight-state strong')).toHaveText('IN THE AIR');
  await expect.poll(painted).toBe(false);
  step = 4;
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('#detail-panel')).toContainText('50.4000°');
  await expect.poll(painted).toBe(true);
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await expect.poll(painted).toBe(false);
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect.poll(painted).toBe(false);
});
