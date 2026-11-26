import { test, expect } from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../backend/server.mjs';

// Only the upstream ADSB.lol feed is synthetic. Browser API requests, static
// assets, Leaflet, manager sampling and disk persistence use the real server.
test('Find flight records on the backend and restores the full trail across browsers and a server restart', async ({
  browser,
}) => {
  test.setTimeout(60000);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'follow-browser-'));
  const followedDataPath = path.join(directory, 'followed.json');
  let now = Math.floor(Date.now() / 1000) * 1000;
  let server;
  let base;
  let sample = 0;
  let hasObservation = true;
  const contexts = new Set();
  const upstream = [];
  const browserRequests = [];

  async function start() {
    server = createServer({
      serveStatic: true,
      followedDataPath,
      boatDataPath: path.join(directory, 'boats.json'),
      aisApiKey: '',
      clientId: '',
      clientSecret: '',
      now: () => now,
      logger: { error() {} },
      fetchImpl: async (url) => {
        const target = new URL(url);
        if (target.hostname !== 'api.adsb.lol') {
          return Response.json(
            { message: 'Reference data unavailable in test.' },
            { status: 503 },
          );
        }
        upstream.push(target.href);
        if (!hasObservation) return Response.json({ now, ac: [] });
        sample += 1;
        const second = /DLH456|def456/i.test(target.pathname);
        return Response.json({
          now,
          ac: [
            {
              hex: second ? 'def456' : 'abc123',
              flight: second ? 'DLH456' : 'BAW123',
              r: second ? 'D-TEST' : 'G-ABCD',
              lat: (second ? 40 : 50) + sample / 100,
              lon: (second ? -70 : 8) + sample / 100,
              seen: 0,
              seen_pos: 0,
              alt_baro: 30000,
              gs: 400,
              track: 90,
            },
          ],
        });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    // Control sampling explicitly rather than depending on wall-clock timers.
    await server.followedFlights.stop();
  }

  async function stop() {
    if (!server) return;
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
    await Promise.all([server.followedFlightsStopped, server.boatsStopped]);
  }

  async function openBrowser() {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    contexts.add(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      document.addEventListener(
        'load',
        (event) => {
          if (
            event.target.tagName !== 'SCRIPT'
            || !window.L?.Map
            || window.testPersistenceMapHook
          ) return;
          window.testPersistenceMapHook = true;
          window.L.Map.addInitHook(function testCallback() {
            window.testPersistenceMap = this;
          });
        },
        true,
      );
    });
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now));
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      // Block external tiles/fonts, never substitute an application API response.
      return url.origin === base ? route.continue() : route.abort();
    });
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/')) {
        browserRequests.push({
          method: request.method(),
          pathname: url.pathname,
          search: url.search,
          body: request.postDataJSON(),
        });
      }
    });
    await page.goto(base);
    return { context, page };
  }

  async function detail(id) {
    const response = await fetch(`${base}/api/followed/${id}`);
    expect(response.status).toBe(200);
    return response.json();
  }

  async function expectTrail(page, expected) {
    await expect(page.locator('#tracking-followed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator(`[data-watch-id="${expected.id}"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('#followed-detail-note')).toContainText(
      /observed historical path/i,
    );
    await expect(page.locator(`[data-watch-id="${expected.id}"]`)).toContainText(
      `${expected.trail.length} observed points`,
    );
    await expect(page.locator('#detail-card h2')).toHaveText('BAW123');
    await expect(page.locator('#follow-button')).toHaveText('Keep centered');
    await expect(page.locator('#follow-button')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect
      .poll(async () => {
        await page.clock.runFor(50);
        return page
          .locator('.leaflet-overlay-pane canvas:not(.aircraft-canvas)')
          .evaluateAll((canvases) => canvases.some((canvas) => {
            const pixels = canvas
              .getContext('2d')
              .getImageData(0, 0, canvas.width, canvas.height).data;
            return pixels.some((value, index) => index % 4 === 3 && value > 0);
          }));
      })
      .toBe(true);
    expect(
      await page.evaluate(() => localStorage.getItem('waypoint.followed-flight')),
    ).toBe(expected.id);
  }

  try {
    await start();
    const first = await openBrowser();
    await expect(first.page.locator('#trip-form')).toBeVisible();
    await first.page.locator('#trip-kind').selectOption('callsign');
    await first.page.locator('#trip-query').fill('BAW123');
    const saved = first.page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/followed'
        && response.request().method() === 'POST',
    );
    await first.page.locator('#trip-form button').click();
    const response = await saved;
    expect(response.status()).toBe(201);
    const watch = await response.json();
    expect(watch.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(watch.target).toEqual({ kind: 'callsign', value: 'BAW123' });
    expect(
      (await server.followedFlights.list()).watches.map((item) => item.id),
    ).toEqual([watch.id]);
    expect(
      browserRequests.filter(
        (request) => request.method === 'POST' && request.pathname === '/api/followed',
      ),
    ).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ kind: 'callsign', value: 'BAW123' }),
      }),
    ]);

    await server.followedFlights.tick();
    expect((await detail(watch.id)).trail).toHaveLength(1);
    await Array.from(
      { length: Math.max(0, Math.ceil((2 - 0) / 1)) },
      (_, iterationIndex) => 0 + iterationIndex * 1,
    ).reduce(async (previousIteration) => {
      await previousIteration;

      now += 16000;
      await server.followedFlights.tick();
      await first.page.clock.runFor(16000);
    }, Promise.resolve());
    const recorded = await detail(watch.id);
    expect(recorded.trail).toHaveLength(3);
    const readsBeforeCollection = upstream.length;
    const summaries = await (await fetch(`${base}/api/followed`)).json();
    expect(summaries.watches[0]).not.toHaveProperty('trail');
    const collection = await (await fetch(`${base}/api/followed?trails=1`)).json();
    expect(collection.watches[0]).toMatchObject({
      id: watch.id,
      trail: recorded.trail,
    });
    expect(upstream).toHaveLength(readsBeforeCollection);
    expect(recorded.lastKnown).toEqual({
      flight: recorded.flight,
      time: recorded.time,
    });
    expect(new Set(recorded.trail.map((point) => point.latitude)).size).toBe(3);
    expect(upstream).toHaveLength(3);
    expect(
      JSON.parse(await readFile(followedDataPath, 'utf8')).watches[0].trail,
    ).toEqual(recorded.trail);
    await first.page.locator('#followed-refresh').click();
    await expectTrail(first.page, recorded);

    await first.page.reload();
    await expectTrail(first.page, recorded);
    await first.context.close();
    contexts.delete(first.context);

    // This context has no localStorage or in-memory path from the first browser.
    const independent = await openBrowser();
    await expectTrail(independent.page, recorded);
    const detailResponse = independent.page.waitForResponse(
      (responseLocal) => new URL(responseLocal.url()).pathname === `/api/followed/${watch.id}`,
    );
    await independent.page.reload();
    expect((await (await detailResponse).json()).trail).toEqual(recorded.trail);
    await expectTrail(independent.page, recorded);
    await independent.context.close();
    contexts.delete(independent.context);

    // Losing the upstream aircraft must persist the observation independently of
    // current telemetry, so even a new browser after restart can show last-known.
    hasObservation = false;
    now += 31000;
    await server.followedFlights.tick();
    const missing = await detail(watch.id);
    expect(missing.flight).toBeNull();
    expect(missing.time).toBeNull();
    expect(missing.lastKnown).toEqual(recorded.lastKnown);
    expect(missing.trail).toEqual(recorded.trail);
    const persisted = JSON.parse(await readFile(followedDataPath, 'utf8'))
      .watches[0];
    expect(persisted.lastKnown).toEqual(recorded.lastKnown);
    expect(persisted.trail).toEqual(recorded.trail);
    expect(upstream).toHaveLength(4);

    await stop();
    await start();
    const restarted = await openBrowser();
    await expectTrail(restarted.page, recorded);
    await expect(restarted.page.locator('#position-tab')).toHaveText(
      'Last known position',
    );
    await expect(
      restarted.page.locator('#detail-card .stale-aircraft'),
    ).toContainText('LAST KNOWN · NOT LIVE');
    await expect(restarted.page.locator('#detail-panel .metrics')).toHaveCount(0);
    await expect(restarted.page.locator('#detail-panel')).toContainText(
      `${recorded.lastKnown.flight.latitude.toFixed(4)}°, ${recorded.lastKnown.flight.longitude.toFixed(4)}°`,
    );
    const restored = await detail(watch.id);
    expect(restored.trail).toEqual(recorded.trail);
    expect(restored.lastKnown).toEqual(recorded.lastKnown);
    expect(
      (await server.followedFlights.list()).watches.map((item) => item.id),
    ).toEqual([watch.id]);
    expect(upstream).toHaveLength(4); // Restoring a path never re-fetches its history.

    hasObservation = true;
    const recoveryDelay = restored.nextPollAt * 1000 - now;
    now += recoveryDelay;
    await server.followedFlights.tick();
    const recovered = await detail(watch.id);
    expect(recovered.flight).not.toBeNull();
    expect(recovered.lastKnown).toEqual({
      flight: recovered.flight,
      time: recovered.time,
    });
    expect(recovered.trail.slice(0, recorded.trail.length)).toEqual(recorded.trail);
    expect(upstream).toHaveLength(5);
    await restarted.page.clock.runFor(recoveryDelay);
    await restarted.page.locator('#followed-refresh').click();
    await expect(restarted.page.locator('#position-tab')).toHaveText(
      'Live position',
    );
    await expect(restarted.page.locator('#detail-card .stale-aircraft')).toHaveCount(
      0,
    );
    await expect(restarted.page.locator('#detail-panel .metrics')).toBeVisible();
    // A second independent origin is restored from collection trails, never by
    // fetching unselected detail or asking the upstream feed for its history.
    const secondResponse = await fetch(`${base}/api/followed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'callsign', value: 'DLH456' }),
    });
    expect(secondResponse.status).toBe(201);
    const secondWatch = await secondResponse.json();
    // The manager samples one due watch per tick, with a global provider gap.
    await Array.from(
      { length: Math.max(0, Math.ceil((4 - 0) / 1)) },
      (_, iterationIndex) => 0 + iterationIndex * 1,
    ).reduce(async (previousIteration) => {
      await previousIteration;

      now += 16000;
      await server.followedFlights.tick();
    }, Promise.resolve());
    const secondRecorded = await detail(secondWatch.id);
    expect(secondRecorded.trail.length).toBeGreaterThanOrEqual(2);
    expect(secondRecorded.trail[0].longitude).toBeLessThan(0);
    const both = await (await fetch(`${base}/api/followed?trails=1`)).json();
    expect(both.watches.find((item) => item.id === secondWatch.id).trail).toEqual(
      secondRecorded.trail,
    );
    const readsAfterSampling = upstream.length;
    const detailReads = () => browserRequests.filter(
      (request) => request.method === 'GET' && request.pathname.startsWith('/api/followed/'),
    );
    const expectBothPaths = async (page) => {
      await expect
        .poll(async () => {
          await page.clock.runFor(50);
          return page.evaluate(() => {
            const ids = new Set();
            window.testPersistenceMap?.eachLayer((layer) => {
              if (layer instanceof window.L.Polyline && !layer.options.trailHalo) {
                ids.add(layer.options.trailWatchId);
              }
            });
            return [...ids].sort();
          });
        })
        .toEqual([watch.id, secondWatch.id].sort());
    };
    await restarted.page.locator('#followed-refresh').click();
    await expectBothPaths(restarted.page);
    await restarted.page.reload();
    await expectBothPaths(restarted.page);
    expect(
      detailReads().every(
        (request) => request.pathname === `/api/followed/${watch.id}`,
      ),
    ).toBe(true);
    const readsBeforeRestoringFleet = detailReads().length;
    await stop();
    await start();
    const restoredFleet = await openBrowser();
    await expectBothPaths(restoredFleet.page);
    // A fresh browser selects the newest recording, but does not fetch the other detail.
    expect(
      detailReads()
        .slice(readsBeforeRestoringFleet)
        .map((request) => request.pathname),
    ).toEqual([`/api/followed/${secondWatch.id}`]);
    expect(upstream).toHaveLength(readsAfterSampling);
    expect(
      browserRequests
        .filter(
          (request) => request.method === 'GET' && request.pathname === '/api/followed',
        )
        .every((request) => request.search === '?trails=1'),
    ).toBe(true);
    expect(
      browserRequests.filter((request) => ['/api/target', '/api/flights'].includes(request.pathname)),
    ).toEqual([]);
    expect(browserRequests.filter((request) => request.method === 'DELETE')).toEqual(
      [],
    );
  } finally {
    await Promise.all([...contexts].map((context) => context.close()));
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
});
