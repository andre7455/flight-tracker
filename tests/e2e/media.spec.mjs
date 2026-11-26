import { test, expect } from '@playwright/test';

// Images and silent audio below exist only as isolated test fixtures.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
function silentWav() {
  const samples = 160000;
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}
const aircraft = () => [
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
    altitude: 9000,
    velocity: 190,
    heading: 180,
    verticalRate: 0,
    onGround: false,
    lastPosition: Math.floor(Date.now() / 1000),
    lastContact: Math.floor(Date.now() / 1000),
    squawk: '1000',
  },
];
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
const photo = (icao24 = 'abc123', photographer = 'Test Photographer') => ({
  icao24,
  source: 'Airport-Data.com',
  referenceData: true,
  available: true,
  photo: {
    imageUrl:
      'https://airport-data.com/images/aircraft/thumbnails/001/000/001000001.jpg',
    pageUrl: 'https://airport-data.com/aircraft/photo/001000001',
    photographer,
  },
});
const feeds = [
  {
    id: 'tower',
    label: 'Test tower',
    frequency: '119.1 MHz',
    streamUrl: 'https://radio.example/fixture/tower.wav',
    provider: 'Test source',
    providerUrl: 'https://radio.example/terms',
    mimeType: null,
  },
  {
    id: 'ground',
    label: 'Test ground',
    frequency: '121.9 MHz',
    streamUrl: 'https://radio.example/fixture/ground.wav',
    provider: 'Test source',
    providerUrl: 'https://radio.example/terms',
    mimeType: null,
  },
];
async function prepare(page, { configured = false } = {}) {
  const requests = [];
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({ contentType: 'image/png', body: png }));
  await page.route('https://airport-data.com/images/**', (route) => route.fulfill({ contentType: 'image/png', body: png }));
  await page.route('https://radio.example/fixture/**', (route) => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: 'audio/wav', body: silentWav() });
  });
  await page.route('**/api/config', (route) => route.fulfill({
    json: {
      refreshInterval: 15000,
      personalTrackingDefault: false,
      authenticated: false,
      historyEnabled: false,
      airportHistoryEnabled: false,
    },
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: {
      flights: aircraft(),
      time: Math.floor(Date.now() / 1000),
      stale: false,
    },
  }));
  await page.route('**/api/photos?*', (route) => route.fulfill({
    json: photo(new URL(route.request().url()).searchParams.get('icao24')),
  }));
  await page.route('**/api/airport-flights?*', (route) => route.fulfill({
    status: 503,
    json: { message: 'Historical records unavailable.' },
  }));
  await page.route('**/api/airports?*', (route) => {
    const query = new URL(route.request().url()).searchParams
      .get('q')
      ?.toLowerCase();
    const matches = query
      ? airports.filter((item) => (
        [item.name, item.icao, item.iata].some((value) => value.toLowerCase().includes(query))
      ))
      : airports;
    return route.fulfill({
      json: {
        airports: matches,
        total: matches.length,
        source: 'OurAirports',
        updatedAt: '2026-10-31T00:00:00Z',
      },
    });
  });
  await page.route('**/api/atc?*', (route) => {
    const airport = new URL(route.request().url()).searchParams.get('airport');
    return route.fulfill({
      json: {
        airport,
        feeds: configured ? feeds : [],
        directory: {
          name: 'LiveATC',
          url: `https://www.liveatc.net/search/?icao=${airport}`,
          coverageVerified: false,
        },
        liveVerified: false,
      },
    });
  });
  return requests;
}
async function openAtc(page) {
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Airport EGLL: London Heathrow Airport' })
    .click();
  await page.getByRole('tab', { name: 'ATC radio', exact: true }).click();
}

test('flight photos show an exact source link, photographer credit and reference warning', async ({
  page,
}) => {
  await prepare(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#aircraft-photo img')).toHaveAttribute(
    'src',
    photo().photo.imageUrl,
  );
  await expect
    .poll(() => page
      .locator('#aircraft-photo img')
      .evaluate((image) => image.complete && image.naturalWidth > 0))
    .toBe(true);
  await expect(page.locator('#aircraft-photo')).toContainText(
    'Photo © Test Photographer',
  );
  await expect(page.locator('#aircraft-photo')).toContainText('not a live image');
  await expect(page.locator('#aircraft-photo figure>a')).toHaveAttribute(
    'href',
    photo().photo.pageUrl,
  );
  await expect(page.locator('#aircraft-photo img')).toHaveAttribute('alt', /ABC123/);
});

['lookup failure', 'no photo', 'image failure', 'unsafe image'].forEach(
  (iterationValue) => {
    const failure = iterationValue;

    test(`photo ${failure} never produces a generic or broken fallback image`, async ({
      page,
    }) => {
      await prepare(page);
      if (failure === 'lookup failure') {
        await page.route('**/api/photos?*', (route) => route.fulfill({
          status: 502,
          json: { message: 'Photograph provider unavailable.' },
        }));
      }
      if (failure === 'no photo') await page.route('**/api/photos?*', (route) => route.fulfill({ json: { ...photo(), available: false, photo: null } }));
      if (failure === 'image failure') await page.route('https://airport-data.com/images/**', (route) => route.abort());
      if (failure === 'unsafe image') {
        await page.route('**/api/photos?*', (route) => route.fulfill({
          json: {
            ...photo(),
            photo: {
              ...photo().photo,
              imageUrl: ['javascript', 'alert(1)'].join(':'),
            },
          },
        }));
      }
      await page.goto('/');
      await page.getByRole('button', { name: 'View BAW123' }).click();
      await expect(page.locator('#aircraft-photo .loading-ring')).toHaveCount(0);
      await expect(page.locator('#aircraft-photo img')).toHaveCount(0);
      await expect(page.locator('#live-label')).toHaveText('LIVE DATA');
      await expect(page.locator('.flight-row')).toHaveCount(2);
    });
  },
);

test('late photo replies cannot attach to a different aircraft; stale live data clears photos too', async ({
  page,
}) => {
  await prepare(page);
  let first;
  await page.route('**/api/photos?*', (route) => {
    const icao = new URL(route.request().url()).searchParams.get('icao24');
    if (icao === 'abc123') {
      first = route;
      return undefined;
    }
    return route.fulfill({ json: photo(icao, 'Second Photographer') });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect.poll(() => Boolean(first)).toBe(true);
  await page.getByRole('button', { name: 'View DLH456' }).click();
  await expect(page.locator('#aircraft-photo')).toContainText('Second Photographer');
  await first.fulfill({ json: photo() });
  await expect(page.locator('#aircraft-photo img')).toHaveAttribute('alt', /DEF456/);
  await expect(page.locator('#aircraft-photo')).not.toContainText(
    'Photo © Test Photographer',
  );
  await page.route('**/api/flights?*', (route) => route.fulfill({
    status: 502,
    json: { message: 'Flight feed unavailable.' },
  }));
  await page.getByRole('button', { name: 'Refresh flights' }).click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await expect(page.locator('#detail-card img')).toHaveCount(0);
});

test('ATC defaults to an airport-specific directory link without claiming feed coverage or playing audio', async ({
  page,
}) => {
  const streams = await prepare(page);
  await openAtc(page);
  await expect(page.locator('#airport-atc')).toContainText(
    'No in-app feeds are configured',
  );
  await expect(page.locator('#airport-atc')).toContainText(
    'coverage and live availability have not been verified',
  );
  await expect(
    page.getByRole('link', { name: /Check EGLL feeds on LiveATC/ }),
  ).toHaveAttribute('href', 'https://www.liveatc.net/search/?icao=EGLL');
  await expect(page.locator('#airport-atc audio')).toHaveCount(0);
  expect(streams).toEqual([]);
  await expect(page.locator('#airport-date')).toHaveCount(0);
});

test('permitted ATC sources only connect after Play, support source changes and fully disconnect', async ({
  page,
}) => {
  const streams = await prepare(page, { configured: true });
  await openAtc(page);
  const audio = page.locator('#atc-audio');
  await expect(audio).toBeVisible();
  expect(await audio.getAttribute('src')).toBeNull();
  expect(await audio.evaluate((player) => player.paused)).toBe(true);
  expect(streams).toEqual([]);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await expect
    .poll(() => audio.evaluate((player) => !player.paused && player.readyState >= 2))
    .toBe(true);
  await expect(page.locator('#atc-playback-status')).toContainText(
    'timing and live status are not verified',
  );
  expect(streams.some((url) => url.endsWith('/tower.wav'))).toBe(true);
  await audio.evaluate((player) => {
    window.testOldAudio = player;
  });
  await page.locator('#atc-feed-select').selectOption('ground');
  expect(
    await page.evaluate(
      () => window.testOldAudio.paused
        && window.testOldAudio.getAttribute('src') === null,
    ),
  ).toBe(true);
  expect(await audio.getAttribute('src')).toBeNull();
  expect(streams.some((url) => url.endsWith('/ground.wav'))).toBe(false);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await expect
    .poll(() => audio.evaluate((player) => !player.paused && player.readyState >= 2))
    .toBe(true);
  await page.getByRole('button', { name: 'Disconnect radio', exact: true }).click();
  expect(
    await audio.evaluate((player) => player.paused && !player.getAttribute('src')),
  ).toBe(true);
});

test('switching tabs or selecting an aircraft destroys the previous audio session', async ({
  page,
}) => {
  await prepare(page, { configured: true });
  await openAtc(page);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await expect
    .poll(() => page.locator('#atc-audio').evaluate((player) => !player.paused))
    .toBe(true);
  await page.locator('#atc-audio').evaluate((player) => {
    window.testOldAudio = player;
  });
  await page.getByRole('tab', { name: 'Arrivals', exact: true }).click();
  expect(
    await page.evaluate(
      () => window.testOldAudio.paused
        && !window.testOldAudio.getAttribute('src')
        && !window.testOldAudio.isConnected,
    ),
  ).toBe(true);
  await expect(page.locator('#atc-audio')).toHaveCount(0);
  await page.getByRole('tab', { name: 'ATC radio', exact: true }).click();
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await page.locator('#atc-audio').evaluate((player) => {
    window.testOldAudio = player;
  });
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#airport-card')).toBeHidden();
  expect(
    await page.evaluate(
      () => window.testOldAudio.paused && !window.testOldAudio.getAttribute('src'),
    ),
  ).toBe(true);
});

test('ATC offline and hidden-tab events disconnect without automatic reconnection', async ({
  page,
  context,
}) => {
  await prepare(page, { configured: true });
  await openAtc(page);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await expect
    .poll(() => page.locator('#atc-audio').evaluate((player) => !player.paused))
    .toBe(true);
  await context.setOffline(true);
  await expect(page.locator('#atc-playback-status')).toContainText('offline');
  expect(await page.locator('#atc-audio').getAttribute('src')).toBeNull();
  await context.setOffline(false);
  await expect(page.locator('#atc-playback-status')).toContainText(
    'Nothing resumes automatically',
  );
  expect(await page.locator('#atc-audio').getAttribute('src')).toBeNull();
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#atc-playback-status')).toContainText('hidden');
  expect(await page.locator('#atc-audio').getAttribute('src')).toBeNull();
});

test('failed configured audio never falls back to a guessed or recorded stream', async ({
  page,
}) => {
  await prepare(page, { configured: true });
  await page.route('https://radio.example/fixture/**', (route) => route.abort());
  await openAtc(page);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await expect(page.locator('#atc-playback-status')).toContainText(
    'No replacement audio is played',
  );
  await expect(page.locator('#atc-audio')).toHaveAttribute(
    'src',
    feeds[0].streamUrl,
  );
  await expect(page.getByRole('link', { name: /Check EGLL feeds/ })).toBeVisible();
});

test('mobile photos and permitted ATC controls fit and close safely', async ({
  page,
}) => {
  await prepare(page, { configured: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await page.getByRole('button', { name: /Show flights/ }).click();
  await page.getByRole('button', { name: 'View BAW123' }).click();
  await expect(page.locator('#aircraft-photo img')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Close aircraft details' }).click();
  await page.getByRole('button', { name: /Show flights/ }).click();
  await page
    .getByRole('searchbox', { name: 'Find airport by name or code' })
    .fill('LHR');
  await page.locator('.airport-search-result').click();
  await page.getByRole('tab', { name: 'ATC radio', exact: true }).click();
  await expect(page.locator('#atc-audio')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Play radio', exact: true }).click();
  await page.locator('#atc-audio').evaluate((player) => {
    window.testOldAudio = player;
  });
  await page.getByRole('button', { name: 'Close airport details' }).click();
  expect(
    await page.evaluate(
      () => window.testOldAudio.paused && !window.testOldAudio.getAttribute('src'),
    ),
  ).toBe(true);
});

test('ATC config failures still offer the public directory and reject unsafe audio URLs', async ({
  page,
}) => {
  await prepare(page);
  await page.route('**/api/atc?*', (route) => route.fulfill({
    json: {
      airport: 'EGLL',
      feeds: [{ ...feeds[0], streamUrl: ['javascript', 'alert(1)'].join(':') }],
    },
  }));
  await openAtc(page);
  await expect(page.locator('#airport-atc')).toContainText(
    'In-app radio unavailable',
  );
  await expect(page.locator('#atc-audio')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Check EGLL feeds/ })).toHaveAttribute(
    'href',
    'https://www.liveatc.net/search/?icao=EGLL',
  );
});
