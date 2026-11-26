import { test, expect } from '@playwright/test';

async function expectMapControls(page) {
  await expect(page.locator('#followed-fullscreen')).toHaveCount(1);
  await expect(
    page.locator('.map-tools > #followed-fullscreen.map-tool'),
  ).toHaveCount(1);
  await [
    'locate-button',
    'airports-toggle',
    'followed-fullscreen',
    'zoom-in',
    'zoom-out',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const id = iterationValue;

    const button = page.locator(`#${id}`);
    await expect(button).toBeVisible();
    expect(
      await button.evaluate((buttonLocal) => {
        const rect = buttonLocal.getBoundingClientRect();
        const map = document.querySelector('#map').getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const style = getComputedStyle(buttonLocal);
        const svg = buttonLocal.querySelector('svg');
        return (
          rect.width >= 30
          && rect.width <= 40
          && rect.height >= 30
          && rect.height <= 40
          && rect.left >= map.left
          && rect.right <= map.right
          && rect.top >= map.top
          && rect.bottom <= map.bottom
          && rect.left >= 0
          && rect.right <= window.innerWidth
          && rect.top >= 0
          && rect.bottom <= window.innerHeight
          && style.visibility === 'visible'
          && Number(style.opacity) > 0
          && style.backgroundColor !== 'rgba(0, 0, 0, 0)'
          && !buttonLocal.closest('.sidebar')
          && document.elementFromPoint(x, y)?.closest('button') === buttonLocal
          && (!svg
            || (svg.getBoundingClientRect().width > 0
              && getComputedStyle(svg).stroke !== 'none'))
        );
      }),
    ).toBe(true);
  }, Promise.resolve());
  await expect(page.locator('#followed-fullscreen')).toHaveText('');
}

// Exercise the real app and Leaflet renderer; only network data and the browser
// fullscreen boundary are replaced so failures/late promises are deterministic.
const origin = 'http://127.0.0.1:3099';
const epoch = Date.parse('2026-11-03T12:00:00Z');
const aircraft = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    icao24: 'abc123',
    callsign: 'BAW123',
    latitude: 50,
    longitude: 8,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    icao24: 'def456',
    callsign: 'DLH456',
    latitude: 40,
    longitude: -70,
  },
];
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const card = (page, index) => page.locator(`[data-watch-id="${aircraft[index].id}"]`);

function watch(item, now, state) {
  const observed = state.frozenAt ?? now;
  const flight = {
    ...item,
    country: 'United Kingdom',
    altitude: state.altitude ?? 10000,
    velocity: 200,
    heading: 90,
    verticalRate: 0,
    onGround: false,
    lastPosition: observed,
    lastContact: observed,
    squawk: '1000',
  };
  const historical = state.historical === item.id;
  const trail = [60, 45, 15].map((age, index) => ({
    latitude: item.latitude - 0.3 + index / 10,
    longitude: item.longitude - 0.3 + index / 10,
    altitude: 6000 + index * 2000,
    time: epoch / 1000 - age,
    breakBefore: false,
  }));
  return {
    id: item.id,
    label: item.callsign,
    target: { kind: 'callsign', value: item.callsign },
    trackingTarget: { kind: 'hex', value: item.icao24.toUpperCase() },
    status: historical ? 'lost' : 'tracking',
    createdAt: epoch / 1000 - 120,
    updatedAt: now,
    lastPollAt: now,
    nextPollAt: now + 15,
    landedAt: null,
    expiresAt: null,
    airborneSeen: true,
    source: 'ADSB.lol',
    lastError: null,
    sampled: false,
    pointCount: trail.length,
    trail,
    time: historical ? null : observed,
    flight: historical ? null : flight,
    lastKnown: {
      time: historical ? observed - 90 : observed,
      flight: historical
        ? { ...flight, lastPosition: observed - 90, lastContact: observed - 90 }
        : flight,
    },
  };
}

async function prepare(page, { native = 'denied', state = {} } = {}) {
  const requests = {
    lists: [],
    details: [],
    forbidden: [],
    unexpected: [],
  };
  const items = state.aircraft ?? aircraft;
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.clock.install({ time: new Date(epoch) });
  await page.clock.pauseAt(new Date(epoch));
  await page.addInitScript((mode) => {
    document.addEventListener(
      'load',
      (event) => {
        if (
          event.target.tagName !== 'SCRIPT'
          || !window.L?.Map
          || window.testFocusMapHook
        ) return;
        window.testFocusMapHook = true;
        window.L.Map.addInitHook(function testCallback() {
          window.testFocusMap = this;
        });
      },
      true,
    );
    window.testFullscreen = { requests: [], exits: 0 };
    let current = null;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => current,
    });
    document.exitFullscreen = async () => {
      window.testFullscreen.exits += 1;
      current = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    window.testNativeExit = () => document.exitFullscreen();
    Element.prototype.requestFullscreen = mode === 'unsupported'
      ? undefined
      : function testCallback() {
        window.testFullscreen.requests.push(
          `${this.tagName.toLowerCase()}.${this.className}`,
        );
        if (mode === 'throw') throw new Error('Fullscreen unavailable');
        if (mode === 'denied') {
          return Promise.reject(
            new DOMException('Permission denied', 'NotAllowedError'),
          );
        }
        const enterLocal = () => {
          current = this;
          document.dispatchEvent(new Event('fullscreenchange'));
        };
        if (mode === 'pending') {
          return new Promise((resolve) => {
            window.testResolveFullscreen = () => {
              enterLocal();
              resolve();
            };
          });
        }
        enterLocal();
        return Promise.resolve();
      };
  }, native);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      if (url.hostname === 'tile.openstreetmap.org') return route.fulfill({ contentType: 'image/png', body: png });
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const now = await page.evaluate(() => Date.now() / 1000);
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
          updatedAt: '2026-11-03T00:00:00Z',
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
    if (url.pathname === '/api/followed' && request.method() === 'GET') {
      requests.lists.push({ url: url.href, time: now });
      return route.fulfill({
        json: {
          watches: items.map((item) => watch(item, now, state)),
          serverTime: now,
          retentionSeconds: 3600,
        },
      });
    }
    const match = url.pathname.match(/^\/api\/followed\/([^/]+)$/);
    if (match && request.method() === 'GET') {
      requests.details.push(match[1]);
      return route.fulfill({
        json: watch(
          items.find((item) => item.id === match[1]),
          now,
          state,
        ),
      });
    }
    if (['/api/flights', '/api/target'].includes(url.pathname)) requests.forbidden.push(url.href);
    else requests.unexpected.push(`${request.method()} ${url.pathname}`);
    // Boat switching is tested separately from the saved-only network assertions.
    if (url.pathname === '/api/boats') return route.fulfill({ json: { vessels: [], time: now, available: false } });
    if (url.pathname === '/api/followed-boats') return route.fulfill({ json: { watches: [] } });
    return route.fulfill({
      status: 503,
      json: { message: 'No provider requests allowed in saved focus tests.' },
    });
  });
  await page.goto('/');
  await expect(page.locator('#tracking-followed')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await expect.poll(() => requests.details).toEqual([aircraft[0].id]);
  await page.clock.runFor(100);
  await page.evaluate(() => {
    window.testOriginalDetail = document.querySelector('#detail-card');
    window.testOriginalDetailParent = window.testOriginalDetail.parentNode;
    window.testOriginalDetailNext = window.testOriginalDetail.nextSibling;
  });
  return requests;
}

async function enter(page, touch = false) {
  await expect(page.locator('#mobile-toggle')).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expectMapControls(page);
  const button = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
  if (touch) await button.tap();
  else await button.click();
  await expect(page.locator('body')).toHaveClass(/followed-focus/);
  await expect(page.locator('#followed-fullscreen')).toHaveAccessibleName(
    'Exit fullscreen',
  );
  await expect(page.locator('#followed-fullscreen')).toHaveAttribute(
    'title',
    'Exit fullscreen',
  );
  await expect(page.locator('#followed-fullscreen svg path')).toHaveAttribute(
    'd',
    'M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5',
  );
  await page.clock.runFor(150);
  await expectMapControls(page);
}

async function expectRestored(page) {
  await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
  await expect(page.locator('#followed-fullscreen')).toHaveAttribute(
    'aria-label',
    'Enter fullscreen',
  );
  await expect(page.locator('#followed-fullscreen')).toHaveAttribute(
    'title',
    'Enter fullscreen',
  );
  await expect(page.locator('#followed-fullscreen svg path')).toHaveAttribute(
    'd',
    'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
  );
  expect(
    await page.evaluate(() => {
      const cardLocal = document.querySelector('#detail-card');
      return (
        cardLocal === window.testOriginalDetail
        && cardLocal.parentNode === window.testOriginalDetailParent
        && cardLocal.nextSibling === window.testOriginalDetailNext
      );
    }),
  ).toBe(true);
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page.locator('.region-bar')).toBeVisible();
  await page.clock.runFor(150);
}

async function expectHeadingStructure(page) {
  await expect(page.locator('#followed-panel > .followed-heading')).toHaveCount(1);
  await expect(page.locator('#followed-panel > #followed-list')).toHaveCount(1);
  await expect(
    page.locator('#followed-panel > #followed-focus-details'),
  ).toHaveCount(1);
  await expect(
    page.locator(
      '.followed-heading #followed-list, .followed-heading #followed-focus-details',
    ),
  ).toHaveCount(0);
  await expect(page.locator('#followed-panel')).not.toContainText('v>');
}

async function expectGeometry(page, mobile = false) {
  await expectHeadingStructure(page);
  await expect(page.locator('.topbar')).toBeHidden();
  await expect(page.locator('.region-bar')).toBeHidden();
  await expect(page.locator('#mobile-toggle')).toBeHidden();
  await expect(page.locator('.map-tools')).toBeVisible();
  await expectMapControls(page);
  await expect(page.locator('.map-legend')).toBeVisible();
  await [
    '.transport-modes',
    '.tracking-modes',
    '#trip-finder',
    '.airport-finder',
    '#flight-list',
    '.list-footer',
    '#flight-itinerary-panel',
    '#followed-focus-details',
    '#followed-focus-status',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const selector = iterationValue;

    await expect(page.locator(selector).first()).toBeHidden();
  }, Promise.resolve());
  await expect(page.locator('#followed-focus-details > #detail-card')).toHaveCount(
    1,
  );
  await expect(page.locator('.map-section > #detail-card')).toHaveCount(0);
  await expect(page.locator('#aircraft-photo')).toBeHidden();
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate((mobileLocal) => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const rail = rect('.sidebar');
        const map = rect('#map');
        const workspace = rect('main.workspace');
        const panel = document.querySelector('#followed-panel');
        const size = window.testFocusMap.getSize();
        const detail = rect('#detail-card');
        return {
          width: mobileLocal
            ? rail.width >= 150 && rail.width <= 180
            : Math.abs(rail.width - 260) < 1,
          adjacent: Math.abs(rail.right - map.left) < 1,
          fullHeight:
            Math.abs(workspace.top) < 1
            && Math.abs(map.top) < 1
            && Math.abs(map.height - window.innerHeight) < 1,
          fullWidth:
            Math.abs(map.right - window.innerWidth) < 1
            && Math.abs(workspace.width - window.innerWidth) < 1,
          noScroll:
            document.documentElement.scrollWidth <= window.innerWidth
            && document.body.scrollWidth <= window.innerWidth
            && panel.scrollWidth <= panel.clientWidth + 1,
          detailInRail: detail.left >= rail.left && detail.right <= rail.right + 1,
          mapSize:
            Math.abs(size.x - map.width) < 1 && Math.abs(size.y - map.height) < 1,
        };
      }, mobile);
    })
    .toEqual({
      width: true,
      adjacent: true,
      fullHeight: true,
      fullWidth: true,
      noScroll: true,
      detailInRail: true,
      mapSize: true,
    });
}

async function fleet(page) {
  await page.clock.runFor(100);
  return page.evaluate(() => {
    const paths = [];
    const planes = [];
    window.testFocusMap.eachLayer((layer) => {
      if (layer instanceof window.L.Polyline && layer.options.trailWatchId) {
        paths.push({
          layer: window.L.stamp(layer),
          id: layer.options.trailWatchId,
          halo: !!layer.options.trailHalo,
          points: layer.getLatLngs().map((p) => [p.lat, p.lng]),
        });
      }
      if (layer.canvas?.classList.contains('aircraft-canvas')) {
        planes.push(
          ...layer.points.map((point) => ({
            icao24: point.flight.icao24,
            stale: !!point.flight.stale,
          })),
        );
      }
    });
    return {
      paths: paths.sort((a, b) => a.layer - b.layer),
      planes: planes.sort((a, b) => a.icao24.localeCompare(b.icao24)),
    };
  });
}

async function expectPaintedFleet(page) {
  await expect
    .poll(async () => {
      await page.clock.runFor(50);
      return page.evaluate((items) => {
        const map = window.testFocusMap;
        const canvas = document.querySelector('canvas.aircraft-canvas');
        const rect = canvas.getBoundingClientRect();
        const bounds = map.getContainer().getBoundingClientRect();
        const ratio = canvas.width / rect.width;
        return items.map((item) => {
          const p = map.latLngToContainerPoint([item.latitude, item.longitude]);
          const x = Math.round((bounds.left + p.x - rect.left) * ratio);
          const y = Math.round((bounds.top + p.y - rect.top) * ratio);
          if (
            p.x < 10
            || p.x > bounds.width - 10
            || p.y < 10
            || p.y > bounds.height - 10
          ) return false;
          return canvas
            .getContext('2d')
            .getImageData(x - 10, y - 10, 20, 20)
            .data.some((v, i) => i % 4 === 3 && v > 0);
        });
      }, aircraft);
    })
    .toEqual([true, true]);
}

function expectSavedOnly(requests) {
  expect(requests.lists.length).toBeGreaterThan(0);
  expect(
    requests.lists.every(
      (read) => new URL(read.url).searchParams.get('trails') === '1',
    ),
  ).toBe(true);
  expect(requests.forbidden).toEqual([]);
  expect(requests.unexpected).toEqual([]);
}

[1440, 320, 390].forEach((iterationValue) => {
  const width = iterationValue;

  test.describe(`scrolling rail ${width}px`, () => {
    const touch = width < 760;
    test.use({ viewport: { width, height: 844 }, isMobile: touch, hasTouch: touch });
    test('list and details are heading siblings and scrolled cards remain selectable below the sticky header', async ({
      page,
    }) => {
      const items = [
        ...aircraft,
        ...Array.from({ length: 14 }, (_, index) => ({
          id: `00000000-0000-4000-8000-${String(index + 3).padStart(12, '0')}`,
          icao24: (0xabc124 + index).toString(16),
          callsign: `BAW${index + 300}`,
          latitude: 45 + index / 10,
          longitude: -30 + index,
        })),
      ];
      const requests = await prepare(page, {
        native: 'unsupported',
        state: { aircraft: items },
      });
      await expectHeadingStructure(page);
      await enter(page, touch);
      await expectGeometry(page, touch);
      await expect(page.locator('#followed-list [data-watch-id]')).toHaveCount(
        items.length,
      );
      expect(
        await page.evaluate(() => {
          const panel = document.querySelector('#followed-panel');
          return panel.scrollHeight > panel.clientHeight;
        }),
      ).toBe(true);
      const lastCard = page.locator(`[data-watch-id="${items.at(-1).id}"]`);
      expect((await lastCard.boundingBox()).y).toBeGreaterThan(844);
      await [items.at(-1), items.at(-3)].reduce(
        async (previousIteration, iterationValueLocal) => {
          await previousIteration;
          const item = iterationValueLocal;

          const target = page.locator(`[data-watch-id="${item.id}"]`);
          await target.evaluate((button) => {
            const panel = document.querySelector('#followed-panel');
            const heading = panel.querySelector('.followed-heading');
            // Align below the sticky heading rather than blindly scrolling the
            // button to the panel top, where a malformed heading can swallow it.
            panel.scrollTop
              += button.getBoundingClientRect().top
              - heading.getBoundingClientRect().bottom
              - 20;
          });
          await page.clock.runFor(100);
          expect(
            await target.evaluate((button) => {
              const panel = document.querySelector('#followed-panel');
              const heading = panel
                .querySelector('.followed-heading')
                .getBoundingClientRect();
              const rail = panel.getBoundingClientRect();
              const rect = button.getBoundingClientRect();
              const x = rect.left + rect.width / 2;
              const y = rect.top + rect.height / 2;
              return (
                panel.scrollTop > 0
                && Math.abs(heading.top - rail.top) < 2
                && heading.height < rail.height / 2
                && rect.top >= heading.bottom
                && rect.bottom <= rail.bottom
                && document.elementFromPoint(x, y)?.closest('[data-watch-id]')
                  === button
              );
            }),
          ).toBe(true);
          if (touch) await target.tap();
          else await target.click();
          await expect(page.locator('#detail-card h2')).toHaveText(item.callsign);
          await expect(target).toHaveAttribute('aria-pressed', 'true');
          await expectHeadingStructure(page);
        },
        Promise.resolve(),
      );
      expect(requests.details).toEqual([
        aircraft[0].id,
        items.at(-1).id,
        items.at(-3).id,
      ]);
      expectSavedOnly(requests);
    });
  });
});

test('flight telemetry includes metric units in normal and fullscreen views without exposing stale readings', async ({
  page,
}) => {
  await prepare(page, { state: { frozenAt: epoch / 1000 } });
  await expect(card(page, 0).locator('.followed-metrics')).toContainText(
    '32,808 ft (10 km)',
  );
  await expect(card(page, 0).locator('.followed-metrics')).toContainText(
    '389 kts (720 km/h)',
  );
  await expect(page.locator('#detail-card .metric-secondary')).toHaveText([
    '10 km',
    '720 km/h',
  ]);
  await enter(page);
  await expect(card(page, 0).locator('.followed-metrics')).toContainText(
    '389 kts (720 km/h)',
  );
  await expect(page.locator('#followed-focus-details .metric-secondary')).toHaveText(
    ['10 km', '720 km/h'],
  );
  await page.clock.runFor(31000);
  await expect(card(page, 0).locator('.followed-status')).toHaveText(
    'LAST KNOWN · NOT LIVE',
  );
  await expect(card(page, 0).locator('.followed-metrics')).not.toContainText('km');
  await expect(page.locator('#detail-card .metric-secondary')).toHaveCount(0);
});

test('the map fullscreen control stays above an aircraft marker and enters and exits by real clicks', async ({
  page,
}) => {
  await prepare(page, { native: 'unsupported' });
  await expectMapControls(page);
  await page.evaluate((item) => {
    const map = window.testFocusMap;
    const rect = document
      .querySelector('#followed-fullscreen')
      .getBoundingClientRect();
    const bounds = map.getContainer().getBoundingClientRect();
    const point = map.latLngToContainerPoint([item.latitude, item.longitude]);
    map.panBy(
      [
        point.x - (rect.left + rect.width / 2 - bounds.left),
        point.y - (rect.top + rect.height / 2 - bounds.top),
      ],
      { animate: false },
    );
  }, aircraft[0]);
  await page.clock.runFor(150);
  expect(
    await page.evaluate((item) => {
      const canvas = document.querySelector('canvas.aircraft-canvas');
      const rect = document
        .querySelector('#followed-fullscreen')
        .getBoundingClientRect();
      const bounds = document.querySelector('#map').getBoundingClientRect();
      const point = window.testFocusMap.latLngToContainerPoint([
        item.latitude,
        item.longitude,
      ]);
      const canvasRect = canvas.getBoundingClientRect();
      const ratio = canvas.width / canvasRect.width;
      const x = Math.round((bounds.left + point.x - canvasRect.left) * ratio);
      const y = Math.round((bounds.top + point.y - canvasRect.top) * ratio);
      return (
        Math.abs(bounds.left + point.x - rect.left - rect.width / 2) < 1
        && Math.abs(bounds.top + point.y - rect.top - rect.height / 2) < 1
        && canvas
          .getContext('2d')
          .getImageData(x - 10, y - 10, 20, 20)
          .data.some((v, i) => i % 4 === 3 && v > 0)
      );
    }, aircraft[0]),
  ).toBe(true);
  await enter(page);
  await page.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expectRestored(page);
});

test('onRequest runs synchronously before availability and preserves the native fullscreen gesture', async ({
  page,
}) => {
  await page.route('**/js/app.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `
    import { createFollowedFocus } from '/js/followed-focus.mjs';
    window.testHookCalls = [];
    window.testAllowFocus = false;
    let available = false;
    document.querySelector('main.workspace').requestFullscreen = () => {
      window.testHookCalls.push(['native', navigator.userActivation.isActive]);
      return Promise.reject(new DOMException('Denied', 'NotAllowedError'));
    };
    createFollowedFocus({
      onRequest: () => {
        window.testHookCalls.push('request');
        available = window.testAllowFocus;
      },
      isAvailable: () => { window.testHookCalls.push('available'); return available; },
      onEnter: () => window.testHookCalls.push('enter'),
      onExit: () => window.testHookCalls.push('exit'),
    });
  `,
  }));
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.testHookCalls)).toEqual([]);
  await page.locator('#followed-fullscreen').click();
  await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
  expect(await page.evaluate(() => window.testHookCalls)).toEqual([
    'request',
    'available',
  ]);
  await page.evaluate(() => {
    window.testAllowFocus = true;
  });
  await page.locator('#followed-fullscreen').click();
  await expect(page.locator('body')).toHaveClass(/followed-focus/);
  expect(await page.evaluate(() => window.testHookCalls)).toEqual([
    'request',
    'available',
    'request',
    'available',
    'enter',
    ['native', true],
  ]);
  await page.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect(page.locator('body')).not.toHaveClass(/followed-focus/);
  expect(await page.evaluate(() => window.testHookCalls.at(-1))).toBe('exit');
  expect(
    await page.evaluate(
      () => window.testHookCalls.filter((call) => call === 'request').length,
    ),
  ).toBe(2);
});

['tracking-personal', 'tracking-explore'].forEach((iterationValue) => {
  const mode = iterationValue;

  test(`${mode}: the normal map button opens followed mode and fullscreen in one click`, async ({
    page,
  }) => {
    await prepare(page);
    await page.locator(`#${mode}`).click();
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await enter(page);
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await page.evaluate(() => window.testFullscreen.requests)).toEqual([
      'main.workspace',
    ]);
    await page.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
    await expectRestored(page);
  });
});

test('boat mode hides the fullscreen control and aircraft mode restores it without overriding hidden', async ({
  page,
}) => {
  await prepare(page);
  await page.locator('#mode-boats').click();
  await expect(page.locator('#followed-fullscreen')).toBeHidden();
  await page.locator('#mode-aircraft').click();
  await expectMapControls(page);
  await page.locator('#followed-fullscreen').evaluate((button) => {
    const buttonLocal = button;

    buttonLocal.hidden = true;
  });
  await expect(page.locator('#followed-fullscreen')).toBeHidden();
});

test('desktop focus shows only compact cards, preserves the fleet, and restores normal details and listeners', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = await prepare(page);
  const before = await fleet(page);
  expect(before.planes.map((plane) => plane.icao24)).toEqual(
    aircraft.map((item) => item.icao24),
  );
  expect(before.paths).toHaveLength(4);
  expect(
    before.paths
      .filter((path) => !path.halo)
      .map((path) => path.id)
      .sort(),
  ).toEqual(aircraft.map((item) => item.id));
  await enter(page);
  await expectGeometry(page);
  await expectPaintedFleet(page);
  expect(await fleet(page)).toEqual(before);
  expect(await page.evaluate(() => window.testFullscreen.requests)).toEqual([
    'main.workspace',
  ]);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  expect(
    await page.evaluate(
      () => document.querySelector('#detail-card') === window.testOriginalDetail,
    ),
  ).toBe(true);
  await Array.from(
    { length: Math.max(0, Math.ceil((aircraft.length - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, index) => {
    await previousIteration;

    await expect(card(page, index).locator('.followed-status')).toHaveText('LIVE');
    await expect(card(page, index).locator('.followed-metrics')).toContainText(
      /32,808 ft.*389 kts/,
    );
    await expect(card(page, index).locator('.followed-points')).toContainText(
      '3 observed points',
    );
  }, Promise.resolve());
  await card(page, 1).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect
    .poll(() => requests.details)
    .toEqual([aircraft[0].id, aircraft[1].id]);
  expect(await fleet(page)).toEqual(before);
  await expect(page.locator('#detail-card')).toBeHidden();
  await expect(page.locator('#flight-itinerary-panel')).toBeHidden();
  await card(page, 0).click();
  await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
  await page.evaluate(() => {
    window.testThemeClicks = 0;
    document.querySelector('#theme-toggle').addEventListener('click', () => {
      const assignedValue = (window.testThemeClicks += 1) - 1;
      return assignedValue;
    });
  });
  await page.locator('#followed-focus-theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => window.testThemeClicks)).toBe(1);
  await page.locator('#followed-fullscreen').click();
  await expectRestored(page);
  await expect(page.locator('#flight-itinerary-panel')).toBeVisible();
  await expect(page.locator('#detail-card')).toBeVisible();
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#detail-close').click();
  await expect(page.locator('#detail-card')).toBeHidden();
  await card(page, 1).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  expect(await fleet(page)).toEqual(before);
  expectSavedOnly(requests);
});

[320, 390].forEach((iterationValue) => {
  const width = iterationValue;

  test.describe(`touch ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
    test('cards stay beside a full-height map without horizontal overflow through repeated entry, pan and zoom', async ({
      page,
    }) => {
      const requests = await prepare(page, { native: 'unsupported' });
      const before = await fleet(page);
      await Array.from(
        { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
        (_, iterationIndex) => 0 + iterationIndex * 1,
      ).reduce(async (previousIteration) => {
        await previousIteration;

        await enter(page, true);
        await expectGeometry(page, true);
        await expectPaintedFleet(page);
        await card(page, 1).tap();
        await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
        await expectGeometry(page, true);
        const zoom = await page.evaluate(() => window.testFocusMap.getZoom());
        await page.locator('#zoom-in').tap();
        await page.clock.runFor(500);
        expect(await page.evaluate(() => window.testFocusMap.getZoom())).toBe(
          zoom + 1,
        );
        await page.evaluate(() => window.testFocusMap.panBy([18, 12], { animate: false }));
        await page.clock.runFor(100);
        // Zooming can legitimately cull off-screen aircraft from the canvas;
        // every recorded path must remain, and Show all must repaint both planes.
        expect((await fleet(page)).paths).toEqual(before.paths);
        await page.locator('#followed-show-all').tap();
        await page.clock.runFor(200);
        await expectPaintedFleet(page);
        expect(await fleet(page)).toEqual(before);
        await page.locator('#followed-fullscreen').tap();
        await expectRestored(page);
        expect(
          await page.evaluate(() => {
            const rect = document.querySelector('#map').getBoundingClientRect();
            const size = window.testFocusMap.getSize();
            return (
              Math.abs(rect.width - size.x) < 1 && Math.abs(rect.height - size.y) < 1
            );
          }),
        ).toBe(true);
      }, Promise.resolve());
      expectSavedOnly(requests);
    });
  });
});

test('five-second collection polling refreshes metrics and selected details without redundant detail GETs', async ({
  page,
}) => {
  const state = {};
  const requests = await prepare(page, { state });
  await enter(page);
  const count = requests.lists.length;
  state.altitude = 11000;
  const elapsed = await page.evaluate((start) => Date.now() - start, epoch);
  await page.clock.runFor(4900 - elapsed);
  expect(requests.lists).toHaveLength(count);
  await page.clock.runFor(200);
  await expect.poll(() => requests.lists.length).toBe(count + 1);
  await expect(card(page, 0).locator('.followed-metrics')).toContainText(
    '36,089 ft',
  );
  await expect(card(page, 1).locator('.followed-metrics')).toContainText(
    '36,089 ft',
  );
  await expect(page.locator('#detail-panel')).toContainText('36,089');
  expect(requests.details).toEqual([aircraft[0].id]);
  // Route callbacks can run after the clock's final 100ms tick.
  expect(requests.lists[1].time - requests.lists[0].time).toBeCloseTo(5, 0);
  await card(page, 1).click();
  await expect
    .poll(() => requests.details)
    .toEqual([aircraft[0].id, aircraft[1].id]);
  // The request log precedes response handling and scheduling the next poll.
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  const next = requests.lists.length;
  await page.clock.runFor(5100);
  await expect.poll(() => requests.lists.length).toBeGreaterThan(next);
  expect(requests.details).toEqual([aircraft[0].id, aircraft[1].id]);
  await page.locator('#followed-fullscreen').click();
  await expectRestored(page);
  state.altitude = 12000;
  const normalReads = requests.lists.length;
  await page.clock.runFor(5100);
  await expect.poll(() => requests.lists.length).toBeGreaterThan(normalReads);
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
  await expect(page.locator('#detail-panel')).toContainText('39,370');
  expect(requests.details).toEqual([aircraft[0].id, aircraft[1].id]);
  expectSavedOnly(requests);
});

test('freshness ages in place without replacing cards, and last-known telemetry is not presented as current', async ({
  page,
}) => {
  const state = { frozenAt: epoch / 1000 - 29, historical: aircraft[1].id };
  const requests = await prepare(page, { state });
  await enter(page);
  await expect(card(page, 1).locator('.followed-status')).toHaveText(
    'LAST KNOWN · NOT LIVE',
  );
  await expect(card(page, 1).locator('.followed-metrics')).not.toContainText(
    /ft|kts/,
  );
  await card(page, 1).click();
  await expect(page.locator('#detail-card .flight-state')).toContainText(
    'LAST KNOWN',
  );
  await expect(page.locator('#detail-panel')).toContainText(
    'Current altitude, speed and flight state are unavailable',
  );
  await expect(page.locator('#detail-panel .metric-value')).toHaveCount(0);
  // Cross the freshness boundary before the next poll, retaining actual nodes
  // to distinguish in-place age updates from list removal/recreation.
  const reads = requests.lists.length;
  await page.evaluate(() => {
    window.testSavedCards = [...document.querySelectorAll('[data-watch-id]')];
  });
  await page.clock.runFor(1100);
  await [0, 1].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const index = iterationValue;

    await expect(card(page, index).locator('.followed-status')).toHaveText(
      'LAST KNOWN · NOT LIVE',
    );
    await expect(card(page, index).locator('.followed-metrics')).not.toContainText(
      /ft|kts/,
    );
  }, Promise.resolve());
  const age = await card(page, 0).locator('.followed-metrics').textContent();
  await page.clock.runFor(1000);
  expect(requests.lists).toHaveLength(reads);
  await expect(card(page, 0).locator('.followed-metrics')).not.toHaveText(age);
  expect(
    await page.evaluate(() => window.testSavedCards.every(
      (node) => node.isConnected
          && document.querySelector(`[data-watch-id="${node.dataset.watchId}"]`)
            === node,
    )),
  ).toBe(true);
  const rendered = await fleet(page);
  expect(rendered.planes).toEqual(
    aircraft.map((item) => ({ icao24: item.icao24, stale: true })),
  );
  expect(rendered.paths).toHaveLength(4);
  expectSavedOnly(requests);
});

['unsupported', 'denied', 'throw', 'success'].forEach((iterationValue) => {
  const native = iterationValue;

  test(`fullscreen ${native}: Escape restores nodes and preserves selection and paths`, async ({
    page,
  }) => {
    const requests = await prepare(page, { native });
    const before = await fleet(page);
    await enter(page);
    await expectGeometry(page);
    if (native === 'success') {
      expect(
        await page.evaluate(
          () => document.fullscreenElement === document.querySelector('main.workspace'),
        ),
      ).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expectRestored(page);
    await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    expect(await fleet(page)).toEqual(before);
    expectSavedOnly(requests);
  });
});

test('a native fullscreen exit restores the normal layout', async ({ page }) => {
  await prepare(page, { native: 'success' });
  await enter(page);
  await page.evaluate(() => window.testNativeExit());
  await expectRestored(page);
  await card(page, 1).click();
  await expect(page.locator('#detail-card h2')).toHaveText('DLH456');
});

test('a native request that resolves after exit cannot re-enter focus or strand native fullscreen', async ({
  page,
}) => {
  await prepare(page, { native: 'pending' });
  await enter(page);
  await page.locator('#followed-fullscreen').click();
  await expectRestored(page);
  await page.evaluate(() => window.testResolveFullscreen());
  await page.clock.runFor(150);
  await expectRestored(page);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  expect(await page.evaluate(() => window.testFullscreen.exits)).toBe(1);
  await enter(page);
  await expectGeometry(page);
});

['tracking-personal', 'mode-boats'].forEach((iterationValue) => {
  const mode = iterationValue;

  test(`programmatic ${mode} click leaves focus and restores the moved detail node`, async ({
    page,
  }) => {
    await prepare(page);
    await enter(page);
    await page.locator(`#${mode}`).evaluate((button) => button.click());
    await expectRestored(page);
    await expect(page.locator(`#${mode}`)).toHaveAttribute('aria-pressed', 'true');
  });
});
