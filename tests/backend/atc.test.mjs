import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, writeFile, rm, readFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAtcLookup } from '../../backend/providers/atc.mjs';

const feed = (overrides = {}) => ({
  airport: 'KJFK',
  id: 'tower-1',
  label: 'Tower',
  frequency: '119.1 MHz',
  streamUrl: 'https://audio.station.example/Tower%2FOne?token=A%2Bb&x=2',
  provider: 'Station owner',
  providerUrl: 'https://station.example/Permission?A=B',
  mimeType: 'audio/mpeg',
  permissionConfirmed: true,
  ...overrides,
});
const configError = {
  status: 503,
  code: 'ATC_CONFIG_UNAVAILABLE',
  message: 'The local ATC feed configuration is temporarily unavailable.',
};

async function fixture(t, body = { feeds: [] }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'atc-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataPath = path.join(dir, 'feeds.json');
  await writeFile(dataPath, JSON.stringify(body));
  return { dataPath, lookup: createAtcLookup({ dataPath }) };
}

test('production configuration is genuinely empty and all valid airport letters get an unverified search link', async () => {
  assert.deepEqual(
    JSON.parse(
      await readFile(new URL('../../data/atc-feeds.json', import.meta.url), 'utf8'),
    ),
    { feeds: [] },
  );
  const lookup = createAtcLookup();
  await ['KJFK', 'EGLL', 'ZZZZ', 'AAAA'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const airport = iterationValue;

      assert.deepEqual(await lookup(airport), {
        airport,
        feeds: [],
        directory: {
          name: 'LiveATC',
          url: `https://www.liveatc.net/search/?icao=${airport}`,
          coverageVerified: false,
        },
        source: 'Local permitted-feed configuration',
        message:
          'No in-app ATC feeds are configured for this airport. Check LiveATC for directory listings; coverage and availability are unverified.',
        liveVerified: false,
      });
    },
    Promise.resolve(),
  );
});

test('airport validation is exact and happens before any config read', async () => {
  const lookup = createAtcLookup({
    dataPath: new URL('../../data/nonexistent-atc-test.json', import.meta.url),
  });
  await [
    undefined,
    null,
    1234,
    '',
    'kjfk',
    'KJF1',
    'KJFK\n',
    ' KJFK',
    'KJFKK',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const airport = iterationValue;

    await assert.rejects(lookup(airport), { status: 400, code: 'INVALID_AIRPORT' });
  }, Promise.resolve());
});

test('permitted configuration preserves exact URLs, isolates airports and returns defensive copies', async (t) => {
  const original = feed();
  const { lookup } = await fixture(t, {
    feeds: [original, feed({ airport: 'EGLL' })],
  });
  const result = await lookup('KJFK');
  const { airport, permissionConfirmed, ...expected } = original;
  assert.deepEqual(result.feeds, [expected]);
  assert.equal(result.liveVerified, false);
  assert.equal(result.directory.coverageVerified, false);
  assert.match(result.message, /unverified/);
  result.feeds[0].streamUrl = 'changed';
  assert.deepEqual((await lookup('KJFK')).feeds, [expected]);
  assert.equal((await lookup('EGLL')).feeds.length, 1);
  assert.deepEqual((await lookup('ZZZZ')).feeds, []);
});

test('optional fields and allowed MIME types', async (t) => {
  await [undefined, '', 'audio/mpeg', 'audio/ogg', 'audio/aac', 'audio/mp4'].reduce(
    async (previousIteration, iterationValue) => {
      await previousIteration;
      const mimeType = iterationValue;

      const { lookup } = await fixture(t, {
        feeds: [feed({ frequency: undefined, mimeType })],
      });
      const [result] = (await lookup('KJFK')).feeds;
      assert.equal(result.frequency, null);
      assert.equal(result.mimeType, mimeType || null);
    },
    Promise.resolve(),
  );
});

test('schema rejects missing permission, duplicates, invalid types and length limits', async (t) => {
  const invalid = [
    { permissionConfirmed: undefined },
    { permissionConfirmed: false },
    { permissionConfirmed: 'true' },
    { airport: 'kjfk' },
    { airport: 'KJF1' },
    { airport: 'KJFK\n' },
    { id: '' },
    { id: 'Upper' },
    { id: 'unsafe/id' },
    { id: 'a'.repeat(65) },
    { id: 'a\n' },
    { label: '' },
    { label: ' ' },
    { label: 'a'.repeat(121) },
    { label: 2 },
    { provider: '' },
    { provider: 'a'.repeat(121) },
    { provider: null },
    { frequency: 'a'.repeat(41) },
    { frequency: 119 },
    { frequency: null },
    { mimeType: 'audio/wav' },
    { mimeType: 'text/html' },
    { mimeType: null },
    { streamUrl: `https://station.example/${'a'.repeat(2048)}` },
    { providerUrl: `https://station.example/${'a'.repeat(2048)}` },
  ];
  await invalid.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const overrides = iterationValue;

    const { lookup } = await fixture(t, { feeds: [feed(overrides)] });
    await assert.rejects(lookup('KJFK'), configError);
  }, Promise.resolve());
  await [
    null,
    {},
    [],
    { feeds: null },
    { feeds: [null] },
    { feeds: [feed(), feed()] },
    { feeds: Array.from({ length: 501 }, (_, i) => feed({ id: `f-${i}` })) },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const body = iterationValue;

    const { lookup } = await fixture(t, body);
    await assert.rejects(lookup('KJFK'), configError);
  }, Promise.resolve());
  const { lookup } = await fixture(t, {
    feeds: Array.from({ length: 500 }, (_, i) => feed({ id: `f-${i}` })),
  });
  assert.equal((await lookup('KJFK')).feeds.length, 500);
});

test('URL validation rejects private/literal hosts, unsafe authority, fragments and non-HTTPS for both URL fields', async (t) => {
  const urls = [
    'http://station.example/audio',
    'ftp://station.example/audio',
    '//station.example/audio',
    ['javascript', 'alert(1)'].join(':'),
    'data:audio/mpeg;base64,AA',
    'file:///audio',
    'https://localhost/audio',
    'https://radio.localhost/audio',
    'https://radio.local/audio',
    'https://radio.internal/audio',
    'https://127.0.0.1/audio',
    'https://10.0.0.1/audio',
    'https://172.16.0.1/audio',
    'https://192.168.1.1/audio',
    'https://169.254.169.254/audio',
    'https://8.8.8.8/audio',
    'https://[::1]/audio',
    'https://[2606:4700::1111]/audio',
    'https://2130706433/audio',
    'https://0x7f000001/audio',
    'https://127.1/audio',
    'https://station.example:8443/audio',
    'https://user:pass@station.example/audio',
    'https://@station.example/audio',
    'https://station.example\\@localhost/audio',
    'https://station.example/audio#part',
    'https://station.example/audio#',
    ' https://station.example/audio',
    'https://station.example/au\ndio',
    'https:///station.example/audio',
    'https://singlelabel/audio',
    'https://bad_host.example/audio',
    'https://-bad.example/audio',
    'https://station.example./audio',
    'https://station.%65xample/audio',
  ];
  await urls.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const url = iterationValue;

    await ['streamUrl', 'providerUrl'].reduce(
      async (previousIterationLocal, iterationValueLocal) => {
        await previousIterationLocal;
        const field = iterationValueLocal;

        const { lookup } = await fixture(t, { feeds: [feed({ [field]: url })] });
        await assert.rejects(lookup('KJFK'), configError, `${field}: ${url}`);
      },
      Promise.resolve(),
    );
  }, Promise.resolve());
});

test('configuration is lazy, cached once with concurrent callers, and needs a new lookup after updates', async (t) => {
  const { dataPath, lookup } = await fixture(t);
  await writeFile(dataPath, JSON.stringify({ feeds: [feed()] }));
  const results = await Promise.all([lookup('KJFK'), lookup('KJFK')]);
  assert.equal(results[0].feeds.length, 1);
  assert.deepEqual(results[0], results[1]);
  await rm(dataPath);
  assert.equal((await lookup('KJFK')).feeds.length, 1);
  const missing = createAtcLookup({ dataPath });
  await assert.rejects(missing('KJFK'), configError);
  await writeFile(dataPath, JSON.stringify({ feeds: [] }));
  await assert.rejects(missing('KJFK'), configError);
  assert.deepEqual((await createAtcLookup({ dataPath })('KJFK')).feeds, []);
  await writeFile(dataPath, '{secret invalid JSON');
  await assert.rejects(createAtcLookup({ dataPath })('KJFK'), configError);
});

test('lookup has no network, DNS, scraping or proxy dependencies by design', async () => {
  const source = await readFile(
    new URL('../../backend/providers/atc.mjs', import.meta.url),
    'utf8',
  );
  const imports = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(imports, ['node:fs/promises', 'node:net']);
  assert.doesNotMatch(
    source,
    /\b(fetch|https?\.request|resolve4|resolve6|dns\.lookup)\s*\(/,
  );
});
