import { test, expect } from '@playwright/test';

const epoch = 1_800_000_000;

function watch(overrides = {}) {
  return {
    id: 'aircraft',
    status: 'tracking',
    time: epoch,
    lastPollAt: epoch,
    nextPollAt: epoch + 1,
    flight: {
      icao24: 'abc123',
      latitude: 51,
      longitude: 0,
      altitude: 50,
      onGround: false,
      lastPosition: epoch,
      lastContact: epoch,
    },
    trail: [],
    ...overrides,
  };
}

async function prepare(page, watches = [watch()]) {
  const state = {
    watches, reads: [], failure: null, hold: null, unexpected: [],
  };
  await page.clock.install({ time: new Date(epoch * 1000) });
  await page.clock.pauseAt(new Date(epoch * 1000));
  await page.route('**/cadence-test', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<button id="tracking-followed"></button><section id="followed-panel">'
      + '<button id="followed-refresh">Refresh</button><div id="followed-list"></div>'
      + '<div id="followed-detail-note"></div></section>',
  }));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/followed' || url.search !== '?trails=1'
      || route.request().method() !== 'GET') {
      state.unexpected.push(url.href);
      await route.abort();
      return;
    }
    state.reads.push(await page.evaluate(() => Date.now()));
    if (state.hold) await state.hold;
    if (state.failure) {
      await route.fulfill(state.failure);
      return;
    }
    await route.fulfill({ json: { watches: state.watches } });
  });
  await page.goto('/cadence-test');
  await page.evaluate(async (moduleUrl) => {
    const { createFollowedFlightsView } = await import(moduleUrl);
    const view = createFollowedFlightsView({
      onList: () => {
        const { body } = document;
        body.dataset.renders = String(Number(body.dataset.renders || 0) + 1);
      },
    });
    view.setEnabled(true);
    view.setVisible(true);
  }, '/js/followed-flights.js');
  await expect(page.locator('[data-watch-id]')).toHaveCount(watches.length);
  await expect.poll(() => state.reads.length).toBe(1);
  return state;
}

async function expectNextRead(page, state, delay) {
  const count = state.reads.length;
  const renders = Number(await page.locator('body').getAttribute('data-renders'));
  await page.clock.runFor(delay - 1);
  expect(state.reads).toHaveLength(count);
  await page.clock.runFor(1);
  await expect.poll(() => state.reads.length).toBe(count + 1);
  await expect(page.locator('body')).toHaveAttribute('data-renders', String(renders + 1));
}

test('the minimum fleet schedule drives one-second reads without detail or provider calls', async ({ page }) => {
  const state = await prepare(page, [
    watch({ id: 'normal', nextPollAt: epoch + 15 }),
    watch({ id: 'low' }),
  ]);
  await expectNextRead(page, state, 1000);
  await expectNextRead(page, state, 1000);
  expect(state.reads).toEqual([epoch * 1000, epoch * 1000 + 1000, epoch * 1000 + 2000]);
  expect(state.unexpected).toEqual([]);
});

const fallbacks = [
  ['normal airborne', { nextPollAt: epoch + 15 }],
  ['below 1000 m', { nextPollAt: epoch + 10 }],
  ['below 500 m', { nextPollAt: epoch + 5 }],
  ['missing schedule', { nextPollAt: undefined }],
  ['null schedule', { lastPollAt: null }],
  ['string schedule', { nextPollAt: String(epoch + 1) }],
  ['zero interval', { nextPollAt: epoch }],
  ['negative interval', { nextPollAt: epoch - 1 }],
  ['missing flight', { flight: null }],
  ['last-known only', { flight: null, lastKnown: { flight: watch().flight, time: epoch } }],
  ['landed', { status: 'landed' }],
  ['waiting', { status: 'waiting' }],
  ['error status', { status: 'error' }],
  ['backend error', { lastError: 'Provider unavailable' }],
  ['on ground', { flight: { ...watch().flight, onGround: true } }],
  ['stale snapshot', { time: epoch - 60 }],
  ['stale position', { flight: { ...watch().flight, lastPosition: epoch - 60 } }],
  ['stale contact', { flight: { ...watch().flight, lastContact: epoch - 60 } }],
  ['future snapshot', { time: epoch + 6 }],
];

fallbacks.forEach(([label, overrides]) => {
  test(`${label} keeps the default five-second read cadence`, async ({ page }) => {
    const state = await prepare(page, [watch(overrides)]);
    await expectNextRead(page, state, 5000);
    expect(state.unexpected).toEqual([]);
  });
});

test('new backend schedules accelerate reads and telemetry gaps restore five seconds', async ({ page }) => {
  const state = await prepare(page, [watch({ nextPollAt: epoch + 15 })]);
  state.watches = [watch()];
  await expectNextRead(page, state, 5000);
  state.watches = [watch({ flight: null })];
  await expectNextRead(page, state, 1000);
  await expectNextRead(page, state, 5000);
});

test('cached one-second schedules stop accelerating when the observation becomes stale', async ({ page }) => {
  const state = await prepare(page, [watch({ time: epoch - 28 })]);
  await expectNextRead(page, state, 1000);
  await expectNextRead(page, state, 1000);
  await expectNextRead(page, state, 5000);
});

test('Retry-After and body cooldowns override the fast schedule and manual refresh', async ({ page }) => {
  const state = await prepare(page);
  state.failure = {
    status: 429,
    headers: { 'Retry-After': '8' },
    json: { message: 'Cooling down', retryAfter: 12 },
  };
  await page.clock.runFor(1000);
  await expect(page.getByRole('alert')).toHaveText('Cooling down');
  expect(state.reads).toHaveLength(2);
  state.failure = null;
  await page.locator('#followed-refresh').click();
  await expectNextRead(page, state, 12000);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectNextRead(page, state, 1000);
});

test('read failures retain the existing error retry rather than the cached fast schedule', async ({ page }) => {
  const state = await prepare(page);
  state.failure = { status: 503, json: { message: 'Unavailable' } };
  await page.clock.runFor(1000);
  await expect(page.getByRole('alert')).toHaveText('Unavailable');
  state.failure = null;
  await expectNextRead(page, state, 15000);
});

test('a pending fast read cannot overlap timer or manual refresh reads', async ({ page }) => {
  const state = await prepare(page);
  let release;
  state.hold = new Promise((resolve) => { release = resolve; });
  await page.clock.runFor(1000);
  await expect.poll(() => state.reads.length).toBe(2);
  await page.locator('#followed-refresh').click();
  await page.clock.runFor(4000);
  expect(state.reads).toHaveLength(2);
  const renders = Number(await page.locator('body').getAttribute('data-renders'));
  state.hold = null;
  release();
  await expect(page.locator('body')).toHaveAttribute('data-renders', String(renders + 1));
  await expectNextRead(page, state, 1000);
});

['hidden', 'offline'].forEach((environment) => {
  test(`${environment} pauses fast reads and resuming refreshes immediately`, async ({ page }) => {
    const state = await prepare(page);
    await page.evaluate((mode) => {
      if (mode === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        window.dispatchEvent(new Event('offline'));
      }
    }, environment);
    await page.clock.runFor(5000);
    expect(state.reads).toHaveLength(1);
    await page.evaluate((mode) => {
      if (mode === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
        window.dispatchEvent(new Event('online'));
      }
    }, environment);
    await expect.poll(() => state.reads.length).toBe(2);
    await expectNextRead(page, state, 1000);
  });
});
