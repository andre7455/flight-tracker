import { test, expect } from '@playwright/test';

// Synthetic records are test fixtures only, never fallback application data.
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
const day = (offset) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const catalog = (items = airports) => ({
  airports: items,
  total: items.length,
  truncated: false,
  source: 'OurAirports',
  updatedAt: '2026-10-31T00:00:00Z',
});
const live = () => ({
  flights: [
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
  ],
  time: Math.floor(Date.now() / 1000),
  stale: false,
});
function board(url) {
  const params = new URL(url).searchParams;
  const airport = airports.find((item) => item.icao === params.get('airport'));
  const direction = params.get('direction');
  const date = params.get('date');
  const begin = Date.parse(`${date}T00:00:00Z`) / 1000;
  return {
    airport,
    direction,
    date,
    begin,
    end: begin + 86400,
    historical: true,
    source: 'OpenSky Network',
    flights: [
      {
        icao24: 'def456',
        callsign: direction === 'arrivals' ? 'BAW101' : 'BAW202',
        departureAirport: direction === 'departures' ? airport.icao : 'LFPG',
        arrivalAirport: direction === 'arrivals' ? airport.icao : 'KJFK',
        departureTime: begin + 3600,
        arrivalTime: begin + 7200,
      },
    ],
  };
}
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
      airportHistoryEnabled: true,
    },
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({ json: live() }));
  await page.route('**/api/airports?*', (route) => {
    const query = new URL(route.request().url()).searchParams
      .get('q')
      ?.toLowerCase();
    return route.fulfill({
      json: catalog(
        query
          ? airports.filter((airport) => [
            airport.icao,
            airport.iata,
            airport.name,
            airport.municipality,
          ].some((value) => value.toLowerCase().includes(query)))
          : airports,
      ),
    });
  });
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({ json: board(route.request().url()) }));
}
async function openHeathrow(page) {
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Airport EGLL: London Heathrow Airport' })
    .click();
}

test('airport markers show dated arrivals and departures as historical observations', async ({
  page,
}) => {
  await prepare(page);
  await openHeathrow(page);
  await expect(page.locator('#airport-card')).toBeVisible();
  await expect(page.locator('#airport-card')).toContainText(
    'HISTORICAL FLIGHTS · NOT A LIVE BOARD',
  );
  await expect(page.locator('#airport-board')).toContainText('BAW101');
  await expect(page.locator('#airport-board')).toContainText('02:00 UTC');
  await expect(page.locator('#airport-board')).toContainText(
    'not confirmed gate or runway times',
  );
  await expect(page.locator('#airport-date')).toHaveValue(day(-1));
  await page.getByRole('tab', { name: 'Departures', exact: true }).click();
  await expect(page.locator('#airport-board')).toContainText('BAW202');
  await expect(page.locator('#airport-board')).toContainText('01:00 UTC');
  await expect(page.locator('#airport-board')).toContainText('First observed');
  await page.locator('#airport-date').fill(day(-2));
  await expect(page.locator('.airport-board-summary')).toContainText(day(-2));
  await expect(page.locator('#airport-date')).toHaveAttribute('max', day(-1));
});

test('airport search finds worldwide airports and exits aircraft follow mode', async ({
  page,
}) => {
  await prepare(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await page.getByRole('button', { name: 'Follow aircraft', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop following' })).toBeVisible();
  await page
    .getByRole('searchbox', { name: 'Find airport by name or code' })
    .fill('JFK');
  await page.locator('.airport-search-result').click();
  await expect(page.locator('#airport-card')).toContainText('John F Kennedy');
  await expect(page.locator('#airport-board')).toContainText('KJFK');
  await expect(page.locator('#detail-card')).toBeHidden();
  await expect(page.locator('#list-heading-label')).toHaveText('IN THIS AREA');
  await expect(page.locator('#airport-results')).toBeHidden();
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#airport-card')).toBeHidden();
  await expect(page.locator('#detail-card')).toBeVisible();
});

test('unconfigured historical access shows an error without fake records or breaking live flights', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({
    status: 503,
    json: {
      code: 'AIRPORT_HISTORY_NOT_CONFIGURED',
      message:
          'Airport arrival/departure history requires OpenSky API credentials. These are historical records, not a live board.',
    },
  }));
  await openHeathrow(page);
  await expect(page.locator('#airport-board')).toContainText(
    'Flight records unavailable',
  );
  await expect(page.locator('#airport-board')).toContainText(
    'requires OpenSky API credentials',
  );
  await expect(page.locator('.airport-flight-record')).toHaveCount(0);
  await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
  await expect(page.locator('.flight-row')).toHaveCount(1);
  await expect(page.locator('.airport-map-marker')).toHaveCount(2);
});

test('failed board refresh clears previous records instead of keeping stale data', async ({
  page,
}) => {
  await prepare(page);
  await openHeathrow(page);
  await expect(page.locator('#airport-board')).toContainText('BAW101');
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({
    status: 502,
    json: { message: 'OpenSky is unavailable.' },
  }));
  await page
    .getByRole('button', { name: 'Refresh airport records', exact: true })
    .click();
  await expect(page.locator('#airport-board')).toContainText(
    'OpenSky is unavailable',
  );
  await expect(page.locator('.airport-flight-record')).toHaveCount(0);
  await expect(page.locator('#airport-board')).not.toContainText('BAW101');
});

test('empty airport history is not presented as a confirmed lack of traffic', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({ json: { ...board(route.request().url()), flights: [] } }));
  await openHeathrow(page);
  await expect(page.locator('#airport-board')).toContainText(
    'not confirmation that the airport had no traffic',
  );
  await expect(page.locator('.airport-flight-record')).toHaveCount(0);
});

test('late arrivals response cannot replace the newer departures view', async ({
  page,
}) => {
  await prepare(page);
  let arrivals;
  await page.route('**/api/airport-flights?*', (route) => {
    if (
      new URL(route.request().url()).searchParams.get('direction') === 'arrivals'
    ) {
      arrivals = route;
      return undefined;
    }
    return route.fulfill({ json: board(route.request().url()) });
  });
  await openHeathrow(page);
  await expect.poll(() => Boolean(arrivals)).toBe(true);
  await page.getByRole('tab', { name: 'Departures', exact: true }).click();
  await expect(page.locator('#airport-board')).toContainText('BAW202');
  await arrivals.fulfill({ json: board(arrivals.request().url()) });
  await expect(
    page.getByRole('tab', { name: 'Departures', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#airport-board')).not.toContainText('BAW101');
});

test('mobile airport panel does not block map controls or cause horizontal overflow', async ({
  page,
}) => {
  await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: /Show flights/ }).click();
  await page
    .getByRole('searchbox', { name: 'Find airport by name or code' })
    .fill('LHR');
  await page.locator('.airport-search-result').click();
  await expect(page.locator('#airport-board')).toContainText('BAW101');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Toggle airport markers' }).click();
  await expect(page.locator('.airport-map-marker')).toHaveCount(0);
  await expect(page.locator('#airport-card')).toBeHidden();
});

test('airport and flight names are escaped and catalog failures do not invent markers', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/airport-flights?*', (route) => {
    const data = board(route.request().url());
    data.flights[0].callsign = '<img src=x onerror=alert(1)>';
    return route.fulfill({ json: data });
  });
  await openHeathrow(page);
  await expect(page.locator('#airport-board')).toContainText(
    '<img src=x onerror=alert(1)>',
  );
  await expect(page.locator('#airport-board img')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close airport details' }).click();
  await page.getByRole('button', { name: 'Toggle airport markers' }).click();
  await page.route('**/api/airports?*', (route) => route.fulfill({ status: 503, json: { message: 'Catalog unavailable.' } }));
  await page.getByRole('button', { name: 'Toggle airport markers' }).click();
  await expect(page.locator('#airport-layer-status')).toContainText(
    'could not load',
  );
  await expect(page.locator('.airport-map-marker')).toHaveCount(0);
});
