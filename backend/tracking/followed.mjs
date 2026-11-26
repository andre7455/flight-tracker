import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { readRecording, writeRecording } from '../lib/recording-store.mjs';
import { ApiError } from '../lib/api-error.mjs';
import airbornePollSeconds from '../lib/flight-polling.mjs';

const RETENTION = 3600;
const MAX_WATCHES = 10;
const MAX_POINTS = 10_000;
const MAX_BYTES = 20 * 1024 * 1024;
const patterns = { callsign: /^[A-Z0-9]{2,8}$/, hex: /^[A-F0-9]{6}$/, registration: /^[A-Z0-9-]{2,12}$/ };
const object = (value) => (value !== null) && (typeof value === 'object') && !Array.isArray(value);
const finite = (value) => (typeof value === 'number') && Number.isFinite(value);
const timestamp = (value) => finite(value) && (value >= 0) && (value <= (Number
  .MAX_SAFE_INTEGER / 1000));
const fresh = (value, current) => timestamp(value) && ((current - value) < 30) && ((
  value - current) <= 5);
const safeText = (value, limit) => (typeof value === 'string') && (value.length <= limit) && !/[^\P{Cc}\u0080-\u009f]/u.test(value);
const key = (targetValue) => `${targetValue.kind}:${targetValue.value}`;

export class FollowedError extends ApiError {
  name = 'FollowedError';
}

const badInput = () => new FollowedError(400, 'INVALID_INPUT', 'Invalid lookup kind, identifier or label.');
const storageError = () => new FollowedError(503, 'FOLLOWED_STORAGE_UNAVAILABLE', 'Followed flight storage is unavailable.');
const notFound = () => new FollowedError(404, 'FOLLOWED_NOT_FOUND', 'Followed flight not found.');
const invalidProvider = () => new FollowedError(502, 'INVALID_UPSTREAM_RESPONSE', 'The provider returned invalid data.');
const watchData = {
  target(input) {
    if (!object(input) || (typeof input.kind !== 'string') || !Object.hasOwn(patterns, input.kind) || (typeof input.value !== 'string') || (input.value.length > 24)) throw badInput();
    const value = input.value.trim().toUpperCase();
    if (!patterns[input.kind].test(value)) throw badInput();
    return { kind: input.kind, value };
  },
  aircraft(value) {
    if (!object(value) || (typeof value.icao24 !== 'string') || !patterns.hex.test(value.icao24.toUpperCase())
    || !safeText(value.callsign, 8) || ((value.callsign && !patterns.callsign.test(value.callsign)))
    || !finite(value.latitude) || (Math.abs(value.latitude) > 90)
    || !finite(value.longitude) || (Math.abs(value.longitude) > 180)
    || (typeof value.onGround !== 'boolean') || !timestamp(value.lastPosition) || !timestamp(value.lastContact)) return null;
    const number = (name) => (finite(value[name]) ? value[name] : null);
    return {
      icao24: value.icao24.toLowerCase(),
      callsign: value.callsign,
      country: safeText(value.country, 200) ? value.country : null,
      latitude: value.latitude,
      longitude: value.longitude,
      altitude: number('altitude'),
      velocity: number('velocity'),
      heading: number('heading'),
      verticalRate: number('verticalRate'),
      onGround: value.onGround,
      lastPosition: value.lastPosition,
      lastContact: value.lastContact,
      squawk: (typeof value.squawk === 'string') && /^[0-7]{4}$/.test(value.squawk) ? value.squawk : null,
    };
  },
  currentFlight(watch, current) {
    return (watch.flight !== null) && fresh(watch.time, current)
    && fresh(watch.flight.lastPosition, current) && fresh(watch.flight.lastContact, current);
  },
  phase(watch, current) {
    if (watch.status === 'landed') return 'landed';
    if (!watchData.currentFlight(watch, current) || watch.lastError) {
      return watch.lastKnown || watch.trail.length ? 'lost' : null;
    }
    if (watch.flight.onGround !== false) return null;
    const samples = watch.phaseHistory;
    if ((samples.length !== 3) || (samples.at(-1).time !== watch.flight.lastPosition)
      || samples.some((sample, index) => !finite(sample.altitude)
      || (index && (sample.breakBefore
        || ((sample.time - samples[index - 1].time) > 30))))) return null;
    const origin = samples[0].time;
    const meanTime = samples.reduce((sum, sample) => sum + (sample.time - origin), 0) / 3;
    const meanAltitude = samples.reduce((sum, sample) => sum + sample.altitude, 0) / 3;
    const numerator = samples.reduce((sum, sample) => sum
      + (((sample.time - origin) - meanTime) * (sample.altitude - meanAltitude)), 0);
    const denominator = samples.reduce((sum, sample) => sum
      + (((sample.time - origin) - meanTime) ** 2), 0);
    const slope = numerator / denominator;
    // Inclusive +/-0.5 m/s is cruising; provider verticalRate is deliberately ignored.
    if (slope > 0.5) return 'climbing';
    if (slope < -0.5) return 'descending';
    return 'cruising';
  },
  sample(watch, flight) {
    if ((flight.onGround !== false) || (watch.lastKnown?.flight.onGround === true)) {
      Object.assign(watch, { phaseHistory: [] });
    }
    if (flight.onGround !== false) return;
    const previous = watch.phaseHistory.at(-1);
    const known = watch.lastKnown?.flight.lastPosition;
    const last = watch.trail.at(-1);
    if (flight.lastPosition <= Math.max(
      known ?? -1,
      previous?.time ?? -1,
      last?.time ?? -1,
    )) return;
    const broken = Boolean((previous && ((flight.lastPosition - previous.time) > 30))
      || (last && (Math.abs(flight.longitude - last.longitude) > 180)));
    if (broken) Object.assign(watch, { phaseHistory: [] });
    watch.phaseHistory.push({
      time: flight.lastPosition,
      altitude: finite(flight.altitude) ? flight.altitude : null,
      breakBefore: broken,
    });
    if (watch.phaseHistory.length > 3) watch.phaseHistory.shift();
  },
  historicalObservation(value, tracking, current) {
    if (!object(value) || !timestamp(value.time) || (value.time > (current + 5))) return null;
    const flight = watchData.aircraft(value.flight);
    if (!flight || (tracking.kind !== 'hex') || (flight.icao24.toUpperCase() !== tracking.value)
    || (flight.lastPosition > (current + 5)) || (flight.lastContact > (current + 5))) return null;
    return { flight, time: value.time };
  },
  remember(watch, observation) {
    if (!observation?.flight || (watch.trackingTarget.kind !== 'hex')
    || (observation.flight.icao24.toUpperCase() !== watch.trackingTarget.value)) return;
    if (!watch.lastKnown
      || (observation.flight.lastPosition > watch.lastKnown.flight.lastPosition)
      || ((observation.flight.lastPosition === watch.lastKnown.flight.lastPosition)
        && (observation.time > watch.lastKnown.time))) {
      Object.assign(watch, { lastKnown: structuredClone(observation) });
    }
  },
  boundTrail(watch) {
    if (watch.trail.length <= MAX_POINTS) return;
    // Keep both endpoints, and carry discontinuities through the discarded samples.
    const result = [watch.trail[0]];
    let broken = false;
    for (let i = 1; i < watch.trail.length; i += 1) {
      broken ||= watch.trail[i].breakBefore;
      if (((i % 2) === 0) || (i === (watch.trail.length - 1))) {
        const last = result.at(-1);
        result.push({
          ...watch.trail[i],
          breakBefore: broken || ((watch.trail[i].time - last.time) > 30)
        || (Math.abs(watch.trail[i].longitude - last.longitude) > 180),
        });
        broken = false;
      }
    }
    Object.assign(watch, { trail: result, sampled: true });
    if (watch.trail.length > MAX_POINTS) watchData.boundTrail(watch);
  },
  append(watch, flight) {
    const last = watch.trail.at(-1);
    if (last && (flight.lastPosition <= last.time)) return;
    watch.trail.push({
      latitude: flight.latitude,
      longitude: flight.longitude,
      altitude: finite(flight.altitude) ? flight.altitude : null,
      time: flight.lastPosition,
      breakBefore: Boolean(last && ((((flight.lastPosition - last.time) > 30)
|| (Math.abs(flight.longitude - last.longitude) > 180)))),
    });
    watchData.boundTrail(watch);
  },
  merge(winner, loser, observation, current, interval) {
    Object.assign(winner, {
      aliases: [...new Map([...winner.aliases,
        ...loser.aliases].map((item) => [key(item), item])).values()],
    });

    // Select one actual-aircraft history, never splice independent observation streams.
    if ((loser.lastKnown?.flight.lastPosition ?? -1)
      > (winner.lastKnown?.flight.lastPosition ?? -1)) {
      Object.assign(winner, { phaseHistory: structuredClone(loser.phaseHistory) });
    }
    if (!winner.airborneSeen) Object.assign(winner, { airborneSeen: loser.airborneSeen });
    if (!winner.sampled) Object.assign(winner, { sampled: loser.sampled });
    const points = [...winner.trail, ...loser.trail].sort((a, b) => a.time - b.time);
    Object.assign(winner, { trail: [] });
    points.forEach((point) => {
      const last = winner.trail.at(-1);
      if (last?.time === point.time) {
        last.breakBefore ||= point.breakBefore;
        return;
      }
      winner.trail.push({
        ...point,
        breakBefore: Boolean(point.breakBefore || ((last
      && ((((point.time - last.time) > 30) || (Math.abs(point.longitude - last
        .longitude) > 180)))))),
      });
    });
    watchData.boundTrail(winner);
    watchData.remember(winner, loser.lastKnown);
    watchData.remember(winner, observation);
    if ((loser.status === 'landed') && (winner.status !== 'landed')) {
      Object.assign(winner, {
        status: 'landed', landedAt: loser.landedAt, expiresAt: loser.expiresAt, nextPollAt: null,
      });
    }
    const latest = [observation, winner, loser]
      .filter((item) => item.flight && (item.flight.icao24.toUpperCase()
        === winner.trackingTarget.value))
      .sort((a, b) => b.flight.lastPosition - a.flight.lastPosition)[0] || observation;
    if (winner.status !== 'landed') watchData.applyObservation(winner, latest, current, interval);
  },
  applyObservation(watch, observation, current, interval) {
    if (observation.flight) watchData.sample(watch, observation.flight);
    else Object.assign(watch, { phaseHistory: [] });
    Object.assign(watch, {
      flight: observation.flight,
      time: observation.time,
      lastError: null,
      updatedAt: current,
      lastPollAt: current,
    });
    if (watch.flight) {
      Object.assign(watch, { trackingTarget: { kind: 'hex', value: watch.flight.icao24.toUpperCase() } });
      watchData.remember(watch, observation);
      watchData.append(watch, watch.flight);
      // Ground is encoded in altitude; missing altitude cannot establish takeoff.
      if (!watch.flight.onGround && finite(watch.flight.altitude)) {
        Object.assign(watch, { airborneSeen: true });
      }
      if (watch.airborneSeen && watch.flight.onGround) {
        Object.assign(watch, {
          status: 'landed', landedAt: current, expiresAt: current + RETENTION,
        });
      } else Object.assign(watch, { status: watch.airborneSeen ? 'tracking' : 'waiting' });
    }

    Object.assign(watch, {
      nextPollAt: watch.status === 'landed' ? null : current + interval,
    });
  },
  loadRecord(raw, current) {
    const fail = () => { throw storageError(); };
    if (!object(raw) || !safeText(raw.id, 100) || !raw.id || !safeText(raw.label, 200)) fail();
    let original; let tracking; let
      aliases;
    try {
      original = watchData.target(raw.target);
      tracking = watchData.target(raw.trackingTarget);
      if ((tracking.kind !== 'hex') && (key(tracking) !== key(original))) fail();
      if (!Array.isArray(raw.aliases) || (raw.aliases.length > 100)) fail();
      aliases = raw.aliases.map(watchData.target);
      if (!aliases.some((item) => key(item) === key(original))) fail();
    } catch { fail(); }
    if (!['waiting', 'tracking', 'landed'].includes(raw.status) || (typeof raw.airborneSeen !== 'boolean')
    || (typeof raw.sampled !== 'boolean') || !timestamp(raw.createdAt) || (raw.createdAt > (current + 5))
    || !timestamp(raw.updatedAt) || (raw.updatedAt < raw.createdAt) || (raw.updatedAt > (
      current + 5))
    || (((raw.lastPollAt !== null) && ((!timestamp(raw.lastPollAt) || (raw.lastPollAt > (
      current + 5))))))
    || (((raw.nextPollAt !== null) && !timestamp(raw.nextPollAt)))
    || (((raw.lastError !== null) && !safeText(raw.lastError, 200)))
    || !Array.isArray(raw.trail) || (raw.trail.length > MAX_POINTS)) fail();
    if (raw.status === 'landed') {
      if (!raw.airborneSeen || !timestamp(raw.landedAt) || (raw.landedAt > (current + 5))
      || (raw.expiresAt !== (raw.landedAt + RETENTION)) || (raw.nextPollAt !== null)) fail();
    } else if ((raw.landedAt !== null) || (raw.expiresAt !== null) || (raw.nextPollAt === null)
    || (((raw.status === 'tracking')) !== raw.airborneSeen)) fail();
    const trail = [];
    raw.trail.forEach((point) => {
      const last = trail.at(-1);
      if (!object(point) || !finite(point.latitude) || (Math.abs(point.latitude) > 90)
      || !finite(point.longitude) || (Math.abs(point.longitude) > 180) || !timestamp(point.time)
      || (point.time > (current + 5)) || ((last && (point.time <= last.time))) || (typeof point.breakBefore !== 'boolean')
      || (((point.altitude !== undefined) && (point.altitude !== null)
&& !finite(point.altitude)))) fail();
      trail.push({
        latitude: point.latitude,
        longitude: point.longitude,
        altitude: point.altitude ?? null,
        time: point.time,
        breakBefore: Boolean(point.breakBefore || ((last && ((((point.time - last.time) > 30)
|| (Math.abs(point.longitude - last.longitude) > 180)))))),
      });
    });
    const flight = watchData.aircraft(raw.flight);
    const lastKnown = watchData.historicalObservation(Object.hasOwn(raw, 'lastKnown') ? raw.lastKnown : raw, tracking, current);
    if (Object.hasOwn(raw, 'lastKnown') && (raw.lastKnown !== null) && !lastKnown) fail();
    const phaseHistory = [];
    if (Object.hasOwn(raw, 'phaseHistory')) {
      if (!Array.isArray(raw.phaseHistory) || (raw.phaseHistory.length > 3)) fail();
      raw.phaseHistory.forEach((sample) => {
        const last = phaseHistory.at(-1);
        if (!object(sample) || !timestamp(sample.time) || (sample.time > (current + 5))
          || (last && (sample.time <= last.time))
          || ((sample.altitude !== null) && !finite(sample.altitude))
          || (typeof sample.breakBefore !== 'boolean')) fail();
        phaseHistory.push({
          time: sample.time,
          altitude: sample.altitude,
          breakBefore: sample.breakBefore || Boolean(last && ((sample.time - last.time) > 30)),
        });
      });
      if (!lastKnown || (tracking.kind !== 'hex')
        || (phaseHistory.at(-1)?.time > lastKnown.flight.lastPosition)) phaseHistory.length = 0;
    }
    const watch = {
      id: raw.id,
      label: raw.label,
      target: original,
      trackingTarget: tracking,
      aliases,
      status: raw.status,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      lastPollAt: raw.lastPollAt,
      nextPollAt: raw.nextPollAt,
      landedAt: raw.landedAt,
      expiresAt: raw.expiresAt,
      airborneSeen: raw.airborneSeen,
      flight,
      time: timestamp(raw.time) ? raw.time : null,
      lastKnown,
      phaseHistory,
      source: 'ADSB.lol',
      lastError: raw.lastError,
      sampled: raw.sampled,
      trail,
    };
    if (!watchData.currentFlight(watch, current) || (((tracking.kind === 'hex') && (flight?.icao24.toUpperCase() !== tracking.value)))) {
      Object.assign(watch, { flight: null });
      Object.assign(watch, { time: null });
    }
    return watch;
  },
};

/** Backend-owned watches with an unref'ed scheduler and a fake-clock-compatible tick(). */
/**
 * @param {object} [options]
 * @param {ReturnType<import('../providers/trip.mjs').createTargetLookup>} [options.lookupTarget]
 * @param {Parameters<typeof airbornePollSeconds>[1]} [options.airportCatalog]
 * @param {() => number} [options.now]
 * @param {string} [options.dataPath]
 * @param {Partial<Pick<Console, 'error'>>} [options.logger]
 * @param {typeof setTimeout} [options.setTimeoutImpl]
 * @param {typeof clearTimeout} [options.clearTimeoutImpl]
 */
export function createFollowedFlights({
  lookupTarget, airportCatalog, now = Date.now, dataPath, logger = console,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  if ((typeof lookupTarget !== 'function') || (typeof now !== 'function')
    || (((dataPath !== undefined) && (((typeof dataPath !== 'string') || !dataPath))))
    || (typeof setTimeoutImpl !== 'function') || (typeof clearTimeoutImpl !== 'function')) throw new TypeError('Invalid followed flight configuration.');
  let watches = new Map();
  let fatal = null;
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  let inFlight = null;
  let nextProviderAt = -Infinity;
  let running = false;
  let timer = null;
  const seconds = () => Math.floor(now() / 1000);
  const log = (error) => { try { logger?.error?.('Followed flight storage/scheduler failure.', error); } catch { /* Logging must not break cleanup. */ } };
  /**
   * @template T
   * @param {() => T | PromiseLike<T>} work
   * @returns {Promise<T>}
   */
  const serialize = (work) => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  let ready;
  const service = {
    async write(next) {
      if (dataPath === undefined) return;
      try {
        await writeRecording(dataPath, { version: 1, watches: [...next.values()] }, MAX_BYTES);
      } catch { throw storageError(); }
    },
    async commit(next) {
      try { await service.write(next); } catch (error) {
        fatal = storageError();
        running = false;
        if (timer !== null) clearTimeoutImpl(timer);
        timer = null;
        log(error);
        throw fatal;
      }
      watches = next;
    },
    /**
     * @template T
     * @param {() => T | PromiseLike<T>} work
     * @returns {Promise<T>}
     */
    async access(work) {
      await ready;
      return serialize(async () => {
        if (fatal) throw fatal;
        const retained = new Map([...watches].filter(([, item]) => (item.expiresAt === null)
|| (item.expiresAt > seconds())));
        if (retained.size !== watches.size) await service.commit(retained);
        return work();
      });
    },
    view(watch, detail = true) {
      const {
        aliases, trail, phaseHistory, ...summary
      } = watch;
      if (!watchData.currentFlight(watch, now() / 1000)) {
        summary.flight = null;
        summary.time = null;
      }
      return structuredClone({
        ...summary,
        phase: watchData.phase(watch, now() / 1000),
        pointCount: trail.length,
        ...(detail ? { trail } : {}),
      });
    },
    schedule() {
      if (!running || (timer !== null)) return;
      timer = setTimeoutImpl(() => {
        timer = null;
        if (!running) return;
        service.tick().catch(log).finally(service.schedule);
      }, 1000);
      timer?.unref?.();
    },
    tick() {
      if (inFlight) return inFlight;
      const work = (async () => {
        const due = await service.access(() => {
          if (now() < nextProviderAt) return null;
          const watch = [...watches.values()].filter((item) => (item.status !== 'landed') && (item.nextPollAt <= seconds()))
            .sort((a, b) => (a.nextPollAt - b.nextPollAt) || (a.createdAt - b.createdAt))[0];
          if (!watch) return null;
          nextProviderAt = now() + 1000;
          return { id: watch.id, target: { ...watch.trackingTarget } };
        });
        if (!due) return;
        let observation; let
          failure;
        let failed = false;
        let interval = 60;
        try {
          const result = await lookupTarget(due.target);
          if (!object(result) || !timestamp(result.time) || !Array.isArray(result.flights)
|| (result.flights.length > 1)
          || !fresh(result.time, now() / 1000)) throw invalidProvider();
          const flight = result.flights.length ? watchData.aircraft(result.flights[0]) : null;
          if (result.flights.length && ((!flight || !fresh(flight.lastPosition, now() / 1000)
          || !fresh(flight.lastContact, now() / 1000)
          || (((due.target.kind === 'hex') && (flight.icao24.toUpperCase() !== due.target.value)))
          || (((due.target.kind === 'callsign') && (flight.callsign !== due.target.value)))))) throw invalidProvider();
          // lookupTarget checked registration identity before normalizing the aircraft.
          observation = { flight, time: flight ? result.time : null };
          if (flight?.onGround === false) {
            interval = await airbornePollSeconds(flight, airportCatalog);
          }
        } catch (error) { failed = true; failure = error; }
        await service.access(async () => {
          if (!watches.has(due.id)) return; // Removed during the network call: never resurrect it.
          const next = structuredClone(watches);
          const watch = next.get(due.id);
          const current = seconds();
          if (failed) {
            Object.assign(watch, {
              flight: null,
              time: null,
              phaseHistory: [],
              lastPollAt: current,
              updatedAt: current,
              lastError: failure instanceof FollowedError ? failure.message : 'The provider is temporarily unavailable.',
            });
            const delay = finite(failure?.retryAfter) && (failure.retryAfter > 0)
              ? Math.min(Math.ceil(failure.retryAfter), (Number.MAX_SAFE_INTEGER / 1000) - current)
              : 60;
            Object.assign(watch, { nextPollAt: current + Math.max(60, delay) });
          } else {
            watchData.applyObservation(watch, observation, current, interval);
            const duplicate = (watch.trackingTarget.kind === 'hex') && [...next.values()].find((item) => (item.id !== watch.id)
            && (key(item.trackingTarget) === key(watch.trackingTarget)));
            if (duplicate) {
              const [winner, loser] = duplicate.createdAt <= watch.createdAt
                ? [duplicate, watch] : [watch, duplicate];
              watchData.merge(winner, loser, observation, current, interval);
              next.delete(loser.id);
            }
          }
          await service.commit(next);
        });
      })();
      inFlight = work;
      work.finally(() => { inFlight = null; }).catch(() => {});
      return work;
    },
  };
  ready = (async () => {
    if (dataPath === undefined) return;
    let handle;
    try {
      try { handle = await open(dataPath, 'r'); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      const data = await readRecording(handle, MAX_BYTES);
      if (!object(data) || (data.version !== 1) || !Array.isArray(data.watches)
|| (data.watches.length > MAX_WATCHES)) throw storageError();
      const loaded = data.watches.map((item) => watchData.loadRecord(item, seconds()));
      if (new Set(loaded.map((item) => item.id)).size !== loaded.length) throw storageError();
      const identities = new Set();
      loaded.forEach((watch) => {
        Array.from(new Set([...watch.aliases.map(key), key(watch.trackingTarget)]))
          .forEach((identity) => {
            if (identities.has(identity)) throw storageError();
            identities.add(identity);
          });
      });
      watches = new Map(loaded.map((item) => [item.id, item]));
      const retained = new Map([...watches].filter(([, item]) => (item.expiresAt === null)
|| (item.expiresAt > seconds())));
      if (retained.size !== watches.size) await service.commit(retained);
    } catch (error) {
      fatal = storageError();
      running = false;
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      log(error);
      throw fatal;
    } finally { await handle?.close().catch(() => {}); }
  })();
  // ready still rejects for callers, but an unattended service never emits an unhandled rejection.
  ready.catch(() => {});

  return {
    ready,
    list: ({ includeTrails = false } = {}) => service.access(() => ({
      watches: [...watches.values()].map((item) => service.view(item, includeTrails)),
      serverTime: seconds(),
      retentionSeconds: RETENTION,
    })),
    get: (id) => service.access(() => {
      const watch = watches.get(id); if (!watch) throw notFound(); return service.view(watch);
    }),
    add: async (input) => {
      const original = watchData.target(input);
      if ((input.label !== undefined) && !safeText(input.label, 200)) throw badInput();
      return service.access(async () => {
        const existing = [...watches.values()].find((item) => (key(item
          .trackingTarget) === key(original))
          || item.aliases.some((alias) => key(alias) === key(original)));
        if (existing) return service.view(existing);
        if ([...watches.values()].reduce((count, item) => count + item.aliases.length, 0) >= 100) {
          throw new FollowedError(409, 'FOLLOWED_LIMIT', 'Too many followed flight identifiers.');
        }
        if (watches.size >= MAX_WATCHES) throw new FollowedError(409, 'FOLLOWED_LIMIT', 'At most 10 flights may be followed.');
        const current = seconds();
        const watch = {
          id: randomUUID(),
          label: input.label?.trim() || original.value,
          target: original,
          trackingTarget: { ...original },
          aliases: [original],
          status: 'waiting',
          createdAt: current,
          updatedAt: current,
          lastPollAt: null,
          nextPollAt: current,
          landedAt: null,
          expiresAt: null,
          airborneSeen: false,
          flight: null,
          time: null,
          lastKnown: null,
          phaseHistory: [],
          source: 'ADSB.lol',
          lastError: null,
          sampled: false,
          trail: [],
        };
        const next = new Map(watches);
        next.set(watch.id, watch);
        await service.commit(next);
        return service.view(watch);
      });
    },
    remove: (id) => service.access(async () => {
      if (!watches.has(id)) throw notFound();
      const next = new Map(watches);
      next.delete(id);
      await service.commit(next);
    }),
    start: () => { if (!fatal) { running = true; service.schedule(); } },
    stop: async () => {
      running = false;
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      await ready;
      await inFlight;
      await queue;
      if (fatal) throw fatal;
    },
    tick: service.tick,
  };
}
