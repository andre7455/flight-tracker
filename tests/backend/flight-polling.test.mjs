import test from 'node:test';
import assert from 'node:assert/strict';
import airbornePollSeconds from '../../backend/lib/flight-polling.mjs';
import { createAirportCatalog } from '../../backend/providers/airports.mjs';

const flight = {
  latitude: 51, longitude: -1, altitude: 50, onGround: false,
};

[
  [99, 1], [100, 5], [499, 5], [500, 10], [999, 10], [1000, 15], [null, 15],
].forEach(([altitude, expected]) => {
  test(`altitude ${altitude}m only accelerates with confirmed airport proximity`, async () => {
    const target = { ...flight, altitude };
    assert.equal(await airbornePollSeconds(target, { isNearby: async () => true }), expected);
    assert.equal(await airbornePollSeconds(target, { isNearby: async () => false }), 15);
  });
});

test('missing, ground, unknown and high-altitude data need no airport lookup', async () => {
  const catalog = { isNearby: async () => { assert.fail('Unexpected airport lookup'); } };
  await [null, { ...flight, onGround: true }, { ...flight, altitude: undefined },
    { ...flight, altitude: NaN }, { ...flight, altitude: Infinity },
    { ...flight, altitude: 1000 }].reduce(async (previous, target) => {
    await previous;
    assert.equal(await airbornePollSeconds(target, catalog), 15);
  }, Promise.resolve());
});

test('polling policy uses bundled airport coordinates and fails closed for invalid positions', async () => {
  const airport = await createAirportCatalog().get('EGLL');
  assert.ok(airport);
  assert.equal(await airbornePollSeconds({ ...flight, ...airport }), 1);
  assert.equal(await airbornePollSeconds({ ...flight, latitude: 0, longitude: 0 }), 15);
  assert.equal(await airbornePollSeconds({ ...flight, latitude: undefined }), 15);
  assert.equal(await airbornePollSeconds({ ...flight, longitude: 181 }), 15);
});

test('airport lookup failures never turn valid low-altitude data into a provider error', async () => {
  const catalog = { isNearby: async () => { throw new Error('Unavailable'); } };
  assert.equal(await airbornePollSeconds(flight, catalog), 15);
});
