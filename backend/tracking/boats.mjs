import { open } from 'node:fs/promises';
import { readRecording, writeRecording } from '../lib/recording-store.mjs';

const AGE = 180;
const RETENTION = 3600;
const MAX_POINTS = 10_000;
const TOTAL_POINTS = 100_000;
const MAX_BYTES = 25 * 1024 * 1024;
const MMSI = /^\d{9}$/;
const VIEWER = /^[A-Za-z0-9_-]{8,80}$/;
const object = (value) => (value !== null) && (typeof value === 'object') && !Array.isArray(value);
const finite = (value) => (typeof value === 'number') && Number.isFinite(value);
const range = (value, min, max) => finite(value) && (value >= min) && (value <= max);
const timestamp = (value) => range(value, 0, Number.MAX_SAFE_INTEGER);
const text = (value, max) => (typeof value === 'string') && (value.length <= max) && !/[\p{Cc}]/u.test(value);
const inside = (v, b) => (v.latitude >= b.lamin) && (v.latitude <= b.lamax)
&& (v.longitude >= b.lomin) && (v.longitude <= b.lomax);

export class BoatError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {number} [retryAfter]
   */
  constructor(status, code, message, retryAfter) {
    super(message);
    this.name = 'BoatError';
    this.status = status;
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}
const invalid = (message) => new BoatError(400, 'BOAT_INVALID_INPUT', message);
const storageError = () => new BoatError(503, 'BOAT_STORAGE_ERROR', 'Saved boat storage is unavailable.');
const missing = () => new BoatError(404, 'BOAT_NOT_FOUND', 'Saved boat not found.');
const capacity = () => new BoatError(429, 'BOAT_TOO_MANY_TARGETS', 'AISStream permits at most 200 unique saved and preview target MMSIs.', 45);
const aisCodes = new Set(['AIS_NOT_CONFIGURED', 'AIS_CONNECTING', 'AIS_INVALID_BBOX', 'AIS_INVALID_MMSI', 'AIS_INVALID_QUERY', 'AIS_TOO_MANY_TARGETS']);
function wrapAisError(error) {
  if (error instanceof BoatError) return error;
  if (aisCodes.has(error?.code) && Number.isInteger(error.status)
&& (error.status >= 400) && (error.status <= 599)
    && text(error.message, 500)) {
    return new BoatError(
      error.status,
      error.code,
      error.message,
      range(error.retryAfter, 0, 86400) ? error.retryAfter : undefined,
    );
  }
  return new BoatError(503, 'AIS_UNAVAILABLE', 'AISStream is currently unavailable.');
}
function identity(value) {
  if ((typeof value !== 'string') || !MMSI.test(value)) throw invalid('MMSI must be a nine-digit string.');
  return value;
}
function bounds(value) {
  if (!object(value) || !range(value.lamin, -90, 90) || !range(value.lamax, -90, 90)
    || !range(value.lomin, -180, 180) || !range(value.lomax, -180, 180)
    || (value.lamin >= value.lamax) || (value.lomin >= value.lomax)) {
    throw invalid('Provide finite lamin < lamax and lomin < lomax; antimeridian areas are not supported.');
  }
  return {
    lamin: value.lamin, lamax: value.lamax, lomin: value.lomin, lomax: value.lomax,
  };
}
function position(value) {
  return object(value) && (typeof value.mmsi === 'string') && MMSI.test(value.mmsi)
    && range(value.latitude, -90, 90) && range(
    value.longitude,
    -180,
    180,
  ) && timestamp(value.observedAt);
}
const gap = (previous, point) => Boolean(previous && ((((point.time - previous.time) > AGE)
|| (Math.abs(point.longitude - previous.longitude) > 180))));
function sample(watch, limit) {
  const old = watch.trail;
  if (old.length <= limit) return;
  const indexes = new Set(Array.from({ length: limit }, (_, i) => Math.round((i * ((old
    .length - 1))) / ((limit - 1)))));

  const trail = [];
  let broken = false;
  for (let i = 0; i < old.length; i += 1) {
    broken ||= old[i].breakBefore;
    if (indexes.has(i)) {
      const point = {
        ...old[i],
        breakBefore: (trail.length > 0) && ((broken
|| gap(trail.at(-1), old[i]))),
      };
      trail.push(point);
      broken = false;
    }
  }
  Object.assign(watch, { trail, sampled: true });
}
function loadRecord(value, time) {
  const fail = () => { throw storageError(); };
  if (!object(value) || (typeof value.id !== 'string') || !MMSI.test(value.id)
    || !text(value.label, 120) || !value.label.trim() || (value.source !== 'AISStream')
    || !['waiting', 'tracking', 'arrived'].includes(value.status)
    || !timestamp(value.createdAt) || (value.createdAt > (time + 5))
    || !timestamp(value.updatedAt) || (value.updatedAt < value.createdAt)
|| (value.updatedAt > (time + 5))
    || (typeof value.underwaySeen !== 'boolean') || (typeof value.sampled !== 'boolean')
    || !Array.isArray(value.trail) || (value.trail.length > MAX_POINTS)) fail();
  if (value.status === 'arrived') {
    if (!value.underwaySeen || !timestamp(value.arrivedAt) || (value.arrivedAt < value.createdAt)
      || (value.arrivedAt > value.updatedAt) || (value.expiresAt !== (value
      .arrivedAt + RETENTION))) fail();
  } else if ((value.arrivedAt !== null) || (value.expiresAt !== null)) fail();
  let previous;
  const trail = value.trail.map((p) => {
    if (!object(p) || !range(p.latitude, -90, 90) || !range(p.longitude, -180, 180)
      || !timestamp(p.time) || (p.time < value.createdAt) || (p.time > value.updatedAt)
      || ((previous && (p.time <= previous.time))) || (typeof p.breakBefore !== 'boolean')
      || ((!previous && p.breakBefore)) || ((gap(previous, p) && !p.breakBefore))) fail();
    previous = {
      latitude: p.latitude, longitude: p.longitude, time: p.time, breakBefore: p.breakBefore,
    };
    return previous;
  });
  if ((((value.status === 'waiting') && ((trail.length || value.underwaySeen))))
    || (((value.status !== 'waiting') && !trail.length))) fail();
  return {
    id: value.id,
    label: value.label,
    source: 'AISStream',
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    arrivedAt: value.arrivedAt,
    expiresAt: value.expiresAt,
    underwaySeen: value.underwaySeen,
    sampled: value.sampled,
    trail,
  };
}

/**
 * @param {object} [options]
 * @param {ReturnType<import('../providers/ais.mjs').createAisClient>} [options.ais]
 * @param {() => number} [options.now]
 * @param {string} [options.dataPath]
 * @param {Partial<Pick<Console, 'error'>>} [options.logger]
 */
export function createBoatService({
  ais, now = Date.now, dataPath, logger = console,
} = {}) {
  if (!ais || ['start', 'stop', 'setAreas', 'setTargets', 'snapshot', 'subscribe', 'status'].some((key) => typeof ais[key] !== 'function')
    || (typeof now !== 'function') || (((dataPath !== undefined) && (((typeof dataPath !== 'string') || !dataPath))))) {
    throw new TypeError('Invalid boat service configuration.');
  }
  const watches = new Map();
  const viewers = new Map();
  const seconds = () => now() / 1000;
  const fresh = (v) => position(v) && (v.observedAt > (seconds() - AGE))
&& (v.observedAt <= (seconds() + 5));
  let fatal = null;
  let queue = Promise.resolve();
  let dirty = false;
  let revision = 0;
  let timer = null;
  let flushTimer = null;
  let running = false;
  let stopped = false;
  let loaded = false;
  let unsubscribe;
  let lastAreas;
  let lastTargets;
  const serialize = (work) => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  const targets = (replacementViewer, replacementWatch) => {
    const ids = new Set([...watches.values()].filter((w) => w.status !== 'arrived').map((w) => w.id));
    if (replacementWatch) ids.add(replacementWatch);
    Array.from(viewers).forEach(([id, viewValue]) => {
      if ((viewValue.until <= seconds()) || (id === replacementViewer?.id)) return;
      if (viewValue.mmsi) ids.add(viewValue.mmsi);
    });
    if (replacementViewer?.mmsi) ids.add(replacementViewer.mmsi);
    return [...ids].sort();
  };

  let ready;
  const tracking = {
    failStorage() {
      if (fatal) return fatal;
      fatal = storageError();
      running = false;
      clearInterval(timer);
      clearTimeout(flushTimer);
      timer = null;
      flushTimer = null;
      const release = unsubscribe;
      unsubscribe = undefined;
      try { Promise.resolve(release?.()).catch(() => {}); } catch {
        /* Cleanup must not mask storage failure. */ }
      try { Promise.resolve(ais.stop()).catch(() => {}); } catch {
        /* Cleanup must not mask storage failure. */ }
      // Never include upstream errors, file contents, or credentials in logs.
      try { logger?.error?.('Saved boat storage is unavailable.'); } catch { /* Logging is optional. */ }
      return fatal;
    },
    reconcile() {
      if (fatal) throw fatal;
      const areas = [...new Map([...viewers.values()].filter((v) => (v.until > seconds()) && v.bbox)
        .map((v) => [JSON.stringify(v.bbox), v.bbox])).values()].sort((
        a,
        b,
      ) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const ids = targets();
      try {
        const areaKey = JSON.stringify(areas);
        const targetKey = JSON.stringify(ids);
        if (areaKey !== lastAreas) { ais.setAreas(areas); lastAreas = areaKey; }
        if (targetKey !== lastTargets) { ais.setTargets(ids); lastTargets = targetKey; }
      } catch (error) { throw wrapAisError(error); }
    },
    boundAll() {
      let total = 0;
      Array.from(watches.values()).forEach((watch) => {
        sample(watch, MAX_POINTS);
        total += watch.trail.length;
      });
      while (total > TOTAL_POINTS) {
        const largest = [...watches.values()].reduce((a, b) => (
          !a || b.trail.length > a.trail.length ? b : a
        ), null);
        const before = largest.trail.length;
        sample(largest, Math.max(2, Math.ceil(before / 2)));
        total -= before - largest.trail.length;
      }
    },
    markDirty() {
      dirty = true;
      revision += 1;
      if (!flushTimer && !stopped && !fatal) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          tracking.access(tracking.flush).catch(() => {});
        }, 1000);
        flushTimer.unref?.();
      }
    },
    async flush() {
      if (!dirty) return;
      if (fatal) throw fatal;
      tracking.boundAll();
      const version = revision;
      if (dataPath !== undefined) {
        try {
          await writeRecording(dataPath, { version: 1, watches: [...watches.values()] }, MAX_BYTES);
        } catch { throw tracking.failStorage(); }
      }
      if (revision === version) dirty = false;
    },
    prune() {
      let changed = false;
      Array.from(watches).forEach(([id, w]) => {
        if ((w.expiresAt !== null) && (w.expiresAt <= seconds())) {
          watches.delete(id);
          tracking.markDirty(); changed = true;
        }
      });
      Array.from(viewers).forEach(([id, v]) => {
        if (v.until <= seconds()) {
          viewers.delete(id); changed = true;
        }
      });
      if (changed) tracking.reconcile();
    },
    receive(v) {
      if (!loaded || stopped || fatal || !fresh(v)) return;
      const watch = watches.get(v.mmsi);
      if (!watch || (watch.status === 'arrived') || (v.observedAt < watch.createdAt)
      || ((watch.trail.length && (v.observedAt <= watch.trail.at(-1).time)))) return;
      const point = {
        latitude: v.latitude,
        longitude: v.longitude,
        time: v.observedAt,
        breakBefore: gap(watch.trail.at(-1), { longitude: v.longitude, time: v.observedAt }),
      };
      watch.trail.push(point);
      Object.assign(watch, { updatedAt: Math.max(watch.updatedAt, v.observedAt), status: 'tracking' });
      if ((v.navigationStatus === 0) || (v.navigationStatus === 8)) {
        Object.assign(watch, { underwaySeen: true });
      }
      if ((v.navigationStatus === 5) && watch.underwaySeen) {
        Object.assign(watch, {
          status: 'arrived', arrivedAt: v.observedAt, expiresAt: v.observedAt + RETENTION,
        });
      }
      tracking.boundAll();
      tracking.markDirty();
      if (watch.status === 'arrived') {
        try { tracking.reconcile(); } catch {
          /* The next tick retries the subscription change. */ }
      }
    },
    async access(work) {
    // Operations accepted before shutdown must drain before its final flush.
      const accepted = !stopped;
      await ready;
      return serialize(async () => {
        if (fatal) throw fatal;
        if (!accepted) throw new BoatError(503, 'BOAT_STOPPED', 'Boat tracking is stopped.');
        tracking.prune();
        return work();
      });
    },
    liveSnapshot(options) {
      try {
        const snapshot = ais.snapshot(options);
        const status = ais.status();
        const connected = (status.configured !== false) && (((status.areaConnected === true)
|| (status.targetConnected === true)));
        return {
          ...snapshot,
          vessels: connected
            ? (snapshot.vessels || []).filter(fresh).map((v) => structuredClone(v)) : [],
          source: 'AISStream',
          maxDataAgeSeconds: AGE,
        };
      } catch (error) { throw wrapAisError(error); }
    },
    view(watch, detail = false) {
      let vessel = null;
      try {
        vessel = tracking.liveSnapshot({ mmsi: watch.id }).vessels.find((v) => v
          .mmsi === watch.id) || null;
      } catch { /* Saved history remains available without live coverage. */ }
      const { trail, ...summary } = watch;
      return {
        ...summary,
        vessel,
        pointCount: trail.length,
        ...(detail ? { trail: structuredClone(trail) } : {}),
      };
    },
    serviceTick() {
      return tracking.access(async () => {
        tracking.reconcile();
        await tracking.flush();
      });
    },
  };
  ready = (async () => {
    let handle;
    try {
      if (dataPath !== undefined) {
        try { handle = await open(dataPath, 'r'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (handle) {
          const root = await readRecording(handle, MAX_BYTES);
          if (!object(root) || (root.version !== 1) || !Array.isArray(root
            .watches)) throw storageError();
          const records = root.watches.map((w) => loadRecord(w, seconds()));
          if ((new Set(records.map((w) => w.id)).size !== records.length)
            || (records.filter((w) => w.status !== 'arrived').length > 200)
            || (records.reduce(
              (sum, w) => sum + w.trail.length,
              0,
            ) > TOTAL_POINTS)) throw storageError();
          records.forEach((watch) => { watches.set(watch.id, watch); });
        }
      }
    } catch { throw tracking.failStorage(); } finally { await handle?.close().catch(() => {}); }
    loaded = true;
    unsubscribe = ais.subscribe(tracking.receive);
    tracking.prune();
    await tracking.flush();
  })();
  ready.catch(() => {});

  return {
    ready,
    start() {
      if (running || stopped || fatal) return;
      running = true;
      ready.then(() => {
        if (stopped || fatal) return;
        ais.start();
        tracking.reconcile();
        timer = setInterval(() => { tracking.serviceTick().catch(() => {}); }, 1000);
        timer.unref?.();
      }).catch(() => {});
    },
    async stop() {
      stopped = true;
      running = false;
      clearInterval(timer);
      clearTimeout(flushTimer);
      timer = null;
      flushTimer = null;
      unsubscribe?.();
      await ready.catch(() => {});
      unsubscribe?.();
      try {
        await serialize(async () => {
          if (fatal) throw fatal;
          async function drain() {
            if (!dirty) return;
            await tracking.flush();
            await drain();
          }
          await drain();
        });
      } finally { if (!fatal) await ais.stop(); }
    },
    browse(options = {}) {
      return tracking.access(() => {
        const {
          viewer, bbox, mmsi, q,
        } = options;
        if ((typeof viewer !== 'string') || !VIEWER.test(viewer)) throw invalid('Provide a safe viewer ID of 8–80 characters.');
        if ((bbox !== undefined) && (mmsi !== undefined)) throw invalid('Choose an area or an MMSI, not both.');
        if ((bbox === undefined) && (mmsi === undefined)) throw invalid('An area or MMSI is required.');
        if ((q !== undefined) && !text(q, 100)) throw invalid('Search text must be at most 100 characters without controls.');
        /**
         * @type {{ id: string, until: number,
         * bbox?: import('../providers/ais.mjs').BoundingBox, mmsi?: string }}
         */
        const lease = {
          id: viewer,
          until: seconds() + 45,
          ...(bbox !== undefined ? { bbox: bounds(bbox) } : { mmsi: identity(mmsi) }),
        };
        if (targets(lease).length > 200) throw capacity();
        viewers.set(viewer, lease);
        tracking.reconcile();
        // Keep the lease even when the initial snapshot reports AIS_CONNECTING.
        const result = tracking.liveSnapshot({ bbox: lease.bbox, mmsi: lease.mmsi, q });
        const search = q?.trim().toLowerCase();
        result.vessels = result.vessels.filter((v) => ((!lease.mmsi || (v.mmsi === lease.mmsi)))
          && ((!lease.bbox || inside(v, lease.bbox)))
          && ((!search || [v.mmsi, v.name, v.callsign, v.destination].some((s) => (typeof s === 'string') && s.toLowerCase().includes(search)))));
        return result;
      });
    },
    dropViewer(viewer) {
      return tracking.access(() => {
        if ((typeof viewer !== 'string') || !VIEWER.test(viewer)) throw invalid('Invalid viewer ID.');
        viewers.delete(viewer);
        tracking.reconcile();
      });
    },
    list: () => tracking.access(() => ({
      watches: [...watches.values()].map((w) => tracking.view(w)),
      serverTime: Math.floor(seconds()),
      retentionSeconds: RETENTION,
    })),

    get: (id) => tracking.access(() => {
      identity(id); const watch = watches.get(id);
      if (!watch) throw missing(); return tracking.view(watch, true);
    }),
    add: (input) => tracking.access(async () => {
      if (!object(input)) throw invalid('Provide an MMSI and optional label.');
      const id = identity(input.mmsi);
      if ((input.label !== undefined) && ((!text(input.label, 120) || !input.label.trim()))) throw invalid('Label must contain 1–120 characters without controls.');
      const existing = watches.get(id);
      if (existing) return tracking.view(existing, true);
      if (targets(undefined, id).length > 200) throw capacity();
      const watch = {
        id,
        label: input.label?.trim() || id,
        status: 'waiting',
        createdAt: seconds(),
        updatedAt: seconds(),
        arrivedAt: null,
        expiresAt: null,
        underwaySeen: false,
        source: 'AISStream',
        sampled: false,
        trail: [],
      };
      watches.set(id, watch);
      tracking.markDirty();
      // An unconfigured provider still accepts subscriptions and saved watches.
      tracking.reconcile();
      await tracking.flush();
      return tracking.view(watch, true);
    }),
    remove: (id) => tracking.access(async () => {
      identity(id);
      if (!watches.delete(id)) throw missing();
      tracking.markDirty();
      tracking.reconcile();
      await tracking.flush();
    }),
    tick: tracking.serviceTick,
  };
}
