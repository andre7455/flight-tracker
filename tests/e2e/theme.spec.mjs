import { test, expect } from '@playwright/test';

async function prepare(page) {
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
      historyEnabled: false,
    },
  }));
  await page.route('**/api/flights?*', (route) => route.fulfill({
    json: { flights: [], time: Math.floor(Date.now() / 1000), stale: false },
  }));
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://tile.openstreetmap.org/**', (route) => route.abort());
}

test('defaults to system theme and follows changes until a manual choice', async ({
  page,
}) => {
  await prepare(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(
    page.getByRole('button', { name: 'Switch to light mode' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgb(21, 30, 34)',
  );
  await expect(page.locator('.leaflet-tile-pane')).not.toHaveCSS(
    'filter',
    'saturate(0.65)',
  );
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('manual choice persists across reloads and toggles both directions', async ({
  page,
}) => {
  await prepare(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  expect(await page.evaluate(() => localStorage.getItem('waypoint-theme'))).toBe(
    'dark',
  );
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    'content',
    '#151e22',
  );
  await page.getByRole('button', { name: 'Switch to light mode' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgb(252, 253, 252)',
  );
  expect(await page.evaluate(() => localStorage.getItem('waypoint-theme'))).toBe(
    'light',
  );
});

test('theme toggle works without local storage and fits small mobile screens', async ({
  page,
}) => {
  await prepare(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() {
      throw new Error('Storage blocked');
    },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(
    page.getByRole('button', { name: 'Switch to light mode' }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
