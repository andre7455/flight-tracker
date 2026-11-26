const TTL_MS = 15 * 60 * 1000;
const CACHE_LIMIT = 200;
const MESSAGE = 'Reference aircraft and callsign-operator data, not live flight status or a confirmed destination.';
const BASE_URL = 'https://api.adsbdb.com/v0';
const NOT_FOUND = Symbol('not found');
const safeErrors = new WeakSet();

function failure(status, code, message, retryAfter) {
  const error = Object.assign(new Error(message), {
    status,
    code,
    ...(retryAfter === undefined
      ? {} : { retryAfter }),
  });
  safeErrors.add(error);
  return error;
}

function object(value) {
  return (value !== null) && (typeof value === 'object') && !Array.isArray(value);
}

function invalidData() {
  return failure(502, 'INVALID_UPSTREAM_RESPONSE', 'The metadata provider returned invalid data.');
}

function text(value, limit = 200) {
  if ((value === undefined) || (value === null)) return null;
  if ((typeof value !== 'string') || (value.length > limit) || /[^\P{Cc}\u0080-\u009f]/u.test(value)) throw invalidData();
  return value.trim() || null;
}

function aircraftData(body, icao24) {
  if (!object(body) || !object(body.response) || !object(body.response
    .aircraft)) throw invalidData();
  const { aircraft } = body.response;
  const modeS = text(aircraft.mode_s, 6);
  if (!modeS || !/^[a-f0-9]{6}$/i.test(modeS) || (modeS.toLowerCase() !== icao24)) throw invalidData();
  // Only copy reference fields; provider photo URLs and other fields are not exposed.
  return {
    registration: text(aircraft.registration),
    type: text(aircraft.type),
    icaoType: text(aircraft.icao_type),
    manufacturer: text(aircraft.manufacturer),
    owner: text(aircraft.registered_owner),
    country: text(aircraft.registered_owner_country_name),
  };
}

function airlineData(body, prefix) {
  if (!object(body) || !Array.isArray(body.response) || (body.response
    .length > 200)) throw invalidData();
  let match = null;
  Array.from(body.response).forEach((item) => {
    if (!object(item)) throw invalidData();
    const airline = {
      name: text(item.name),
      icao: text(item.icao, 3),
      iata: text(item.iata, 3),
      country: text(item.country),
      callsign: text(item.callsign),
    };
    text(item.country_iso, 3);
    if (airline.icao === prefix) match = airline;
  });
  return match;
}

/**
 * Returns lookup({ icao24, callsign? }). Times supplied by `now` are milliseconds.
 * Rejections are Errors with safe status/code/message and optional retryAfter seconds.
 * Successful payloads are reference data only. Partial airline errors are not cached.
 */
export function createAircraftLookup({ fetchImpl = fetch, now = Date.now, timeoutMs = 8000 } = {}) {
  if ((typeof fetchImpl !== 'function') || (typeof now !== 'function') || !Number.isFinite(timeoutMs) || (timeoutMs <= 0)) {
    throw new TypeError('Invalid metadata lookup configuration.');
  }
  const cache = new Map();
  const pending = new Map();
  const cooldowns = { aircraft: 0, airline: 0 };
  let active = 0;

  async function request(provider, identifier) {
    const remaining = cooldowns[provider] - now();
    if (remaining > 0) throw failure(429, 'UPSTREAM_RATE_LIMITED', 'The metadata provider is rate limited. Try again later.', Math.ceil(remaining / 1000));
    if (active >= 4) throw failure(503, 'METADATA_BUSY', 'Metadata lookup capacity is temporarily full.', 1);
    active += 1;
    const controller = new AbortController();
    let timer;
    try {
      // Race the entire operation, including JSON parsing, even if a fetch mock ignores abort.
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(`${BASE_URL}/${provider}/${identifier}`, { signal: controller.signal });
          if (response.status === 429) {
            const header = response.headers?.get('retry-after');
            let delay = 60_000;
            if ((typeof header === 'string') && /^\d+(?:\.\d+)?$/.test(header.trim())) {
              const seconds = Number(header);
              if (Number.isFinite(seconds * 1000) && Number.isFinite(now() + (
                seconds * 1000))) delay = Math.ceil(seconds * 1000);
            } else if (typeof header === 'string') {
              const date = Date.parse(header);
              if (Number.isFinite(date)) delay = Math.max(0, date - now());
            }
            // Never shorten a cooldown set by another concurrent request.
            cooldowns[provider] = Math.max(cooldowns[provider], now() + delay);
            throw failure(429, 'UPSTREAM_RATE_LIMITED', 'The metadata provider is rate limited. Try again later.', Math.max(0, Math.ceil(((cooldowns[provider] - now())) / 1000)));
          }
          if (response.status === 404) return NOT_FOUND;
          if (!response.ok) throw failure(502, 'UPSTREAM_ERROR', 'The metadata provider is temporarily unavailable.');
          try {
            return await response.json();
          } catch {
            throw invalidData();
          }
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(failure(504, 'UPSTREAM_TIMEOUT', 'The metadata provider request timed out.'));
            controller.abort();
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if ((error instanceof Error) && safeErrors.has(error)) throw error;
      throw failure(502, 'UPSTREAM_ERROR', 'The metadata provider is temporarily unavailable.');
    } finally {
      clearTimeout(timer);
      active -= 1;
    }
  }

  return async function lookup(input) {
    if (!object(input) || (typeof input.icao24 !== 'string')) throw failure(400, 'INVALID_INPUT', 'icao24 must contain exactly six hexadecimal characters.');
    const icao24 = input.icao24.trim().toLowerCase();
    if (!/^[a-f0-9]{6}$/.test(icao24)) throw failure(400, 'INVALID_INPUT', 'icao24 must contain exactly six hexadecimal characters.');
    let callsign = null;
    if ((input.callsign !== undefined) && (input.callsign !== null)) {
      if (typeof input.callsign !== 'string') throw failure(400, 'INVALID_INPUT', 'callsign must contain one to eight alphanumeric characters.');
      callsign = input.callsign.trim().toUpperCase();
      if (!/^[A-Z0-9]{1,8}$/.test(callsign)) throw failure(400, 'INVALID_INPUT', 'callsign must contain one to eight alphanumeric characters.');
    }
    const key = `${icao24}:${callsign ?? ''}`;
    const time = now();
    Array.from(cache).forEach(([entryKey, entry]) => {
      if (entry.expires <= time) cache.delete(entryKey);
    });
    if (cache.has(key)) {
      const entry = cache.get(key);
      cache.delete(key);
      cache.set(key, entry);
      return structuredClone(entry.payload);
    }
    if (pending.has(key)) return structuredClone(await pending.get(key));
    const work = (async () => {
      const prefix = callsign && /^[A-Z]{3}[A-Z0-9]+$/.test(callsign) ? callsign.slice(0, 3) : null;
      const [aircraftResult, airlineResult] = await Promise.allSettled([
        request('aircraft', icao24).then((body) => (body === NOT_FOUND ? null : aircraftData(body, icao24))),
        prefix ? request('airline', prefix).then((body) => (body === NOT_FOUND ? null : airlineData(body, prefix))) : Promise.resolve(null),
      ]);
      if (aircraftResult.status === 'rejected') throw aircraftResult.reason;
      const payload = {
        icao24,
        callsign,
        aircraft: aircraftResult.value,
        airline: airlineResult.status === 'fulfilled' ? airlineResult.value : null,
        source: 'ADSBDB',
        retrievedAt: Math.floor(now() / 1000),
        referenceData: true,
        message: MESSAGE,
      };
      if (!payload.aircraft) payload.aircraftMessage = 'No reference aircraft data was found.';
      if (airlineResult.status === 'rejected') payload.airlineMessage = airlineResult.reason.message;
      else if (prefix && !payload.airline) payload.airlineMessage = 'No matching reference callsign operator was found.';
      else if (!prefix) payload.airlineMessage = 'No unambiguous three-letter ICAO callsign prefix was provided.';
      if (airlineResult.status === 'fulfilled') {
        cache.set(key, { payload, expires: now() + TTL_MS });
        while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      }
      return payload;
    })();
    pending.set(key, work);
    try {
      return structuredClone(await work);
    } finally {
      pending.delete(key);
    }
  };
}

export default createAircraftLookup;
