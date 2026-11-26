import airbornePollSeconds from '../lib/flight-polling.mjs';
import { ApiError } from '../lib/api-error.mjs';

const MESSAGE = 'Recorded route only; not a verified itinerary, schedule, aircraft assignment or current destination.';
const NOT_FOUND = Symbol('not found');
const object = (value) => (value !== null) && (typeof value === 'object') && !Array.isArray(value);
const finite = (value) => (typeof value === 'number') && Number.isFinite(value);

export class TripError extends ApiError {
  name = 'TripError';
}

const invalid = () => new TripError(502, 'INVALID_UPSTREAM_RESPONSE', 'The provider returned invalid data.');
const inputError = () => new TripError(400, 'INVALID_INPUT', 'Invalid lookup kind or identifier.');

function text(value, limit = 200) {
  if (value == null) return null;
  if ((typeof value !== 'string') || (value.length > limit) || /[^\P{Cc}\u0080-\u009f]/u.test(value)) throw invalid();
  return value.trim() || null;
}

function identifier(value, pattern, limit) {
  const result = text(value, limit)?.toUpperCase() ?? null;
  if ((result !== null) && !pattern.test(result)) throw invalid();
  return result;
}

/** One provider budget per factory. Pacing/capacity reject rather than queue or retry. */
function provider({ fetchImpl = fetch, now = Date.now, timeoutMs = 8000 } = {}) {
  if ((typeof fetchImpl !== 'function') || (typeof now !== 'function') || !finite(timeoutMs) || (timeoutMs <= 0)) {
    throw new TypeError('Invalid trip lookup configuration.');
  }
  let active = 0;
  let nextStart = -Infinity;
  let pauseUntil = -Infinity;
  let rateLimited = false;
  async function request(url, normalize, allow404 = false) {
    if (now() < pauseUntil) {
      throw new TripError(
        rateLimited ? 429 : 503,
        rateLimited ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_PAUSED',
        'The provider is temporarily paused. Try again later.',
        Math.ceil(((pauseUntil - now())) / 1000),
      );
    }
    if (active >= 2) throw new TripError(503, 'LOOKUP_BUSY', 'Lookup capacity is temporarily full.', 1);
    if (now() < nextStart) throw new TripError(429, 'LOOKUP_PACED', 'Please wait before another provider lookup.', Math.ceil(((nextStart - now())) / 1000));
    rateLimited = false;
    active += 1;
    nextStart = now() + 1000;
    const controller = new AbortController();
    let timer;
    let finished = false;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(url, { method: 'GET', signal: controller.signal });
          if (finished) throw invalid();
          if (response.status === 429) {
            const header = response.headers?.get('retry-after');
            let delay = 60_000;
            if (typeof header === 'string') {
              const raw = header.trim();
              const parsed = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
              if (finite(parsed) && finite(now() + parsed)) delay = Math.max(delay, parsed);
            }
            pauseUntil = Math.max(pauseUntil, now() + delay);
            rateLimited = true;
            throw new TripError(429, 'UPSTREAM_RATE_LIMITED', 'The provider is rate limited. Try again later.', Math.ceil(((pauseUntil - now())) / 1000));
          }
          if (allow404 && (response.status === 404)) return normalize(NOT_FOUND);
          if (!response.ok) throw new TripError(502, 'UPSTREAM_ERROR', 'The provider is temporarily unavailable.');
          let body;
          try { body = await response.json(); } catch { throw invalid(); }
          if (finished) throw invalid();
          return normalize(body);
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new TripError(504, 'UPSTREAM_TIMEOUT', 'The provider request timed out.'));
            controller.abort();
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      // A concurrent failure must never shorten a rate-limit cooldown.
      pauseUntil = Math.max(pauseUntil, now() + 15_000);
      const safeError = error instanceof TripError ? error
        : new TripError(502, 'UPSTREAM_ERROR', 'The provider is temporarily unavailable.');
      safeError.retryAfter = Math.max(
        safeError.retryAfter ?? 0,
        Math.ceil((pauseUntil - now()) / 1000),
      );
      throw safeError;
    } finally {
      finished = true;
      clearTimeout(timer);
      active -= 1;
    }
  }
  return { now, request };
}

function memoized(now, load, ttl, serve = (value) => value) {
  const cache = new Map();
  const pending = new Map();
  return async (key, input) => {
    Array.from(cache).forEach(([k, entry]) => { if (entry.expires <= now()) cache.delete(k); });
    const entry = cache.get(key);
    if (entry) {
      const payload = serve(entry.value);
      if (payload !== null) {
        cache.delete(key);
        cache.set(key, entry);
        return structuredClone(payload);
      }
      cache.delete(key);
    }
    if (!pending.has(key)) {
      const work = (async () => {
        const value = await load(input);
        const lifetime = await ttl(value);
        cache.set(key, { value, expires: now() + lifetime });
        while (cache.size > 200) cache.delete(cache.keys().next().value);
        return value;
      })();
      pending.set(key, work);
      work.finally(() => pending.delete(key)).catch(() => {});
    }
    return structuredClone(serve(await pending.get(key)));
  };
}

function routeData(body, query, now) {
  let route = null;
  if ((body !== NOT_FOUND) && !(object(body) && (typeof body.response === 'string') && /^unknown callsign$/i.test(body.response.trim()))) {
    if (!object(body) || !object(body.response) || !object(body.response
      .flightroute)) throw invalid();
    const data = body.response.flightroute;
    const callsigns = ['callsign', 'callsign_icao', 'callsign_iata'].map((key) => identifier(data[key], /^[A-Z0-9]{2,8}$/, 8));
    if (!callsigns.includes(query)) throw invalid();
    const airport = (value) => {
      if (value == null) return null;
      if (!object(value)) throw invalid();
      return {
        icao: identifier(value.icao_code, /^[A-Z0-9]{4}$/, 4),
        iata: identifier(value.iata_code, /^[A-Z0-9]{3}$/, 3),
        name: text(value.name),
        municipality: text(value.municipality),
      };
    };
    let airline = null;
    if (data.airline != null) {
      if (!object(data.airline)) throw invalid();
      airline = { name: text(data.airline.name), icao: identifier(data.airline.icao, /^[A-Z0-9]{3}$/, 3), iata: identifier(data.airline.iata, /^[A-Z0-9]{2}$/, 2) };
    }
    route = {
      callsign: callsigns[1],
      flightNumber: callsigns[2],
      airline,
      origin: airport(data.origin),
      destination: airport(data.destination),

    };
  }
  return {
    route, query, source: 'ADSBDB', referenceData: true, retrievedAt: Math.floor(now() / 1000), message: MESSAGE,
  };
}

/**
 * lookup(query): normalized reference route envelope, with route:null for unknown callsigns.
 */
export function createRouteLookup(config = {}) {
  const { now, request } = provider(config);
  const lookup = memoized(
    now,
    (query) => request(`https://api.adsbdb.com/v0/callsign/${query}`, (body) => routeData(body, query, now), true),
    (value) => (value.route === null ? 60_000 : 900_000),
  );
  return async (rawQuery) => {
    let query = rawQuery;

    if ((typeof query !== 'string') || (query.length > 100)) throw inputError();
    query = query.replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(query) || !/\d/.test(query) || !/[A-Z]/.test(query)) throw inputError();
    return lookup(query, query);
  };
}

const fresh = (timestamp, current) => finite(timestamp) && ((current - timestamp) < 30_000)
&& ((timestamp - current) <= 5000);
const patterns = { callsign: /^[A-Z0-9]{2,8}$/, hex: /^[A-F0-9]{6}$/, registration: /^[A-Z0-9-]{2,12}$/ };

function targetData(body, input, now) {
  if (!object(body) || !fresh(body.now, now()) || !Array.isArray(body.ac)
|| (body.ac.length > 100)) throw invalid();
  const matches = body.ac.filter((ac) => {
    if (!object(ac)) return false;
    const value = ac[{ callsign: 'flight', hex: 'hex', registration: 'r' }[input.kind]];
    return (typeof value === 'string') && (value.trim().toUpperCase() === input.value);
  });
  if (matches.length > 1) throw new TripError(502, 'AMBIGUOUS_TARGET', 'The provider returned multiple exact target matches.');
  const flights = matches.flatMap((ac) => {
    if ((typeof ac.hex !== 'string') || !/^[a-f0-9]{6}$/i.test(ac.hex)) return [];
    const callsign = typeof ac.flight === 'string' ? ac.flight.trim().toUpperCase() : '';
    if ((ac.flight != null) && (((typeof ac.flight !== 'string') || ((callsign && !patterns.callsign.test(callsign)))))) return [];
    if ((ac.r != null) && (((typeof ac.r !== 'string') || !patterns.registration.test(ac.r.trim().toUpperCase())))) return [];
    if (!finite(ac.lat) || (Math.abs(ac.lat) > 90) || !finite(ac.lon)
|| (Math.abs(ac.lon) > 180)) return [];
    if (!finite(ac.seen) || (ac.seen < 0) || !finite(ac.seen_pos) || (ac.seen_pos < 0)) return [];
    const lastContact = ((body.now - (ac.seen * 1000))) / 1000;
    const lastPosition = ((body.now - (ac.seen_pos * 1000))) / 1000;
    if (!fresh(lastContact * 1000, now()) || !fresh(lastPosition * 1000, now())) return [];
    return [{
      icao24: ac.hex.toLowerCase(),
      callsign,
      country: null,
      latitude: ac.lat,
      longitude: ac.lon,
      altitude: finite(ac.alt_baro) ? ac.alt_baro * 0.3048 : null,
      velocity: finite(ac.gs) && (ac.gs >= 0) ? (ac.gs * 1852) / 3600 : null,
      heading: finite(ac.track) && (ac.track >= 0) && (ac.track < 360) ? ac.track : null,
      verticalRate: finite(ac.baro_rate) ? (ac.baro_rate * 0.3048) / 60 : null,
      onGround: ac.alt_baro === 'ground',
      lastPosition,
      lastContact,
      squawk: (typeof ac.squawk === 'string') && /^[0-7]{4}$/.test(ac.squawk) ? ac.squawk : null,
    }];
  });
  return {
    flights, time: body.now / 1000, source: 'ADSB.lol', stale: false, cached: false,
  };
}

/** lookup({kind,value}): exact live target only. Cache retains the original snapshot and TTL.
 * @param {Parameters<typeof provider>[0] & {
 *   airportCatalog?: Parameters<typeof airbornePollSeconds>[1]
 * }} [config]
 */
export function createTargetLookup(config = {}) {
  const { now, request } = provider(config);
  const lookup = memoized(now, (input) => request(
    `https://api.adsb.lol/v2/${input.kind}/${input.kind === 'hex' ? input.value.toLowerCase() : input.value}`,
    (body) => targetData(body, input, now),
  ), async (payload) => {
    const [flight] = payload.flights;
    return (await airbornePollSeconds(flight, config.airportCatalog)) * 1000;
  }, (payload) => {
    if (!fresh(payload.time * 1000, now())) return null;
    return {
      ...payload,
      flights: payload.flights.filter((ac) => fresh(
        ac.lastPosition * 1000,
        now(),
      ) && fresh(ac.lastContact * 1000, now())),
    };
  });
  return async (input) => {
    if (!object(input) || (typeof input.kind !== 'string') || !Object.hasOwn(patterns, input.kind) || (typeof input.value !== 'string') || (input.value.length > 24)) throw inputError();
    const value = input.value.trim().toUpperCase();
    if (!patterns[input.kind].test(value)) throw inputError();
    return lookup(`${input.kind}:${value}`, { kind: input.kind, value });
  };
}
