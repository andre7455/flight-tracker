import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, writeFile, rm, readFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAirportCatalog } from '../../backend/providers/airports.mjs';
import {
  parseCsv,
  normalizeAirports,
  updateAirports,
  SOURCE_URL,
} from '../../scripts/update-airports.mjs';

const world = {
  lamin: -90,
  lamax: 90,
  lomin: -180,
  lomax: 180,
};
const updatedAt = '2026-10-30T00:00:00Z';
const airport = (icao, overrides = {}) => ({
  icao,
  iata: null,
  name: icao,
  latitude: 10,
  longitude: 20,
  country: 'GB',
  municipality: 'Example City',
  type: 'large_airport',
  scheduledService: true,
  ...overrides,
});
const envelope = (airports) => ({ source: 'OurAirports', updatedAt, airports });
async function fixture(t, body) {
  const directory = await mkdtemp(join(tmpdir(), 'airports-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataPath = join(directory, 'airports.json');
  if (body !== undefined) await writeFile(dataPath, JSON.stringify(body));
  return { dataPath, catalog: createAirportCatalog({ dataPath }) };
}

test('CSV parser handles RFC 4180 quoting, empty fields, BOM, and line endings', () => {
  assert.deepEqual(
    parseCsv(
      '\ufeffa,b,c\r\n"comma, here","escaped ""quote""","two\r\nlines"\r\n,,\r\n',
    ),
    [
      ['a', 'b', 'c'],
      ['comma, here', 'escaped "quote"', 'two\r\nlines'],
      ['', '', ''],
    ],
  );
  assert.deepEqual(parseCsv('"line\nline",last,'), [['line\nline', 'last', '']]);
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv('""'), [['']]);
  ['"unfinished', 'plain"quote', '"done"junk'].forEach((iterationValue) => {
    const bad = iterationValue;
    assert.throws(() => parseCsv(bad));
  });
});

const headers = 'ident,type,name,latitude_deg,longitude_deg,iso_country,municipality,iata_code,scheduled_service,gps_code,icao_code';
const csvRow = (overrides = {}) => {
  const row = {
    ident: 'FAKE',
    type: 'large_airport',
    name: 'Example',
    latitude_deg: '10',
    longitude_deg: '20',
    iso_country: 'GB',
    municipality: 'Town',
    iata_code: 'ABC',
    scheduled_service: 'yes',
    gps_code: 'EGLL',
    icao_code: '',
    ...overrides,
  };
  return headers
    .split(',')
    .map((key) => `"${row[key].replaceAll('"', '""')}"`)
    .join(',');
};

test('normalization selects verified codes, valid coordinates, types and deterministic unique rows', () => {
  const rows = [
    csvRow({ icao_code: 'KJFK', name: 'Zulu, "International"\nAirport' }),
    csvRow({ gps_code: 'egll', type: 'medium_airport', scheduled_service: 'no' }),
    csvRow({ gps_code: 'EGLL', name: 'Alpha' }),
    csvRow({ gps_code: '', ident: 'FAKE' }),
    csvRow({ gps_code: 'AB12' }),
    csvRow({ gps_code: 'AAAA', latitude_deg: '' }),
    csvRow({ gps_code: 'BBBB', latitude_deg: '91' }),
    csvRow({ gps_code: 'CCCC', longitude_deg: '181' }),
    csvRow({ gps_code: 'DDDD', longitude_deg: 'Infinity' }),
    csvRow({ gps_code: 'EEEE', type: 'small_airport' }),
    csvRow({
      gps_code: 'LFPG',
      type: 'medium_airport',
      iata_code: '',
      scheduled_service: 'no',
    }),
    csvRow({ icao_code: 'invalid', gps_code: 'YSSY', name: 'Beta' }),
  ];
  const result = normalizeAirports(`${headers}\r\n${rows.join('\r\n')}\r\n`);
  assert.deepEqual(
    result.map((a) => a.icao),
    ['EGLL', 'YSSY', 'KJFK', 'LFPG'],
  );
  assert.equal(result[2].name, 'Zulu, "International"\nAirport');
  assert.equal(result[3].iata, null);
  assert.equal(result[3].scheduledService, false);
  assert.equal(result[0].scheduledService, true);
  assert.throws(() => normalizeAirports('unexpected,headers\n1,2'));
  assert.throws(() => normalizeAirports(`${headers}\na,b`));
});

test('catalog applies zoom, bbox, query, stable order and response metadata', async (t) => {
  const { catalog } = await fixture(
    t,
    envelope([
      airport('ZZZZ', { name: 'Zulu' }),
      airport('MMMM', {
        name: 'Medium',
        type: 'medium_airport',
        iata: 'MED',
        municipality: 'Hidden Town',
        country: 'NZ',
      }),
      airport('AAAA', { name: 'Alpha' }),
      airport('OOOO', { latitude: -50, longitude: -100 }),
    ]),
  );
  const bbox = {
    lamin: 0,
    lamax: 10,
    lomin: 0,
    lomax: 20,
  };
  const result = await catalog.list(bbox);
  assert.deepEqual(
    result.airports.map((a) => a.icao),
    ['AAAA', 'ZZZZ'],
  );
  assert.equal(result.source, 'OurAirports');
  assert.equal(result.updatedAt, updatedAt);
  assert.equal(result.total, 2);
  assert.equal(result.truncated, false);
  assert.equal((await catalog.list(bbox, { zoom: 6 })).total, 3);
  await ['mmmm', 'med', 'Medium', 'hidden town', 'nz'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const query = iterationValue;

      assert.deepEqual(
        (await catalog.list(bbox, { query: ` ${query} `, zoom: 2 })).airports.map(
          (a) => a.icao,
        ),
        ['MMMM'],
      );
    },
    Promise.resolve(),
  );
  assert.equal((await catalog.list(bbox, { query: 'OOOO' })).total, 0);
  assert.equal((await catalog.list(bbox, { query: '   ' })).total, 2);
  assert.deepEqual(
    await catalog.get('mmmm'),
    airport('MMMM', {
      name: 'Medium',
      type: 'medium_airport',
      iata: 'MED',
      municipality: 'Hidden Town',
      country: 'NZ',
    }),
  );
  assert.equal(await catalog.get('NOPE'), null);
});

test('limits default to 250, cap at 500, and preserve total', async (t) => {
  const airports = Array.from({ length: 520 }, (_, i) => airport(
    `A${String.fromCharCode(65 + Math.floor(i / 676))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(65 + (i % 26))}`,
  ));
  const { catalog } = await fixture(t, envelope(airports));
  await [
    [undefined, 250],
    [900, 500],
    [2, 2],
    [0, 0],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [limit, count] = iterationValue;

    const result = await catalog.list(world, { limit });
    assert.equal(result.airports.length, count);
    assert.equal(result.total, 520);
    assert.equal(result.truncated, true);
  }, Promise.resolve());
});

test('nearby uses an inclusive 5,000 metre great-circle radius', async (t) => {
  const { catalog } = await fixture(t, envelope([
    airport('AAAA', { latitude: 0, longitude: 0 }),
  ]));
  const longitudeAtMetres = (metres) => (metres / 6371000) * (180 / Math.PI);
  assert.equal(await catalog.isNearby(0, 0), true);
  assert.equal(await catalog.isNearby(0, longitudeAtMetres(4999.99)), true);
  assert.equal(await catalog.isNearby(0, longitudeAtMetres(5000)), true);
  assert.equal(await catalog.isNearby(0, longitudeAtMetres(5000.01)), false);
  assert.equal(await catalog.isNearby(longitudeAtMetres(4999.99), 0), true);
  assert.equal(await catalog.isNearby(longitudeAtMetres(5000.01), 0), false);
  assert.equal(await catalog.isNearby(0.035, 0.035), false);
  assert.equal(await catalog.isNearby(0, 180), false);
});

test('nearby rejects invalid or missing coordinates without coercion or loading', async (t) => {
  const { catalog, dataPath } = await fixture(t);
  const invalid = [
    undefined, null, NaN, Infinity, -Infinity, '10', '', true, {}, [],
  ];
  await Promise.all(invalid.map(async (value) => {
    assert.equal(await catalog.isNearby(value, 20), false);
    assert.equal(await catalog.isNearby(10, value), false);
  }));
  assert.equal(await catalog.isNearby(), false);
  assert.equal(await catalog.isNearby(10), false);
  await Promise.all([
    [90.001, 20], [-90.001, 20], [10, 180.001], [10, -180.001],
  ].map(async ([latitude, longitude]) => {
    assert.equal(await catalog.isNearby(latitude, longitude), false);
  }));
  await writeFile(dataPath, JSON.stringify(envelope([airport('AAAA')])));
  assert.equal(await catalog.isNearby(10, 20), true);
  assert.equal(await catalog.isNearby(20, 10), false);
});

test('nearby handles the dateline, high latitudes and both poles', async (t) => {
  const { catalog } = await fixture(t, envelope([
    airport('DATE', { latitude: 0, longitude: 179.98 }),
    airport('NORT', { latitude: 89.98, longitude: 0 }),
    airport('SOUT', { latitude: -90, longitude: 120 }),
  ]));
  assert.equal(await catalog.isNearby(0, -179.98), true);
  assert.equal(await catalog.isNearby(0, -179.97), false);
  assert.equal(await catalog.isNearby(0, -180), true);
  assert.equal(await catalog.isNearby(0, 180), true);
  assert.equal(await catalog.isNearby(89.98, 180), true);
  assert.equal(await catalog.isNearby(89.9, 180), false);
  assert.equal(await catalog.isNearby(90, -120), true);
  assert.equal(await catalog.isNearby(-90, -60), true);
  assert.equal(await catalog.isNearby(-89.96, -60), true);
  assert.equal(await catalog.isNearby(-89.95, -60), false);
});

test('nearby includes medium airports beyond list zoom, filters and the 500 cap', async (t) => {
  const airports = Array.from({ length: 501 }, (_, i) => airport(
    `A${String.fromCharCode(65 + Math.floor(i / 676))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(65 + (i % 26))}`,
  ));
  airports.push(airport('ZZZZ', {
    type: 'medium_airport', latitude: -30, longitude: -40, scheduledService: false,
  }));
  const { catalog } = await fixture(t, envelope(airports));
  const result = await catalog.list(world, { zoom: 6, limit: 900 });
  assert.equal(result.airports.length, 500);
  assert.equal(result.total, 502);
  assert.equal(result.airports.some((item) => item.icao === 'ZZZZ'), false);
  assert.equal((await catalog.list(world)).total, 501);
  assert.equal((await catalog.list(world, { query: 'missing' })).total, 0);
  assert.equal(await catalog.isNearby(-30, -40), true);
  assert.equal(await catalog.isNearby(-31, -40), false);
  const { catalog: empty } = await fixture(t, envelope([]));
  assert.equal(await empty.isNearby(10, 20), false);
});

test('catalog loads lazily once, shares concurrent reads and protects cached records', async (t) => {
  const { catalog, dataPath } = await fixture(t);
  await writeFile(dataPath, JSON.stringify(envelope([airport('EGLL')])));
  const [nearby, item, result] = await Promise.all([
    catalog.isNearby(10, 20),
    catalog.get('egll'),
    catalog.list(world),
  ]);
  assert.equal(nearby, true);
  item.name = 'Changed';
  item.latitude = -50;
  result.airports[0].name = 'Also changed';
  result.airports[0].longitude = -100;
  await rm(dataPath);
  assert.equal((await catalog.get('EGLL')).name, 'EGLL');
  assert.equal((await catalog.list(world)).total, 1);
  assert.equal(await catalog.isNearby(10, 20), true);
  assert.equal(await catalog.isNearby(-50, -100), false);
});

test('missing, malformed, duplicate and invalid catalogs fail safely without fallback', async (t) => {
  const bodies = [
    undefined,
    {},
    { ...envelope([]), source: 'Other' },
    { ...envelope([]), updatedAt: null },
    { ...envelope([]), airports: {} },
    envelope([airport('EGLL'), airport('EGLL')]),
    envelope([airport('EGLL', { latitude: 100 })]),
    envelope([airport('EGLL', { longitude: null })]),
    envelope([airport('AB12')]),
    envelope([airport('EGLL', { type: 'small_airport' })]),
    envelope([airport('EGLL', { scheduledService: 'yes' })]),
  ];
  const safeError = (error) => error.status === 503
    && error.code === 'AIRPORTS_UNAVAILABLE'
    && !error.message.includes('airports.json');
  await bodies.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const { catalog, dataPath } = await fixture(t, body);
    await assert.rejects(catalog.isNearby(10, 20), safeError);
    await writeFile(dataPath, JSON.stringify(envelope([airport('EGLL')])));
    await assert.rejects(catalog.isNearby(10, 20), safeError);
    await assert.rejects(catalog.list(world), safeError);
    await assert.rejects(catalog.get('EGLL'), safeError);
  }, Promise.resolve());
  const { catalog, dataPath } = await fixture(t);
  await writeFile(dataPath, '{broken');
  await assert.rejects(catalog.isNearby(10, 20), safeError);
  await assert.rejects(catalog.get('EGLL'), safeError);
});

test('updater refuses HTTP errors and incomplete downloads without overwriting a snapshot', async (t) => {
  const { dataPath } = await fixture(t, envelope([]));
  const original = await readFile(dataPath, 'utf8');
  await assert.rejects(
    updateAirports({
      outputPath: dataPath,
      fetchImpl: async () => ({ ok: false, status: 503 }),
    }),
    /HTTP 503/,
  );
  await assert.rejects(
    updateAirports({
      outputPath: dataPath,
      fetchImpl: async () => ({
        ok: true,
        text: async () => `${headers}\n${csvRow()}`,
      }),
    }),
    /worldwide/,
  );
  assert.equal(await readFile(dataPath, 'utf8'), original);
});

test('bundled snapshot is genuine worldwide normalized data with known major airports', async () => {
  const snapshot = JSON.parse(
    await readFile(new URL('../../data/airports.json', import.meta.url), 'utf8'),
  );
  assert.equal(snapshot.source, 'OurAirports');
  assert.equal(snapshot.sourceUrl, SOURCE_URL);
  assert.ok(Number.isFinite(Date.parse(snapshot.updatedAt)));
  assert.ok(snapshot.airports.length > 1000);
  assert.ok(new Set(snapshot.airports.map((a) => a.country)).size > 100);
  assert.equal(
    new Set(snapshot.airports.map((a) => a.icao)).size,
    snapshot.airports.length,
  );
  const catalog = createAirportCatalog();
  await ['KJFK', 'EGLL', 'FAOR', 'YSSY', 'RJTT', 'SBGR'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const code = iterationValue;
      const item = await catalog.get(code);
      assert.equal(item.icao, code);
      assert.equal(await catalog.isNearby(item.latitude, item.longitude), true);
    },
    Promise.resolve(),
  );
  assert.equal(
    (await catalog.list(world, { zoom: 6 })).total,
    snapshot.airports.length,
  );
});
