import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhotoLookup, PhotoError } from '../../backend/providers/photos.mjs';

const photo = {
  image: 'https://airport-data.com/images/aircraft/thumbnails/001/939/001939596.jpg',
  link: 'https://airport-data.com/aircraft/photo/001939596',
  photographer: 'MarkPasqualino',
};
const body = () => ({ status: 200, count: 1, data: [{ ...photo }] });
const response = () => Response.json(body());
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const errorStatus = (status) => (error) => error instanceof PhotoError && error.status === status;

test('official contract, normalized ICAO identity, exact original URLs and no credentials', async () => {
  let calls = 0;
  const lookup = createPhotoLookup({
    now: () => 1700000000000,
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(
        String(url),
        'https://airport-data.com/api/ac_thumb.json?m=3c675a&n=1',
      );
      assert.deepEqual(init.headers, {
        Accept: 'application/json',
        'User-Agent': 'WaypointFlightTracker/1.0 (aircraft reference thumbnails)',
      });
      assert.equal(init.redirect, 'error');
      return response();
    },
  });
  const result = await lookup('3C675A');
  assert.deepEqual(result, {
    icao24: '3c675a',
    source: 'Airport-Data.com',
    retrievedAt: 1700000000,
    referenceData: true,
    available: true,
    photo: {
      imageUrl: photo.image,
      pageUrl: photo.link,
      photographer: photo.photographer,
    },
    message:
      'Reference photograph matched by ICAO address; not a live image or proof of current livery.',
  });
  result.photo.photographer = 'changed';
  assert.equal((await lookup('3c675a')).photo.photographer, photo.photographer);
  assert.equal(calls, 1);
});

test('invalid identities never fetch and unknown valid identities never infer a photo', async () => {
  let calls = 0;
  const lookup = createPhotoLookup({
    fetchImpl: async () => {
      calls += 1;
      return Response.json({ status: 200, count: 0, data: [] });
    },
  });
  await [
    null,
    {},
    'abc12',
    'abcdefg',
    ' abc123',
    'abc123\n',
    'A320',
    'BA123',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const input = iterationValue;
    await assert.rejects(lookup(input), errorStatus(400));
  }, Promise.resolve());
  assert.equal(calls, 0);
  const result = await lookup('ffffff');
  assert.equal(result.available, false);
  assert.equal(result.photo, null);
  assert.equal(result.message, 'Photograph not available.');
});

test('HTTP 404, body 404 and consistent zero count are empty results', async () => {
  await [
    () => new Response(null, { status: 404 }),
    () => Response.json({ status: 404 }),
    () => Response.json({ status: 200, count: 0, data: [] }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const makeResponse = iterationValue;

    const lookup = createPhotoLookup({ fetchImpl: async () => makeResponse() });
    assert.equal((await lookup('abc123')).available, false);
  }, Promise.resolve());
});

test('malformed JSON and inconsistent contracts fail closed', async () => {
  await [
    null,
    [],
    {},
    { ...body(), status: '200' },
    { ...body(), count: '1' },
    { ...body(), count: 0 },
    { ...body(), data: [] },
    { status: 200, count: 11, data: Array(11).fill(photo) },
    { ...body(), data: [null] },
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const value = iterationValue;

    const lookup = createPhotoLookup({
      fetchImpl: async () => Response.json(value),
    });
    await assert.rejects(lookup('abc123'), errorStatus(502));
  }, Promise.resolve());
  await assert.rejects(
    createPhotoLookup({ fetchImpl: async () => new Response('not json') })('abc123'),
    errorStatus(502),
  );
});

test('strict image/page allowlist rejects hostile URLs and malformed attribution without fallback', async () => {
  const invalid = [
    ['image', 'http://airport-data.com/images/aircraft/thumbnails/a.jpg'],
    ['image', 'https://airport-data.com.evil.test/images/aircraft/thumbnails/a.jpg'],
    ['image', 'https://user:pass@airport-data.com/images/aircraft/thumbnails/a.jpg'],
    ['image', 'https://airport-data.com:443/images/aircraft/thumbnails/a.jpg'],
    ['image', 'https://127.0.0.1/images/aircraft/thumbnails/a.jpg'],
    ['image', 'https://airport-data.com/images/aircraft/thumbnails/a.jpg#x'],
    ['image', ' https://airport-data.com/images/aircraft/thumbnails/a.jpg'],
    ['image', `${photo.image}\n`],
    ['image', ['javascript', 'alert(1)'].join(':')],
    ['image', 'https://airport-data.com/images/aircraft/thumbnails/a.svg'],
    ['image', 'https://airport-data.com/images/aircraft/thumbnails/%2e%2e/a.jpg'],
    ['image', 'https://airport-data.com/aircraft/a.jpg'],
    [
      'image',
      `https://airport-data.com/images/aircraft/thumbnails/${'a'.repeat(2048)}.jpg`,
    ],
    ['link', 'https://image.airport-data.com/aircraft/photo/123'],
    ['link', 'https://airport-data.com/other/123'],
    ['photographer', ''],
    ['photographer', 'a'.repeat(201)],
    ['photographer', 'bad\u0000name'],
    ['photographer', 123],
  ];
  await invalid.reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [key, value] = iterationValue;

    const lookup = createPhotoLookup({
      fetchImpl: async () => Response.json({
        status: 200,
        count: 1,
        data: [{ ...photo, [key]: value }],
      }),
    });
    await assert.rejects(lookup('abc123'), errorStatus(502), `${key}: ${value}`);
  }, Promise.resolve());
  await [
    'https://www.airport-data.com/images/aircraft/thumbnails/a.jpg?size=1',
    'https://image.airport-data.com/aircraft/001/a.jpg',
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const image = iterationValue;

    const lookup = createPhotoLookup({
      fetchImpl: async () => Response.json({ status: 200, count: 1, data: [{ ...photo, image }] }),
    });
    assert.equal((await lookup('abc123')).photo.imageUrl, image);
  }, Promise.resolve());
});

test('success and empty cache expire at 15 minutes and 1 minute; errors never serve stale', async () => {
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const empty = iterationValue;

    let clock = 1000;
    let calls = 0;
    const ttl = empty ? 60000 : 900000;
    const lookup = createPhotoLookup({
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        if (calls > 1) throw Error('secret');
        return empty ? Response.json({ status: 404 }) : response();
      },
    });
    const initial = await lookup('abc123');
    clock += ttl - 1;
    assert.deepEqual(await lookup('abc123'), initial);
    clock += 1;
    await assert.rejects(
      lookup('abc123'),
      (error) => error.status === 502 && !error.message.includes('secret'),
    );
    clock += 1000;
    await assert.rejects(lookup('abc123'), errorStatus(502));
    assert.equal(calls, 3);
  }, Promise.resolve());
});

test('coalesces identity, minimum one second interval and at most two concurrent calls', async () => {
  let clock = 1000;
  let calls = 0;
  const gates = [deferred(), deferred()];
  const lookup = createPhotoLookup({
    now: () => clock,
    fetchImpl: () => {
      calls += 1;
      return gates[calls - 1].promise;
    },
  });
  const first = lookup('ABC123');
  const same = lookup('abc123');
  await assert.rejects(lookup('abc124'), errorStatus(429));
  clock += 1000;
  const second = lookup('abc124');
  clock += 1000;
  await assert.rejects(lookup('abc125'), errorStatus(429));
  assert.equal(calls, 2);
  gates[0].resolve(response());
  gates[1].resolve(response());
  assert.deepEqual(await first, await same);
  await second;
});

test('LRU cache is bounded to 200 and reads refresh recency', async () => {
  let clock = 1000;
  let calls = 0;
  const lookup = createPhotoLookup({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return response();
    },
  });
  const key = (n) => n.toString(16).padStart(6, '0');
  await Array.from(
    { length: Math.max(0, Math.ceil((200 - 0) / 1)) },
    (_, iterationIndex) => 0 + iterationIndex * 1,
  ).reduce(async (previousIteration, n) => {
    await previousIteration;

    await lookup(key(n));
    clock += 1000;
  }, Promise.resolve());
  await lookup(key(0));
  await lookup(key(200));
  clock += 1000;
  await lookup(key(0));
  assert.equal(calls, 201);
  await lookup(key(1));
  assert.equal(calls, 202);
});

test('429 cooldown respects safe Retry-After, allows fresh cache, and is instance independent', async () => {
  await [
    ['5', 5],
    ['garbage', 60],
    ['99999999999999999999999999', 60],
    [new Date(11000).toUTCString(), 10],
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const [header, seconds] = iterationValue;

    let clock = 1000;
    let calls = 0;
    const lookup = createPhotoLookup({
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? response()
          : new Response(null, { status: 429, headers: { 'Retry-After': header } });
      },
    });
    await lookup('abc123');
    clock += 1000;
    await assert.rejects(
      lookup('abc124'),
      (error) => error.status === 429
        && error.retryAfter === (header.includes('GMT') ? 9 : seconds),
    );
    assert.equal((await lookup('abc123')).available, true);
    await assert.rejects(lookup('abc125'), errorStatus(429));
    assert.equal(calls, 2);
    assert.equal(
      (await createPhotoLookup({ fetchImpl: async () => response() })('abc125'))
        .available,
      true,
    );
    clock += seconds * 1000;
    await assert.rejects(lookup('abc125'), errorStatus(429));
    assert.equal(calls, 3);
  }, Promise.resolve());
});

test('timeouts cover fetch and JSON parsing, abort, sanitize errors, and release admission', async () => {
  await [false, true].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const parse = iterationValue;

    let signal;
    let clock = 1000;
    const lookup = createPhotoLookup({
      timeoutMs: 10,
      now: () => clock,
      fetchImpl: async (_, init) => {
        signal = init.signal;
        return parse
          ? { ok: true, status: 200, json: () => new Promise(() => {}) }
          : new Promise(() => {});
      },
    });
    await assert.rejects(lookup('abc123'), errorStatus(504));
    assert.equal(signal.aborted, true);
    clock += 1000;
    await assert.rejects(lookup('abc123'), errorStatus(504));
  }, Promise.resolve());
  await [
    () => {
      throw Object.assign(Error('private token'), { status: 418, code: 'secret' });
    },
    () => new Response('private', { status: 500 }),
  ].reduce(async (previousIteration, iterationValue) => {
    await previousIteration;
    const make = iterationValue;

    await assert.rejects(
      createPhotoLookup({ fetchImpl: make })('abc123'),
      (error) => error.status === 502 && !error.message.includes('private'),
    );
  }, Promise.resolve());
});
