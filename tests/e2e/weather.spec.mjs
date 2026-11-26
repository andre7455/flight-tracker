import { test, expect } from '@playwright/test';

const airports = [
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
  {
    icao: 'KJFK',
    iata: 'JFK',
    name: 'John F Kennedy International Airport',
    latitude: 40.64,
    longitude: -73.78,
    country: 'US',
    municipality: 'New York',
    type: 'large_airport',
    scheduledService: true,
  },
];
// Fixtures are confined to tests; production weather is always source observations.
const weather = (airport = 'EGLL', overrides = {}) => ({
  airport,
  available: true,
  source: 'NOAA Aviation Weather Center',
  sourceUrl: 'https://aviationweather.gov/',
  maxAgeSeconds: 5400,
  refreshInterval: 300000,
  observation: {
    station: airport,
    observedAt: Math.floor(Date.now() / 1000) - 600,
    temperatureC: 15,
    dewpointC: 9,
    windDirectionDegrees: 80,
    windVariable: false,
    windSpeedKt: 6,
    windGustKt: 12,
    visibilitySm: 6,
    visibilityAtLeast: true,
    pressureHpa: 1031,
    flightCategory: 'VFR',
    weather: null,
    clouds: [{ cover: 'BKN', baseFt: 2000 }],
    ceilingFt: 2000,
    rawMetar: `METAR ${airport} 311520Z AUTO 08006G12KT 9999 BKN020 15/09 Q1031`,
    reportType: 'METAR',
    ...overrides,
  },
});
async function prepare(page) {
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  }));
  await page.route('**/api/config', (route) => route.fulfill({
    json: {
      refreshInterval: 15000,
      personalTrackingDefault: false,
      authenticated: false,
      airportHistoryEnabled: false,
    },
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: { flights: [], time: Math.floor(Date.now() / 1000), stale: false },
  }));
  await page.route('**/api/airports?*', (route) => {
    const query = new URL(route.request().url()).searchParams
      .get('q')
      ?.toLowerCase();
    const found = query
      ? airports.filter((item) => (
        [item.name, item.icao, item.iata].some((value) => value.toLowerCase().includes(query))
      ))
      : airports;
    return route.fulfill({
      json: {
        airports: found,
        total: found.length,
        source: 'OurAirports',
        updatedAt: '2026-10-31T00:00:00Z',
      },
    });
  });
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({
    status: 503,
    json: { message: 'Historical flight records require credentials.' },
  }));
  await page.route('**/api/weather?*', (route) => route.fulfill({
    json: weather(new URL(route.request().url()).searchParams.get('airport')),
  }));
}
async function openWeather(page) {
  await page.goto('/');
  if (page.viewportSize().width <= 760) {
    await page.getByRole('button', { name: /Show flights/ }).click();
    await page
      .getByRole('searchbox', { name: 'Find airport by name or code' })
      .fill('LHR');
    await page.locator('.airport-search-result').click();
  } else {
    await page
      .getByRole('button', { name: 'Airport EGLL: London Heathrow Airport' })
      .click();
  }
  await page.getByRole('tab', { name: 'Weather', exact: true }).click();
}

test('weather works without credentials and clearly separates observed METARs from historical flights', async ({
  page,
}) => {
  await prepare(page);
  let requests = 0;
  await page.route('**/api/weather?*', (route) => {
    requests += 1;
    return route.fulfill({ json: weather() });
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Airport EGLL: London Heathrow Airport' })
    .click();
  await expect(page.locator('#airport-board')).toContainText('require credentials');
  expect(requests).toBe(0);
  await page.getByRole('tab', { name: 'Weather', exact: true }).click();
  await expect(page.locator('#airport-weather')).toContainText(
    'NOAA Aviation Weather Center',
  );
  await expect(page.locator('#airport-weather')).toContainText('08006G12KT');
  await expect(page.locator('#airport-weather')).toContainText(
    '80° true · 6 kt · gusts 12 kt',
  );
  await expect(page.locator('#airport-weather')).toContainText(
    '2,000 ft above ground',
  );
  await expect(page.locator('#airport-weather')).toContainText(
    'Independent of the historical',
  );
  await expect(page.locator('#airport-weather')).toContainText('Observed');
  await expect(page.locator('.weather-category')).toHaveText('VFR');
  await expect(page.locator('#airport-date')).toHaveCount(0);
  expect(requests).toBe(1);
  await page.getByRole('tab', { name: 'Departures', exact: true }).click();
  await expect(page.locator('#airport-weather')).toHaveCount(0);
  await expect(page.locator('#airport-date')).toBeVisible();
});

test('failed weather refresh removes readings and does not change live flight availability', async ({
  page,
}) => {
  await prepare(page);
  await openWeather(page);
  await expect(page.locator('.weather-metrics')).toBeVisible();
  await page.route('**/api/weather?*', (route) => route.fulfill({
    status: 502,
    json: { message: 'Weather provider unavailable.', retryAfter: 60 },
  }));
  await page
    .getByRole('button', { name: 'Refresh airport weather', exact: true })
    .click();
  await expect(page.locator('#airport-weather')).toContainText(
    'Weather provider unavailable',
  );
  await expect(page.locator('.weather-metrics')).toHaveCount(0);
  await expect(page.locator('#raw-weather')).toHaveCount(0);
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
});

test('airports with no weather reports do not receive modeled or nearby substitutes', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/weather?*', (route) => route.fulfill({
    json: {
      airport: 'EGLL',
      source: 'NOAA Aviation Weather Center',
      available: false,
      observation: null,
      message: 'No current METAR report is available for this airport.',
    },
  }));
  await openWeather(page);
  await expect(page.locator('#airport-weather')).toContainText(
    'No current METAR report',
  );
  await expect(page.locator('#airport-weather')).toContainText(
    'No nearby station or modeled conditions',
  );
  await expect(page.locator('.weather-metrics')).toHaveCount(0);
});

['expired', 'future', 'wrong station'].forEach((iterationValue) => {
  const kind = iterationValue;

  test(`rejects a ${kind} observation even on an HTTP 200 response`, async ({
    page,
  }) => {
    await prepare(page);
    await page.route('**/api/weather?*', (route) => route.fulfill({
      json: weather(
        'EGLL',
        kind === 'wrong station'
          ? { station: 'KJFK' }
          : {
            observedAt:
                  Math.floor(Date.now() / 1000)
                  + (kind === 'expired' ? -5400 : 3600),
          },
      ),
    }));
    await openWeather(page);
    await expect(page.locator('#airport-weather')).toContainText(
      'Weather unavailable',
    );
    await expect(page.locator('.weather-metrics')).toHaveCount(0);
  });
});

test('freshness watchdog removes an observation when it reaches its age limit', async ({
  page,
}) => {
  await prepare(page);
  await page.clock.install();
  await page.route('**/api/weather?*', (route) => route.fulfill({
    json: weather('EGLL', { observedAt: Math.floor(Date.now() / 1000) - 5340 }),
  }));
  await openWeather(page);
  await expect(page.locator('.weather-metrics')).toBeVisible();
  await page.clock.fastForward(61000);
  await expect(page.locator('.weather-metrics')).toHaveCount(0);
  await expect(page.locator('#airport-weather')).toContainText('expired');
});

test('refreshes weather periodically only while its airport view is active', async ({
  page,
}) => {
  await prepare(page);
  await page.clock.install();
  let requests = 0;
  await page.route('**/api/weather?*', (route) => {
    requests += 1;
    return route.fulfill({ json: weather() });
  });
  await openWeather(page);
  await expect(page.locator('.weather-metrics')).toBeVisible();
  await page.clock.fastForward(300000);
  await expect.poll(() => requests).toBe(2);
  await expect(page.locator('.weather-metrics')).toBeVisible();
  await page.getByRole('button', { name: 'Close airport details' }).click();
  await page.clock.fastForward(300000);
  expect(requests).toBe(2);
});

test('a late weather response cannot overwrite a different airport', async ({
  page,
}) => {
  await prepare(page);
  let first;
  await page.route('**/api/weather?*', (route) => {
    const airport = new URL(route.request().url()).searchParams.get('airport');
    if (airport === 'EGLL') {
      first = route;
      return undefined;
    }
    return route.fulfill({ json: weather('KJFK', { temperatureC: -3 }) });
  });
  await openWeather(page);
  await expect.poll(() => Boolean(first)).toBe(true);
  await page
    .getByRole('searchbox', { name: 'Find airport by name or code' })
    .fill('JFK');
  await page.locator('.airport-search-result').click();
  await page.getByRole('tab', { name: 'Weather', exact: true }).click();
  await expect(page.locator('#airport-weather')).toContainText('Station KJFK');
  await first.fulfill({ json: weather('EGLL') });
  await expect(page.locator('#airport-weather')).toContainText('Station KJFK');
  await expect(page.locator('#airport-weather')).not.toContainText('Station EGLL');
});

test('raw METAR is escaped and small mobile dark-mode weather remains usable', async ({
  page,
}) => {
  await prepare(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/weather?*', (route) => route.fulfill({
    json: weather('EGLL', {
      rawMetar: '<img src=x onerror=alert(1)>',
      windVariable: true,
      windDirectionDegrees: null,
      windSpeedKt: 0,
      windGustKt: null,
      temperatureC: 0,
    }),
  }));
  await openWeather(page);
  await expect(page.locator('#airport-weather')).toContainText('Calm');
  await page.locator('#raw-weather summary').click();
  await expect(page.locator('#raw-weather code')).toHaveText(
    '<img src=x onerror=alert(1)>',
  );
  await expect(page.locator('#raw-weather img')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
});

test('going offline immediately removes weather readings', async ({
  page,
  context,
}) => {
  await prepare(page);
  await openWeather(page);
  await expect(page.locator('.weather-metrics')).toBeVisible();
  await context.setOffline(true);
  await expect(page.locator('.weather-metrics')).toHaveCount(0);
  await expect(page.locator('#airport-weather')).toContainText('offline');
});
