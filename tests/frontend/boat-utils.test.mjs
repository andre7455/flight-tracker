import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isFreshVessel,
  formatEta,
  trailSegments,
  matchesVessel,
  navigationLabel,
  shipTypeLabel,
  escapeHtml,
} from '../../public/js/boat-utils.mjs';
import { createBoatMode } from '../../public/js/boats.js';

const vessel = (mmsi = '123456789', observedAt = Date.now() / 1000) => ({
  mmsi,
  name: 'Test vessel',
  latitude: 50,
  longitude: 2,
  observedAt,
  speed: 3,
  navigationStatus: 0,
});

test('positions expire at 180 seconds and tolerate at most five seconds in the future', () => {
  assert.equal(isFreshVessel(vessel('123456789', 821), 1000), true);
  assert.equal(isFreshVessel(vessel('123456789', 820), 1000), false);
  assert.equal(isFreshVessel(vessel('123456789', 1005), 1000), true);
  assert.equal(isFreshVessel(vessel('123456789', 1005.01), 1000), false);
  assert.equal(isFreshVessel({ ...vessel(), latitude: null }), false);
  assert.equal(isFreshVessel({ ...vessel(), longitude: 181 }), false);
  assert.equal(isFreshVessel(vessel('1234')), false);
});

test('AIS ETA is partial UTC information, never an invented year or schedule', () => {
  assert.equal(
    formatEta({
      month: 2,
      day: 29,
      hour: 9,
      minute: 5,
    }),
    '02/29 09:05 UTC (year not supplied)',
  );
  [
    null,
    {},
    {
      month: 0,
      day: 1,
      hour: 1,
      minute: 1,
    },
    {
      month: 4,
      day: 31,
      hour: 12,
      minute: 0,
    },
    {
      month: 1,
      day: 1,
      hour: 24,
      minute: 0,
    },
  ].forEach((iterationValue) => {
    const eta = iterationValue;

    assert.equal(formatEta(eta), 'Not reported');
  });
});

test('historical segments preserve explicit breaks, time gaps, invalid points and dateline gaps', () => {
  const point = (longitude, time, extra = {}) => ({
    latitude: 50,
    longitude,
    time,
    ...extra,
  });
  assert.deepEqual(
    trailSegments([
      point(1, 0),
      point(2, 10),
      point(3, 20, { breakBefore: true }),
      point(4, 30),
      point(5, 210),
      point(6, 220),
      null,
      point(179, 230),
      point(-179, 240),
      point(-178, 250),
    ]),
    [
      [
        [50, 1],
        [50, 2],
      ],
      [
        [50, 3],
        [50, 4],
      ],
      [
        [50, 5],
        [50, 6],
      ],
      [
        [50, -179],
        [50, -178],
      ],
    ],
  );
  assert.deepEqual(trailSegments([point(1, 10), point(2, 9)]), []);
});

test('local search and AIS labels do not imply an arrival or verified route', () => {
  const data = { ...vessel(), callsign: 'ABC1', destination: 'ROTTERDAM' };
  ['test', '123456789', 'abc1', ' rotterdam '].forEach((iterationValue) => {
    const query = iterationValue;
    assert.equal(matchesVessel(data, query), true);
  });
  assert.equal(matchesVessel(data, 'missing'), false);
  assert.equal(navigationLabel(5), 'Moored');
  assert.equal(shipTypeLabel(70), 'Cargo (AIS 70)');
  assert.equal(escapeHtml('<img onerror="x">'), '&lt;img onerror=&quot;x&quot;&gt;');
});

// Small DOM/Leaflet doubles exercise lifecycle and races without a browser or network.
function harness(t, handler) {
  const descriptors = Object.fromEntries(
    ['document', 'window', 'navigator', 'fetch', 'getComputedStyle', 'crypto'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
    ),
  );
  class Element {
    constructor() {
      this.hidden = false;
      this.value = '';
      this.innerHTML = '';
      this.textContent = '';
      this.handlers = {};
      this.attributes = {};
      this.firstChild = { nodeType: 3, textContent: '' };
      this.classList = { remove() {} };
    }

    addEventListener(name, callback) {
      (this.handlers[name] ||= []).push(callback);
    }

    setAttribute(name, value) {
      this.attributes[name] = value;
    }

    insertAdjacentHTML(where, html) {
      this.innerHTML = html + this.innerHTML;
    }

    emit(name, target = { closest: () => null }) {
      (this.handlers[name] || []).forEach((iterationValue) => {
        const callback = iterationValue;
        callback({ target, preventDefault() {} });
      });
    }
  }
  const elements = new Map();
  const document = new Element();
  document.documentElement = new Element();
  const colors = {
    '--airport': '#476f9b',
    '--green': '#28796b',
    '--ink': '#243c3b',
  };
  const getComputedStyle = () => ({
    getPropertyValue: (name) => colors[name] || '',
  });
  document.hidden = false;
  document.querySelector = (selector) => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  document.createElement = () => new Element();
  const groups = [];
  function createGroup() {
    const group = {
      items: [],
      addTo(parent) {
        parent.addLayer?.(this);
        return this;
      },
      clearLayers() {
        this.items = [];
      },
      addLayer(layer) {
        this.items.push(layer);
      },
      remove() {
        this.clearLayers();
      },
    };
    groups.push(group);
    return group;
  }
  const L = {
    layerGroup: () => createGroup(),
    canvas: () => ({ remove() {} }),
    circleMarker: (position, options) => ({
      position,
      options,
      bindTooltip() {},
      on() {},
      addTo(group) {
        group.items.push(this);
      },
    }),
    polyline: (points, options) => ({
      points,
      options,
      addTo(group) {
        group.items.push(this);
      },
    }),
  };
  const window = new Element();
  window.L = L;
  const map = {
    options: { scrollWheelZoom: true, doubleClickZoom: true, touchZoom: true },
    handlers: {},
    center: { lat: 50, lng: 2 },
    on(name, callback) {
      (this.handlers[name] ||= []).push(callback);
    },
    emit(name) {
      (this.handlers[name] || []).forEach((iterationValue) => {
        const callback = iterationValue;
        callback();
      });
    },
    getCenter() {
      return this.center;
    },
    panTo([lat, lng]) {
      this.center = { lat, lng };
      this.emit('moveend');
    },
    getBounds: () => ({
      getSouth: () => 49,
      getNorth: () => 51,
      getWest: () => 1,
      getEast: () => 3,
    }),
    addLayer() {},
  };
  const calls = [];
  const notices = [];
  const statuses = [];
  const response = (body, status = 200) => ({
    ok: status < 400,
    status,
    headers: { get: () => null },
    json: async () => body,
  });
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return handler(url, options, response);
  };
  Object.entries({
    document,
    window,
    navigator: { onLine: true },
    fetch,
    getComputedStyle,
  }).forEach((iterationValue) => {
    const [key, value] = iterationValue;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  });
  const mode = createBoatMode({
    map,
    notice: (text) => notices.push(text),
    setStatus: (text) => statuses.push(text),
  });
  t.after(() => {
    mode.setActive(false);
    Object.entries(descriptors).forEach((iterationValue) => {
      const [key, descriptor] = iterationValue;

      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    });
  });
  const $ = (selector) => document.querySelector(selector);
  const click = (container, selector, dataset = {}) => $(container === '#boat-results' ? '#boat-panel' : container).emit('click', {
    closest: (value) => (value === selector ? { dataset } : null),
  });
  return {
    mode,
    $,
    click,
    calls,
    groups,
    notices,
    statuses,
    map,
    document,
    window,
    response,
    colors,
  };
}
const flush = async () => {
  await Array.from(
    { length: Math.max(0, Math.ceil((6 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration) => {
    await previousIteration;
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }, Promise.resolve());
};

test('inactive does no reads; saved tab drops lease and never browses live; hiding clears live without autoplay', async (t) => {
  const h = harness(t, (url, options, response) => response(
    (() => {
      if (options.method === 'DELETE') return {};
      return url === '/api/boat-follows'
        ? { watches: [] }
        : { vessels: [vessel()], status: { configured: true } };
    })(),
  ));
  await h.mode.refresh();
  assert.equal(h.calls.length, 0);
  h.mode.setActive(true);
  await flush();
  assert.equal(h.groups[1].items.length, 1);
  h.$('#boat-saved').emit('click');
  await flush();
  assert.ok(h.calls.some((call) => call.options.method === 'DELETE'));
  assert.equal(
    h.calls.filter((call) => call.url.startsWith('/api/boats?')).length,
    1,
  );
  assert.equal(h.groups[1].items.length, 0);
  h.$('#boat-nearby').emit('click');
  await flush();
  h.click('#boat-results', '[data-mmsi]', { mmsi: '123456789' });
  h.click('#boat-card', '#boat-follow');
  await flush();
  assert.equal(h.map.options.touchZoom, 'center');
  assert.ok(h.calls.some((call) => call.url.includes('mmsi=123456789')));
  const callbacks = h.notices.length + h.statuses.length;
  h.document.hidden = true;
  h.document.emit('visibilitychange');
  assert.equal(h.groups[1].items.length, 0);
  assert.equal(h.map.options.touchZoom, true);
  assert.equal(h.notices.length + h.statuses.length, callbacks);
  const reads = h.calls.filter((call) => call.options.method !== 'DELETE').length;
  await h.mode.refresh();
  assert.equal(
    h.calls.filter((call) => call.options.method !== 'DELETE').length,
    reads,
  );
  h.document.hidden = false;
  h.document.emit('visibilitychange');
  await flush();
  assert.equal(h.map.options.touchZoom, true);
  assert.equal(h.groups[1].items.length, 1);
});

test('new saved selection clears previous path; errors remove live markers but preserve historical segments after close', async (t) => {
  let fail = false;
  let resolveSecond;
  const watch = (id) => ({
    id,
    mmsi: id,
    label: id,
    status: 'tracking',
    vessel: vessel(id),
    pointCount: 2,
  });
  const h = harness(t, (url, options, response) => {
    if (options.method === 'DELETE') return response({});
    if (fail) return response({ message: 'AIS unavailable' }, 503);
    if (url === '/api/boat-follows') return response({ watches: [watch('123456789'), watch('987654321')] });
    if (url.endsWith('/987654321')) {
      return new Promise((resolve) => {
        resolveSecond = () => resolve(response({ ...watch('987654321'), trail: [] }));
      });
    }
    if (url.endsWith('/123456789')) {
      return response({
        ...watch('123456789'),
        trail: [
          { latitude: 50, longitude: 2, time: 1 },
          { latitude: 50, longitude: 3, time: 2 },
        ],
      });
    }
    return response({ vessels: [] });
  });
  h.mode.setActive(true);
  await flush();
  h.$('#boat-saved').emit('click');
  await flush();
  h.click('#boat-results', '[data-boat-watch]', { boatWatch: '123456789' });
  await flush();
  assert.equal(h.groups[2].items.length, 1);
  h.click('#boat-card', '#boat-close');
  assert.equal(h.groups[2].items.length, 1);
  fail = true;
  await h.mode.refresh();
  assert.equal(h.groups[1].items.length, 0);
  assert.equal(h.groups[2].items.length, 1);
  fail = false;
  // Tab change resets retry delay and selection before another saved selection.
  h.$('#boat-nearby').emit('click');
  await flush();
  h.$('#boat-saved').emit('click');
  await flush();
  h.click('#boat-results', '[data-boat-watch]', { boatWatch: '123456789' });
  await flush();
  h.click('#boat-results', '[data-boat-watch]', { boatWatch: '987654321' });
  assert.equal(h.groups[2].items.length, 0);
  assert.equal(h.groups[1].items.length, 0);
  await flush();
  resolveSecond();
  await flush();
  assert.match(h.$('#boat-card').innerHTML, /987654321/);
  assert.equal(h.groups[2].items.length, 0);
});

test('a delayed save cannot steal a newer selection and a delayed live read cannot repopulate inactive mode', async (t) => {
  let finishSave;
  let finishLive;
  let delayed = false;
  const h = harness(t, (url, options, response) => {
    if (options.method === 'DELETE') return response({});
    if (options.method === 'POST') {
      return new Promise((resolve) => {
        finishSave = () => resolve(
          response({ id: '123456789', mmsi: '123456789', status: 'waiting' }),
        );
      });
    }
    if (delayed) {
      return new Promise((resolve) => {
        finishLive = () => resolve(response({ vessels: [vessel()] }));
      });
    }
    return response({ vessels: [vessel(), vessel('987654321')] });
  });
  h.mode.setActive(true);
  await flush();
  h.click('#boat-results', '[data-mmsi]', { mmsi: '123456789' });
  h.click('#boat-card', '#boat-save');
  h.click('#boat-results', '[data-mmsi]', { mmsi: '987654321' });
  finishSave();
  await flush();
  assert.match(h.$('#boat-card').innerHTML, /MMSI 987654321/);
  assert.equal(h.notices.length, 0);
  delayed = true;
  const pending = h.mode.refresh();
  await flush();
  h.mode.setActive(false);
  finishLive();
  await pending;
  assert.equal(h.groups[1].items.length, 0);
  assert.equal(h.$('#boat-card').hidden, true);
  assert.equal(h.map.options.scrollWheelZoom, true);
});

test('search is local, input-only MMSI saves are explicit, and the watchdog expires markers without another fetch', async (t) => {
  const { now } = Date;
  let seconds = now() / 1000;
  const observed = seconds;
  Date.now = () => seconds * 1000;
  t.after(() => {
    Date.now = now;
  });
  const h = harness(t, (url, options, response) => (options.method === 'POST'
    ? response({ id: '111222333', mmsi: '111222333', status: 'waiting' })
    : response({ vessels: [vessel('123456789', observed)] })));
  h.mode.setActive(true);
  await flush();
  const count = h.calls.length;
  h.$('#boat-search').value = 'missing';
  h.$('#boat-search').emit('input');
  assert.equal(h.calls.length, count);
  assert.doesNotMatch(h.$('#boat-results').innerHTML, /data-mmsi=/);
  h.$('#boat-mmsi').value = '111222333';
  h.$('#boat-save-mmsi').emit('click');
  await flush();
  assert.deepEqual(
    JSON.parse(h.calls.find((call) => call.options.method === 'POST').options.body),
    { mmsi: '111222333' },
  );
  assert.equal(h.groups[1].items.length, 1);
  const beforeExpiry = h.calls.length;
  seconds += 180;
  await new Promise((resolve) => {
    setTimeout(resolve, 1100);
  });
  assert.equal(h.groups[1].items.length, 0);
  assert.equal(h.$('#mobile-count').textContent, '0');
  assert.equal(h.calls.length, beforeExpiry);
});

test('removal clears selected path immediately and invalidates a pending detail response', async (t) => {
  let removed = false;
  let lateDetail;
  let delayDetail = false;
  const watch = {
    id: '123456789',
    mmsi: '123456789',
    status: 'tracking',
    vessel: vessel(),
    pointCount: 2,
  };
  const detail = {
    ...watch,
    trail: [
      { latitude: 50, longitude: 2, time: 1 },
      { latitude: 50, longitude: 3, time: 2 },
    ],
  };
  const h = harness(t, (url, options, response) => {
    if (url === '/api/boat-follows') return response({ watches: removed ? [] : [watch] });
    if (url === '/api/boat-follows/123456789') {
      if (options.method === 'DELETE') {
        removed = true;
        return response({});
      }
      if (delayDetail) {
        return new Promise((resolve) => {
          lateDetail = () => resolve(response(detail));
        });
      }
      return response(detail);
    }
    return response({ vessels: [] });
  });
  h.mode.setActive(true);
  await flush();
  h.$('#boat-saved').emit('click');
  await flush();
  h.click('#boat-results', '[data-boat-watch]', { boatWatch: '123456789' });
  await flush();
  assert.equal(h.groups[2].items.length, 1);
  delayDetail = true;
  const read = h.mode.refresh();
  await flush();
  h.click('#boat-results', '[data-remove-boat]', { removeBoat: '123456789' });
  assert.equal(h.groups[2].items.length, 0);
  assert.equal(h.$('#boat-card').hidden, true);
  await flush();
  lateDetail();
  await read;
  await flush();
  assert.doesNotMatch(h.$('#boat-results').innerHTML, /data-boat-watch=/);
  assert.equal(h.groups[2].items.length, 0);
});

[undefined, {}].forEach((iterationValue) => {
  const crypto = iterationValue;

  test(`HTTP viewer ID fallback works with ${crypto ? 'no randomUUID method' : 'no crypto object'}`, async (t) => {
    const h = harness(t, (url, options, response) => response({ vessels: [] }));
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: crypto,
    });
    h.mode.setActive(true);
    await flush();
    const first = new URL(h.calls[0].url, 'http://lan.test').searchParams.get(
      'viewer',
    );
    assert.match(first, /^boat_[A-Za-z0-9_-]+$/);
    assert.ok(first.length >= 8 && first.length <= 80);
    await h.mode.refresh();
    assert.equal(
      new URL(h.calls[1].url, 'http://lan.test').searchParams.get('viewer'),
      first,
    );
    h.mode.setActive(false);
    assert.ok(
      h.calls.some(
        (call) => call.options.method === 'DELETE' && call.url.endsWith(first),
      ),
    );
  });
});

test('theme changes repaint current markers and saved paths from CSS variables without API calls', async (t) => {
  const watch = {
    id: '123456789',
    mmsi: '123456789',
    status: 'tracking',
    vessel: vessel(),
    pointCount: 2,
  };
  const h = harness(t, (url, options, response) => response(
    (() => {
      if (url === '/api/boat-follows') return { watches: [watch] };
      return url.endsWith('/123456789')
        ? {
          ...watch,
          trail: [
            { latitude: 50, longitude: 2, time: 1 },
            { latitude: 50, longitude: 3, time: 2 },
          ],
        }
        : { vessels: [vessel()] };
    })(),
  ));
  h.mode.setActive(true);
  await flush();
  assert.equal(h.groups[1].items[0].options.color, h.colors['--airport']);
  assert.equal(h.groups[1].items[0].options.fillColor, h.colors['--green']);
  h.$('#boat-saved').emit('click');
  await flush();
  h.click('#boat-results', '[data-boat-watch]', { boatWatch: '123456789' });
  await flush();
  const calls = h.calls.length;
  Object.assign(h.colors, {
    '--airport': '#a3c5e9',
    '--green': '#79cbb4',
    '--ink': '#e1ebe8',
  });
  h.window.emit('themechange');
  assert.equal(h.groups[1].items[0].options.color, '#e1ebe8');
  assert.equal(h.groups[1].items[0].options.fillColor, '#79cbb4');
  assert.equal(h.groups[2].items[0].options.color, '#a3c5e9');
  Object.assign(h.colors, { '--boat': '#abcdef', '--boat-path': '#fedcba' });
  h.window.emit('themechange');
  assert.equal(h.groups[1].items[0].options.fillColor, '#abcdef');
  assert.equal(h.groups[2].items[0].options.color, '#fedcba');
  assert.equal(h.calls.length, calls);
  h.mode.setActive(false);
  const inactiveCalls = h.calls.length;
  h.window.emit('themechange');
  assert.equal(h.calls.length, inactiveCalls);
  assert.equal(h.groups[1].items.length, 0);
});
