import test from 'node:test';
import assert from 'node:assert/strict';
import { createFlightDetails } from '../../public/js/flight-details.js';

function setup(t, overrides = {}) {
  const flight = {
    icao24: 'abc123',
    callsign: 'BAW12',
    country: 'United Kingdom',
    latitude: 51.5,
    longitude: -0.12,
    altitude: 10000,
    velocity: 200,
    heading: 90,
    verticalRate: 0,
    onGround: false,
    lastContact: 1700000000,
  };
  const state = {
    flights: [flight],
    selected: flight.icao24,
    tab: 'position',
    source: 'Test radar',
    following: false,
    historyEnabled: true,
    ...overrides,
  };
  const card = {
    innerHTML: 'Old details',
    hidden: false,
    replaceChildren: t.mock.fn(function testCallback() {
      this.innerHTML = '';
    }),
  };
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { querySelector() {} },
  });
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
  });
  t.mock.method(globalThis.document, 'querySelector', (selector) => {
    assert.equal(selector, '#detail-card');
    return card;
  });
  t.mock.method(Date, 'now', () => 1700000000000);
  const photos = { clear: t.mock.fn(), mount: t.mock.fn() };
  const hasMap = t.mock.fn(() => true);
  const fetchImpl = t.mock.fn(() => {
    throw new Error('Unexpected request');
  });
  const details = createFlightDetails({
    getState: () => state,
    hasMap,
    photos,
    fetchImpl,
  });
  return {
    state,
    card,
    photos,
    hasMap,
    fetchImpl,
    details,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function metadataResponse(registration = 'G-TEST') {
  return {
    ok: true,
    json: async () => ({
      aircraft: { registration, type: 'Test aircraft' },
      retrievedAt: 1700000000,
    }),
  };
}

test('missing selection clears the card and photos without requests', async (t) => {
  const {
    state, card, photos, fetchImpl, details,
  } = setup(t, { selected: null });
  await [null, 'missing'].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const selected = iterationValue;

    state.selected = selected;
    card.innerHTML = 'Old details';
    card.hidden = false;
    details.render();
    await details.loadMetadata();
    assert.equal(card.innerHTML, '');
    assert.equal(card.hidden, true);
  }, Promise.resolve());
  assert.equal(card.replaceChildren.mock.callCount(), 2);
  assert.equal(photos.clear.mock.callCount(), 2);
  assert.equal(photos.mount.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('position rendering escapes callsigns and shows the source and follow attributes', (t) => {
  const {
    state, card, photos, hasMap, fetchImpl, details,
  } = setup(t);
  state.flights[0].callsign = '<img src="x" onerror=\'x\'>&';
  state.source = 'Radar <primary>';
  details.render();
  assert.equal(card.hidden, false);
  assert.ok(
    card.innerHTML.includes(
      '<h2>&lt;img src=&quot;x&quot; onerror=&#39;x&#39;&gt;&amp;</h2>',
    ),
  );
  assert.ok(!card.innerHTML.includes('<img'));
  assert.match(card.innerHTML, /Radar &lt;primary&gt;/);
  assert.match(card.innerHTML, /51\.5000°, -0\.1200°/);
  assert.match(card.innerHTML, /class="metric-secondary">10 km</);
  assert.match(card.innerHTML, /class="metric-secondary">720 km\/h</);
  assert.match(card.innerHTML, /32,808<small>ft/);
  assert.match(card.innerHTML, /389<small>kts/);
  const followButton = () => card.innerHTML.match(/<button id="follow-button"[^>]*>/)[0];
  assert.match(followButton(), /aria-pressed="false"/);
  assert.doesNotMatch(followButton(), /disabled/);
  state.following = true;
  hasMap.mock.mockImplementation(() => false);
  details.render();
  assert.match(followButton(), /class="follow-button active"/);
  assert.match(followButton(), /aria-pressed="true"/);
  assert.match(followButton(), /disabled/);
  assert.match(card.innerHTML, /Stop following/);
  assert.equal(photos.mount.mock.callCount(), 2);
  assert.equal(photos.mount.mock.calls[0].arguments[0], state.flights[0]);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('last-known followed details label historical observation time and withhold current readings', (t) => {
  const {
    state, card, fetchImpl, details,
  } = setup(t, { savedMode: true });
  Object.assign(state.flights[0], { stale: true, lastPosition: 1699999940 });
  details.render();
  assert.match(card.innerHTML, /LAST KNOWN · NOT LIVE/);
  assert.match(card.innerHTML, /1m ago/);
  assert.match(card.innerHTML, /2023-11-14 22:12:20 UTC/);
  assert.match(card.innerHTML, /Last known position/);
  assert.match(card.innerHTML, /51\.5000°, -0\.1200°/);
  assert.doesNotMatch(
    card.innerHTML,
    /IN THE AIR|ON THE GROUND|class="metric-value"|class="metric-secondary"|Live position/,
  );
  assert.equal(fetchImpl.mock.callCount(), 0);
  state.flights[0].stale = false;
  details.render();
  assert.doesNotMatch(card.innerHTML, /LAST KNOWN/);
  assert.match(card.innerHTML, /IN THE AIR/);
  assert.match(card.innerHTML, /Live position/);
});

test('metric telemetry shows real zero and leaves missing altitude and speed unknown', (t) => {
  const { state, card, details } = setup(t);
  Object.assign(state.flights[0], { altitude: 0, velocity: 0 });
  details.render();
  assert.match(card.innerHTML, /class="metric-secondary">0 km</);
  assert.match(card.innerHTML, /class="metric-secondary">0 km\/h</);
  Object.assign(state.flights[0], { altitude: null, velocity: null });
  details.render();
  assert.match(card.innerHTML, /class="metric-secondary">— km</);
  assert.match(card.innerHTML, /class="metric-secondary">— km\/h</);
  assert.doesNotMatch(card.innerHTML, /class="metric-secondary">0 km/);
});

test('repeated metadata loads share the loading entry and cached result for the same key', async (t) => {
  const {
    state, card, fetchImpl, details,
  } = setup(t, { tab: 'aircraft' });
  const request = deferred();
  fetchImpl.mock.mockImplementation(() => request.promise);
  const first = details.loadMetadata();
  assert.match(card.innerHTML, /Looking up aircraft reference data/);
  await details.loadMetadata();
  assert.equal(fetchImpl.mock.callCount(), 1);
  const [url, options] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url, '/api/aircraft?icao24=abc123&callsign=BAW12');
  assert.ok(options.signal instanceof AbortSignal);
  request.resolve(metadataResponse());
  await first;
  assert.match(card.innerHTML, /G-TEST/);
  assert.doesNotMatch(card.innerHTML, /Looking up aircraft reference data/);
  state.flights = state.flights.map((flight) => ({ ...flight }));
  await details.loadMetadata();
  details.render();
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.match(card.innerHTML, /G-TEST/);
});

test('metadata completion after a selection change does not repaint the wrong aircraft', async (t) => {
  const {
    state, card, photos, fetchImpl, details,
  } = setup(t, { tab: 'aircraft' });
  const request = deferred();
  fetchImpl.mock.mockImplementation(() => request.promise);
  const pending = details.loadMetadata();
  state.flights.push({ ...state.flights[0], icao24: 'def456', callsign: 'OTHER2' });
  state.selected = 'def456';
  details.render();
  const currentMarkup = card.innerHTML;
  const mountCount = photos.mount.mock.callCount();
  assert.match(currentMarkup, /<h2>OTHER2<\/h2>/);
  request.resolve(metadataResponse('OLD-AIRCRAFT'));
  await pending;
  assert.equal(card.innerHTML, currentMarkup);
  assert.equal(photos.mount.mock.callCount(), mountCount);
  assert.doesNotMatch(card.innerHTML, /OLD-AIRCRAFT/);
  assert.equal(fetchImpl.mock.callCount(), 1);
  state.selected = 'abc123';
  await details.loadMetadata();
  details.render();
  assert.match(card.innerHTML, /OLD-AIRCRAFT/);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

test('disabled history makes no requests and explains its unavailability', async (t) => {
  const { card, fetchImpl, details } = setup(t, {
    tab: 'history',
    historyEnabled: false,
  });
  details.render();
  await details.loadHistory();
  await details.loadHistory(true);
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.match(
    card.innerHTML,
    /Recent flight history needs OpenSky API credentials on the server/,
  );
  assert.match(card.innerHTML, /account permissions/);
  assert.doesNotMatch(card.innerHTML, /Looking up recent flights/);
});

test('forced metadata retry replaces a cached failure with successful reference data', async (t) => {
  const { card, fetchImpl, details } = setup(t, { tab: 'aircraft' });
  fetchImpl.mock.mockImplementation(async () => ({
    ok: false,
    json: async () => ({ message: 'Lookup <offline>' }),
  }));
  await details.loadMetadata();
  assert.match(card.innerHTML, /Lookup &lt;offline&gt;/);
  assert.match(card.innerHTML, /id="metadata-retry"/);
  await details.loadMetadata();
  assert.equal(fetchImpl.mock.callCount(), 1);
  const retry = deferred();
  fetchImpl.mock.mockImplementation(() => retry.promise);
  const pending = details.loadMetadata(true);
  assert.equal(fetchImpl.mock.callCount(), 2);
  assert.match(card.innerHTML, /Looking up aircraft reference data/);
  retry.resolve(metadataResponse('G-RETRY'));
  await pending;
  assert.match(card.innerHTML, /G-RETRY/);
  assert.doesNotMatch(card.innerHTML, /id="metadata-retry"|Lookup &lt;offline&gt;/);
  await details.loadMetadata();
  assert.equal(fetchImpl.mock.callCount(), 2);
});
