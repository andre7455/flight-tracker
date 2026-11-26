import test from 'node:test';
import assert from 'node:assert/strict';
import { createFollowedFlightsView } from '../../public/js/followed-flights.js';

async function waitForMicrotasksUntil(predicate) {
  if (predicate()) return;
  await Promise.resolve();
  await waitForMicrotasksUntil(predicate);
}

const KEY = 'waypoint.followed-flight';
const watch = (id, createdAt = 1, status = 'active', hex = 'abc123') => ({
  id,
  createdAt,
  status,
  trackingTarget: { kind: 'hex', value: hex },
  pointCount: 0,
  trail: [],
});
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function setup(t, preferred = null, blocked = false) {
  const elements = new Map();
  const listeners = new Map();
  const storage = new Map(preferred ? [[KEY, preferred]] : []);
  const timers = new Map();
  let timerId = 0;
  const globals = {
    document: {
      hidden: false,
      querySelector(selector) {
        if (!elements.has(selector)) {
          elements.set(selector, {
            hidden: false,
            innerHTML: '',
            textContent: '',
            contains: () => true,
            addEventListener(type, listener) {
              this[type] = listener;
            },
          });
        }
        return elements.get(selector);
      },
      addEventListener: (type, listener) => listeners.set(type, listener),
    },
    navigator: { onLine: true },
    window: {
      addEventListener: (type, listener) => listeners.set(type, listener),
      get localStorage() {
        if (blocked) throw new Error('Blocked');
        return {
          getItem: (key) => storage.get(key) ?? null,
          setItem(key, value) {
            assert.equal(key, KEY);
            storage.set(key, value);
          },
          removeItem(key) {
            assert.equal(key, KEY);
            storage.delete(key);
          },
        };
      },
    },
    setTimeout: (fn, delay) => {
      timers.set((timerId += 1), { fn, delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  Object.entries(globals).forEach((iterationValue) => {
    const [key, value] = iterationValue;

    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  });
  const queue = [];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    assert.ok(queue.length, `Unexpected request: ${url}`);
    return queue.shift();
  });
  const callbacks = Object.fromEntries(
    ['onSelect', 'onSelecting', 'onUpdate', 'onRemoved', 'onError', 'onList'].map(
      (name) => [name, t.mock.fn()],
    ),
  );
  const view = createFollowedFlightsView(callbacks);
  view.setEnabled(true);
  return {
    view,
    callbacks,
    queue,
    calls,
    storage,
    timers,
    elements,
    listeners,
  };
}

[
  [
    'preferred retained watch',
    'landed',
    [watch('active', 5), watch('landed', 1, 'landed')],
    'landed',
  ],
  [
    'newest non-landed watch',
    'missing',
    [watch('old', 1), watch('new', 3), watch('landed', 9, 'landed')],
    'new',
  ],
  [
    'newest retained landed watch',
    null,
    [watch('old', 1, 'landed'), watch('new', 3, 'landed')],
    'new',
  ],
].forEach((iterationValue) => {
  const [name, preferred, entries, expected] = iterationValue;

  test(`restore chooses ${name} and seeds without duplicate requests`, async (t) => {
    const {
      view, queue, calls, callbacks, timers, storage, elements,
    } = setup(
      t,
      preferred,
    );
    const detail = entries.find((entry) => entry.id === expected);
    queue.push(response({ watches: entries }), response(detail));
    assert.equal(await view.restore(), detail);
    assert.deepEqual(
      calls.map((call) => call.url),
      ['/api/followed?trails=1', `/api/followed/${expected}`],
    );
    assert.ok(
      calls.every(
        (call) => !call.options.method && call.options.cache === 'no-store',
      ),
    );
    assert.equal(callbacks.onSelect.mock.callCount(), 0);
    assert.equal(callbacks.onUpdate.mock.callCount(), 0);
    assert.equal(timers.size, 0);
    assert.equal(storage.get(KEY), expected);
    view.setVisible(true, detail);
    assert.equal(calls.length, 2);
    assert.equal(elements.get('#followed-panel').hidden, false);
    assert.deepEqual(
      [...timers.values()].map((timer) => timer.delay),
      [5_000],
    );
  });
});

test('collection reads publish all paths and selection keeps paths owned by their watches', async (t) => {
  const {
    view, queue, calls, callbacks,
  } = setup(t, 'first');
  const first = {
    ...watch('first'),
    trail: [{ latitude: 50, longitude: 8, time: 1 }],
  };
  const second = {
    ...watch('second'),
    trail: [{ latitude: 40, longitude: -70, time: 1 }],
  };
  queue.push(response({ watches: [first, second] }), response(first));
  const restored = await view.restore();
  view.setVisible(true, restored);
  assert.deepEqual(
    callbacks.onList.mock.calls
      .at(-1)
      .arguments[0].map((watchLocal) => watchLocal.trail),
    [first.trail, second.trail],
  );
  queue.push(response(second));
  await view.select('second');
  assert.deepEqual(
    callbacks.onList.mock.calls
      .at(-1)
      .arguments[0].map((watchLocal) => watchLocal.trail),
    [first.trail, second.trail],
  );
  assert.deepEqual(
    calls.map((call) => call.url),
    ['/api/followed?trails=1', '/api/followed/first', '/api/followed/second'],
  );
});

['active', 'waiting', 'landed'].forEach((iterationValue) => {
  const status = iterationValue;

  test(`normal ${status} collection polling reuses full detail on a five-second cadence`, async (t) => {
    const {
      view, queue, calls, callbacks, timers,
    } = setup(t, 'saved');
    const initial = watch('saved', 1, status);
    queue.push(response({ watches: [initial] }), response(initial));
    view.setVisible(true, await view.restore());
    await Array.from(
      { length: Math.max(0, Math.ceil((2 - 1 + 1) / 1)) },
      (_, iterationIndex) => 1 + iterationIndex * 1,
    ).reduce(async (previousIteration, pointCount) => {
      await previousIteration;

      const updated = {
        ...initial,
        pointCount,
        trail: [{ latitude: 50, longitude: 8, time: pointCount }],
      };
      assert.equal(timers.size, 1);
      const [id, timer] = [...timers][0];
      assert.equal(timer.delay, 5_000);
      timers.delete(id);
      queue.push(response({ watches: [updated] }));
      timer.fn();
      assert.equal(await view.refresh(), updated);
      assert.equal(callbacks.onUpdate.mock.calls.at(-1).arguments[0], updated);
      assert.equal(callbacks.onList.mock.calls.at(-1).arguments[0][0], updated);
    }, Promise.resolve());
    assert.deepEqual(
      calls.map((call) => call.url),
      [
        '/api/followed?trails=1',
        '/api/followed/saved',
        '/api/followed?trails=1',
        '/api/followed?trails=1',
      ],
    );
    assert.equal(callbacks.onSelect.mock.callCount(), 0);
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 5_000);
    assert.equal(queue.length, 0);
  });
});

[
  ['default failure', null, undefined, 15_000],
  ['Retry-After header', '30', undefined, 30_000],
  ['body backoff', null, 45, 45_000],
  ['longest provider backoff', '30', 60, 60_000],
].forEach((iterationValue) => {
  const [name, header, retryAfter, delay] = iterationValue;

  test(`${name} blocks reads until retry then restores five-second polling`, async (t) => {
    const {
      view, queue, calls, callbacks, timers, elements,
    } = setup(t);
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    view.setVisible(true, watch('saved'));
    queue.push({
      ...response({ message: 'Provider unavailable', retryAfter }, 503),
      headers: { get: () => header },
    });
    assert.equal(await view.refresh(), null);
    assert.equal(callbacks.onError.mock.callCount(), 1);
    assert.match(elements.get('#followed-list').innerHTML, /role="alert"/);
    assert.match(elements.get('#followed-list').innerHTML, /data-watch-id="saved"/);
    assert.equal([...timers.values()][0].delay, delay);
    now += delay - 1;
    assert.equal(await view.refresh(), null);
    assert.equal(calls.length, 1);
    assert.equal([...timers.values()][0].delay, 1);
    now += 1;
    const recovered = watch('saved');
    queue.push(response({ watches: [recovered] }));
    assert.equal(await view.refresh(), recovered);
    assert.deepEqual(
      calls.map((call) => call.url),
      ['/api/followed?trails=1', '/api/followed?trails=1'],
    );
    assert.equal([...timers.values()][0].delay, 5_000);
    assert.doesNotMatch(elements.get('#followed-list').innerHTML, /role="alert"/);
  });
});

test('empty restore clears only the preference', async (t) => {
  const {
    view, queue, storage, calls,
  } = setup(t, 'gone');
  storage.set('unrelated', 'untouched');
  queue.push(response({ watches: [] }));
  assert.equal(await view.restore(), null);
  assert.equal(storage.has(KEY), false);
  assert.equal(storage.get('unrelated'), 'untouched');
  assert.equal(calls.length, 1);
});

test('blocked storage does not prevent restore or seeding', async (t) => {
  const { view, queue } = setup(t, null, true);
  const detail = watch('saved');
  queue.push(response({ watches: [detail] }), response(detail));
  assert.equal(await view.restore(), detail);
  view.setVisible(true, detail);
});

['http', 'list', 'detail', 'trail'].forEach((iterationValue) => {
  const invalid = iterationValue;

  test(`restore reports ${invalid} errors without losing the pointer or returning old detail`, async (t) => {
    const {
      view, queue, callbacks, storage, timers,
    } = setup(t, 'saved');
    const detail = watch('saved');
    if (invalid === 'http') queue.push(response({ message: 'Try later' }, 503));
    else if (invalid === 'list') queue.push(response({ watches: [null] }));
    else {
      queue.push(
        response({ watches: [detail] }),
        response(invalid === 'detail' ? watch('wrong') : { id: 'saved' }),
      );
    }
    assert.equal(await view.restore(), null);
    assert.equal(storage.get(KEY), 'saved');
    assert.equal(callbacks.onError.mock.callCount(), 1);
    assert.equal(callbacks.onUpdate.mock.callCount(), 0);
    assert.equal(timers.size, 0);
  });
});

['disable', 'visible', 'seed', 'select', 'offline', 'hidden'].forEach(
  (iterationValue) => {
    const cancel = iterationValue;

    test(`${cancel} cancels an in-flight restore even when fetch ignores abort`, async (t) => {
      const {
        view, queue, calls, storage, callbacks, listeners,
      } = setup(
        t,
        'saved',
      );
      const pending = deferred();
      queue.push(response({ watches: [watch('saved')] }), pending.promise);
      const restoring = view.restore();
      await waitForMicrotasksUntil(() => calls.length >= 2);
      if (cancel === 'disable') view.setEnabled(false);
      if (cancel === 'visible') {
        queue.push(response({ watches: [] }));
        view.setVisible(true);
      }
      if (cancel === 'seed') view.setVisible(true, watch('new'));
      if (cancel === 'select') await view.select('new');
      if (cancel === 'offline') {
        globalThis.navigator.onLine = false;
        listeners.get('offline')();
      }
      if (cancel === 'hidden') {
        globalThis.document.hidden = true;
        listeners.get('visibilitychange')();
      }
      pending.resolve(response(watch('saved')));
      assert.equal(await restoring, null);
      assert.equal(
        storage.get(KEY),
        (() => {
          if (cancel === 'seed') return 'new';
          return cancel === 'visible' ? undefined : 'saved';
        })(),
      );
      assert.equal(callbacks.onSelect.mock.callCount(), 0);
      assert.equal(callbacks.onError.mock.callCount(), 0);
    });
  },
);

test('restore is gated by configuration, environment, and component visibility', async (t) => {
  const { view, calls } = setup(t);
  view.setEnabled(false);
  assert.equal(await view.restore(), null);
  globalThis.navigator.onLine = false;
  view.setEnabled(true);
  assert.equal(await view.restore(), null);
  globalThis.navigator.onLine = true;
  globalThis.document.hidden = true;
  assert.equal(await view.restore(), null);
  globalThis.document.hidden = false;
  view.setVisible(true, watch('seed'));
  assert.equal(await view.restore(), null);
  assert.equal(calls.length, 0);
});

test('successful explicit selection remembers only after detail succeeds', async (t) => {
  const {
    view, queue, storage, callbacks,
  } = setup(t);
  view.setVisible(true, watch('old'));
  queue.push(response(watch('new')));
  assert.equal((await view.select('new')).id, 'new');
  assert.equal(storage.get(KEY), 'new');
  assert.equal(callbacks.onSelect.mock.callCount(), 1);
  queue.push(response({ message: 'Unavailable' }, 503));
  assert.equal(await view.select('failed'), null);
  assert.equal(storage.get(KEY), 'new');
});

[true, false].forEach((iterationValue) => {
  const samePlane = iterationValue;

  test(`missing selection ${samePlane ? 'redirects only to matching hex' : 'does not select another aircraft'}`, async (t) => {
    const {
      view, queue, storage, calls, callbacks,
    } = setup(t);
    view.setVisible(true, watch('old', 1, 'landed', 'ABC123'));
    const canonical = watch(
      'canonical',
      2,
      'landed',
      samePlane ? 'abc123' : 'def456',
    );
    queue.push(response({ watches: [canonical] }));
    if (samePlane) queue.push(response(canonical));
    const result = await view.refresh();
    assert.equal(result?.id ?? null, samePlane ? 'canonical' : null);
    assert.equal(calls.length, samePlane ? 2 : 1);
    assert.equal(storage.get(KEY) ?? null, samePlane ? 'canonical' : null);
    assert.equal(callbacks.onRemoved.mock.callCount(), samePlane ? 0 : 1);
  });
});

test('deleting the preferred watch clears its pointer and rejects a late POST resurrection', async (t) => {
  const {
    view, queue, storage, elements,
  } = setup(t, 'saved');
  view.setVisible(true, watch('saved'));
  const pending = deferred();
  queue.push(pending.promise, response({}));
  const adding = view.add({ kind: 'hex', value: 'abc123' });
  const list = elements.get('#followed-list');
  list.click({
    target: {
      closest: (selector) => (selector === '[data-remove-watch]'
        ? { dataset: { removeWatch: 'saved' } }
        : null),
    },
  });
  await waitForMicrotasksUntil(() => !storage.has(KEY));
  pending.resolve(response(watch('saved')));
  await adding;
  assert.equal(storage.has(KEY), false);
  assert.equal(list.innerHTML.includes('data-watch-id="saved"'), false);
});

test('deletion tombstones filter a list response started before deletion', async (t) => {
  const {
    view, queue, storage, elements,
  } = setup(t, 'saved');
  view.setVisible(true, watch('saved'));
  const pending = deferred();
  queue.push(pending.promise, response({}));
  const restoring = view.restore(); // Visible restores are a no-op.
  assert.equal(await restoring, null);
  const reading = view.refresh();
  const list = elements.get('#followed-list');
  list.click({
    target: {
      closest: (selector) => (selector === '[data-remove-watch]'
        ? { dataset: { removeWatch: 'saved' } }
        : null),
    },
  });
  await waitForMicrotasksUntil(() => !storage.has(KEY));
  pending.resolve(response({ watches: [watch('saved')] }));
  assert.equal(await reading, null);
  assert.equal(list.innerHTML.includes('data-watch-id="saved"'), false);
});

test('add remembers only an unchanged intent', async (t) => {
  const { view, queue, storage } = setup(t);
  queue.push(response(watch('first')));
  await view.add({ kind: 'hex', value: 'abc123' });
  assert.equal(storage.get(KEY), 'first');
  const pending = deferred();
  queue.push(pending.promise);
  const adding = view.add({ kind: 'hex', value: 'def456' });
  view.setVisible(false);
  pending.resolve(response(watch('late')));
  assert.equal((await adding).id, 'late');
  assert.equal(storage.get(KEY), 'first');
});
