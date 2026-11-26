import { ApiError } from '../lib/api-error.mjs';

const STATES_URL = 'https://opensky-network.org/api/states/all';
const HISTORY_URL = 'https://opensky-network.org/api/flights/aircraft';
const HISTORY_TTL = 10 * 60_000;
const AIRPORT_HISTORY_MESSAGE = 'Historical completed-flight records are updated by OpenSky in a nightly batch and may be delayed or incomplete. This is not a live schedule or live arrival/departure board. Times are first/last observed, not confirmed gate or runway times.';
const HISTORY_MESSAGE = 'History is updated by OpenSky in a nightly batch; only flights from the previous day or earlier are available. History may be delayed or incomplete and does not infer scheduled flights. Access depends on OpenSky account permissions.';
const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
export const DEFAULT_BBOX = Object.freeze({
  lamin: 34, lamax: 72, lomin: -25, lomax: 45,
});
export const REFRESH_INTERVAL = 15_000;
export const MAX_DATA_AGE_SECONDS = 30;
const MAX_FUTURE_SKEW_SECONDS = 5;

export function parseBbox(params) {
  const names = Object.keys(DEFAULT_BBOX);
  if (!names.some((name) => params.has(name))) return { ...DEFAULT_BBOX };
  const bbox = {};
  Array.from(names).forEach((name) => {
    const values = params.getAll(name);
    const value = values[0];
    if ((values.length !== 1) || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
      throw new ApiError(400, 'INVALID_BBOX', 'Provide exactly one finite number for each of lamin, lamax, lomin and lomax.');
    }
    bbox[name] = Number(value);
    const limit = name.startsWith('la') ? 90 : 180;
    if (!Number.isFinite(bbox[name]) || (Math.abs(bbox[name]) > limit)) {
      throw new ApiError(400, 'INVALID_BBOX', `Latitude must be between -90 and 90; longitude between -180 and 180 (${name}).`);
    }
  });
  if ((bbox.lamin >= bbox.lamax) || (bbox.lomin >= bbox.lomax)) {
    throw new ApiError(400, 'INVALID_BBOX', 'Minimum coordinates must be less than maximum coordinates; antimeridian-crossing boxes are not supported.');
  }
  return bbox;
}

export function parseFlightQuery(params) {
  if (!params.has('icao24')) return parseBbox(params);
  const values = params.getAll('icao24');
  if ((values.length !== 1) || (values[0].length !== 6) || !/^[a-f0-9]{6}$/i.test(values[0])) {
    throw new ApiError(400, 'INVALID_ICAO24', 'Provide exactly one icao24 aircraft address containing six hexadecimal characters.');
  }
  if (Object.keys(DEFAULT_BBOX).some((name) => params.has(name))) {
    throw new ApiError(400, 'INVALID_QUERY', 'Provide either icao24 or a bounding box, not both.');
  }
  return { icao24: values[0].toLowerCase() };
}

const numberOrNull = (value) => ((typeof value === 'number') && Number.isFinite(value) ? value : null);

const isFreshTimestamp = (value, referenceTime) => (numberOrNull(value) !== null)
  && (value > (referenceTime - MAX_DATA_AGE_SECONDS))
  && (value <= (referenceTime + MAX_FUTURE_SKEW_SECONDS));

function validateSnapshot(time, referenceTime) {
  if (!isFreshTimestamp(time, referenceTime)) {
    throw new ApiError(503, 'STALE_UPSTREAM_DATA', 'OpenSky snapshot must be less than 30 seconds old and no more than 5 seconds in the future.', 15);
  }
}

export function normalizeStates(states, referenceTime = Date.now() / 1000) {
  if (!Array.isArray(states)) return [];
  return states.flatMap((state) => {
    if (!Array.isArray(state) || (typeof state[0] !== 'string') || !state[0].trim()) return [];
    if (!isFreshTimestamp(state[3], referenceTime) || !isFreshTimestamp(
      state[4],
      referenceTime,
    )) return [];
    const longitude = numberOrNull(state[5]);
    const latitude = numberOrNull(state[6]);
    // OpenSky includes aircraft without a recent position; they cannot be mapped.
    if ((longitude === null) || (latitude === null) || (Math.abs(longitude) > 180)
|| (Math.abs(latitude) > 90)) return [];
    return [{
      icao24: state[0].trim(),
      callsign: typeof state[1] === 'string' ? state[1].trim() : '',
      country: typeof state[2] === 'string' ? state[2] : '',
      longitude,
      latitude,
      altitude: numberOrNull(state[13]) ?? numberOrNull(state[7]),
      velocity: numberOrNull(state[9]),
      heading: numberOrNull(state[10]),
      verticalRate: numberOrNull(state[11]),
      onGround: state[8] === true,
      lastPosition: state[3],
      lastContact: state[4],
      squawk: typeof state[14] === 'string' ? state[14] : null,
    }];
  });
}

export function normalizeHistory(records, icao24) {
  return records.flatMap((record) => {
    if (!record || (typeof record !== 'object') || Array.isArray(record)
      || (typeof record.icao24 !== 'string') || (record.icao24.toLowerCase() !== icao24)
      || !Number.isSafeInteger(record.firstSeen) || (record.firstSeen < 0)
      || !Number.isSafeInteger(record.lastSeen) || (record.lastSeen < record.firstSeen)) return [];
    const airport = (value) => ((typeof value === 'string') && value.trim() ? value.trim() : null);
    return [{
      icao24,
      callsign: typeof record.callsign === 'string' ? record.callsign.trim() : '',
      departureAirport: airport(record.estDepartureAirport),
      arrivalAirport: airport(record.estArrivalAirport),
      departureTime: record.firstSeen,
      arrivalTime: record.lastSeen,
    }];
  }).sort((a, b) => (b.departureTime - a.departureTime) || (b.arrivalTime - a.arrivalTime));
}

export function parseRetryAfter(value, now = Date.now(), fallback = 60) {
  if (value && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Math.max(1, Math.ceil(Number(value)));
    return Number.isSafeInteger(seconds * 1000) ? seconds : fallback;
  }
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil(((date - now)) / 1000)) : fallback;
}

/** Each client owns its caches, OAuth token and shared upstream admission controls. */
export function createOpenSkyClient({
  fetchImpl = globalThis.fetch,
  clientId = process.env.OPENSKY_CLIENT_ID,
  clientSecret = process.env.OPENSKY_CLIENT_SECRET,
  now = Date.now,
  timeoutMs = 10_000,
  minRequestIntervalMs = 1_000,
  maxConcurrent = 2,
  logger = console,
} = {}) {
  const authenticated = Boolean(clientId && clientSecret);
  const cache = new Map();
  const historyCache = new Map();
  const airportHistoryCache = new Map();
  let activeRequests = 0;
  let nextRequestAt = 0;
  let cooldownUntil = 0;
  let token;
  let tokenExpiresAt = 0;
  let tokenPromise;

  function rateLimit(response) {
    if (response.status !== 429) return;
    const current = now();
    const seconds = parseRetryAfter(
      response.headers.get('x-rate-limit-retry-after-seconds'),
      current,
      parseRetryAfter(response.headers.get('retry-after'), current),
    );
    cooldownUntil = Math.max(cooldownUntil, current + (seconds * 1000));
    const retryAfter = Math.max(1, Math.ceil(((cooldownUntil - current)) / 1000));
    throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'OpenSky rate limit reached. Please retry after the cooldown.', retryAfter);
  }

  async function fetchJson(url, options = {}, { history: historyValue = false } = {}) {
    // Keep the deadline active through body consumption, not just response headers.
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, { ...options, signal });
    if (!response.ok) {
      // Release the connection without reading or logging potentially sensitive bodies.
      await response.body?.cancel().catch(() => {});
      rateLimit(response);
      // This endpoint uses 404 to report no flights in the requested interval.
      if (historyValue && (response.status === 404)) return [];
      if (historyValue && (response.status === 403)) {
        throw new ApiError(502, 'HISTORY_ACCESS_DENIED', 'OpenSky denied access to recent flight history. Configured credentials do not guarantee access; check your OpenSky account permissions.');
      }
      if ((response.status === 401) || (response.status === 403)) {
        token = undefined;
        tokenExpiresAt = 0;
        throw new ApiError(502, 'UPSTREAM_AUTH_ERROR', 'OpenSky rejected this request. Check server credentials or anonymous access limits.');
      }
      throw new ApiError(502, 'UPSTREAM_ERROR', `OpenSky is unavailable (HTTP ${response.status}). Please try again shortly.`, 15);
    }
    return response.json();
  }

  async function accessToken() {
    if (!authenticated) return undefined;
    if (token && (now() < tokenExpiresAt)) return token;
    if (!tokenPromise) {
      tokenPromise = (async () => {
        const data = await fetchJson(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
        });
        if ((typeof data?.access_token !== 'string') || !data.access_token) {
          throw new ApiError(502, 'UPSTREAM_AUTH_ERROR', 'OpenSky returned an invalid authentication response.');
        }
        const expiresIn = Number(data.expires_in);
        token = data.access_token;
        tokenExpiresAt = now() + (Number.isFinite(expiresIn) && (expiresIn > 0)
          ? Math.max(0, (expiresIn * 1000) - Math.min(30_000, expiresIn * 100))
          : 0);
        return token;
      })().finally(() => { tokenPromise = undefined; });
    }
    return tokenPromise;
  }

  async function withUpstream(operation) {
    const current = now();
    if (current < cooldownUntil) {
      throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'OpenSky is cooling down after a rate limit response.', Math.max(1, Math.ceil(((cooldownUntil - current)) / 1000)));
    }
    if ((activeRequests >= maxConcurrent) || (current < nextRequestAt)) {
      throw new ApiError(429, 'SERVER_RATE_LIMITED', 'Flight requests are temporarily throttled. Please retry shortly.', Math.max(1, Math.ceil(((nextRequestAt - current)) / 1000)));
    }
    activeRequests += 1;
    nextRequestAt = current + minRequestIntervalMs;
    try {
      const bearer = await accessToken();
      // Another concurrent request (including OAuth) may have triggered a cooldown.
      if (now() < cooldownUntil) {
        throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'OpenSky is cooling down after a rate limit response.', Math.max(1, Math.ceil(((cooldownUntil - now())) / 1000)));
      }
      return await operation(bearer);
    } catch (error) {
      const safeError = error instanceof ApiError ? error : new ApiError(
        (error?.name === 'TimeoutError') || (error?.name === 'AbortError') ? 504 : 502,
        (error?.name === 'TimeoutError') || (error?.name === 'AbortError') ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
        (error?.name === 'TimeoutError') || (error?.name === 'AbortError') ? 'OpenSky request timed out. Please retry shortly.' : 'Unable to retrieve flight data from OpenSky. Please retry shortly.',
        15,
      );
      // Never log fetch errors or response bodies: they can contain credentials.
      logger.warn?.(`[OpenSky] ${safeError.code}: ${safeError.message}`);
      throw safeError;
    } finally {
      activeRequests -= 1;
    }
  }

  function loadFlights(params) {
    return withUpstream(async (bearer) => {
      const url = new URL(STATES_URL);
      Array.from(Object.entries(params)).forEach(([name, value]) => {
        url.searchParams
          .set(name, String(value));
      });
      const data = await fetchJson(url, { headers: { Accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) } });
      if (!data || !((data.states === null) || Array.isArray(data.states))) {
        throw new ApiError(502, 'INVALID_UPSTREAM_RESPONSE', 'OpenSky returned an invalid flight data response.', 15);
      }
      const referenceTime = now() / 1000;
      validateSnapshot(data.time, referenceTime);
      const normalized = normalizeStates(data.states, referenceTime);
      const flightsValue = params.icao24 ? normalized.filter((flight) => flight.icao24
        .toLowerCase() === params.icao24) : normalized;
      return { flights: flightsValue, time: data.time, source: 'OpenSky Network' };
    });
  }

  async function memoHistory(cacheValue, key, busyMessage, load) {
    let entry = cacheValue.get(key);
    if (entry) {
      cacheValue.delete(key);
      cacheValue.set(key, entry);
      if (entry.data && ((now() - entry.savedAt) < HISTORY_TTL)) {
        return {
          ...entry.data,
          cached: true,
        };
      }
      if (entry.inflight) return entry.inflight;
    } else {
      if (cacheValue.size >= 100) {
        const oldest = [...cacheValue].find(([, value]) => !value.inflight);
        if (!oldest) throw new ApiError(503, 'SERVER_BUSY', busyMessage, 1);
        cacheValue.delete(oldest[0]);
      }
      entry = {};
      cacheValue.set(key, entry);
    }
    entry.inflight = withUpstream(async (bearer) => {
      entry.data = await load(bearer);
      entry.savedAt = now();
      return { ...entry.data, cached: false };
    }).catch((error) => {
      cacheValue.delete(key);
      throw error;
    }).finally(() => { entry.inflight = undefined; });
    return entry.inflight;
  }

  async function history(icao24) {
    return memoHistory(historyCache, icao24, 'History cache is busy. Please retry shortly.', async (bearer) => {
      const end = Math.floor(now() / 1000);
      const begin = end - (48 * 60 * 60);
      const url = new URL(HISTORY_URL);
      url.search = new URLSearchParams({
        icao24,
        begin: String(begin),
        end: String(end),
      }).toString();
      const records = await fetchJson(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${bearer}` } }, { history: true });
      if (!Array.isArray(records)) throw new ApiError(502, 'INVALID_UPSTREAM_RESPONSE', 'OpenSky returned an invalid flight history response.', 15);
      const flightsValue = normalizeHistory(records, icao24);
      return {
        flights: flightsValue,
        source: 'OpenSky Network',
        begin,
        end,
        message: `${flightsValue.length ? '' : 'No recent flights were reported for this aircraft in the requested 48-hour interval. '}${HISTORY_MESSAGE}`,
      };
    });
  }

  async function airportHistory(airport, direction, date, begin, end) {
    const key = `${airport.icao}:${direction}:${date}`;
    return memoHistory(airportHistoryCache, key, 'Airport history cache is busy. Please retry shortly.', async (bearer) => {
      const url = new URL(`https://opensky-network.org/api/flights/${direction === 'arrivals' ? 'arrival' : 'departure'}`);
      url.search = new URLSearchParams({
        airport: airport.icao,
        begin: String(begin),
        end: String(end),
      }).toString();
      const records = await fetchJson(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${bearer}` } }, { history: true });
      if (!Array.isArray(records)) throw new ApiError(502, 'INVALID_UPSTREAM_RESPONSE', 'OpenSky returned an invalid airport history response.', 15);
      const code = (value) => ((typeof value === 'string') && /^[a-z0-9]{4}$/i.test(value.trim()) ? value.trim().toUpperCase() : null);
      const flightsValue = records.flatMap((record) => {
        if (!record || (typeof record !== 'object') || Array.isArray(record)
          || (typeof record.icao24 !== 'string') || !/^[a-f0-9]{6}$/i.test(record.icao24)
          || !Number.isSafeInteger(record.firstSeen) || (record.firstSeen < 0)
          || !Number.isSafeInteger(record.lastSeen) || (record.lastSeen < record.firstSeen)
          || (record.lastSeen > (now() / 1000))) return [];
        const departureAirport = code(record.estDepartureAirport);
        const arrivalAirport = code(record.estArrivalAirport);
        const observedTime = direction === 'arrivals' ? record.lastSeen : record.firstSeen;
        if (((direction === 'arrivals' ? arrivalAirport : departureAirport) !== airport.icao)
          || (observedTime < begin) || (observedTime >= end)) return [];
        return [{
          icao24: record.icao24.toLowerCase(),
          callsign: typeof record.callsign === 'string' ? record.callsign.trim() : '',
          departureAirport,
          arrivalAirport,
          departureTime: record.firstSeen,
          arrivalTime: record.lastSeen,
        }];
      }).sort((a, b) => (direction === 'arrivals' ? b.arrivalTime - a.arrivalTime : b.departureTime - a.departureTime));
      return {
        airport, direction, date, begin, end, flights: flightsValue, source: 'OpenSky Network', historical: true, message: AIRPORT_HISTORY_MESSAGE,
      };
    });
  }

  function freshFlightCopy(data, params) {
    const referenceTime = now() / 1000;
    validateSnapshot(data.time, referenceTime);
    return {
      ...data,
      flights: data.flights.filter((flight) => isFreshTimestamp(flight.lastPosition, referenceTime)
        && isFreshTimestamp(flight.lastContact, referenceTime)
        && ((!params || (params.icao24
          ? flight.icao24.toLowerCase() === params.icao24
          : (flight.latitude >= params.lamin) && (flight.latitude <= params.lamax)
            && (flight.longitude >= params.lomin) && (flight.longitude <= params.lomax))))),
      cached: true,
      stale: false,
    };
  }

  const containsBbox = (outer, inner) => (outer.lamin <= inner.lamin) && (outer
    .lamax >= inner.lamax)
    && (outer.lomin <= inner.lomin) && (outer.lomax >= inner.lomax);

  async function flights(params) {
    const key = params.icao24 ? `icao24:${params.icao24}` : `bbox:${Object.values(params).join(',')}`;
    let entry = cache.get(key);
    if (entry) {
      cache.delete(key);
      cache.set(key, entry);
      if (entry.data && ((now() - entry.savedAt) < REFRESH_INTERVAL)) {
        return freshFlightCopy(entry.data);
      }
      if (entry.inflight) return entry.inflight;
    }
    // Reuse the original area entry, never a filtered copy with a renewed TTL.
    const reusable = [...cache].find(([areaKey, area]) => {
      if (areaKey === key || !area.params || area.params.icao24) return false;
      if (!params.icao24 && !containsBbox(area.params, params)) return false;
      if (!area.data || now() - area.savedAt >= REFRESH_INTERVAL
        || !isFreshTimestamp(area.data.time, now() / 1000)) return false;
      return !params.icao24 || freshFlightCopy(area.data, params).flights.length > 0;
    });
    if (reusable) {
      const [areaKey, area] = reusable;
      const result = freshFlightCopy(area.data, params);
      cache.delete(areaKey);
      cache.set(areaKey, area);
      return result;
    }
    if (!params.icao24) {
      const area = [...cache.values()].find((candidate) => candidate.inflight
        && candidate.params && !candidate.params.icao24 && containsBbox(candidate.params, params));
      if (area) return freshFlightCopy(await area.inflight, params);
    }
    if (!entry) {
      if (cache.size >= 100) {
        const oldest = [...cache].find(([, value]) => !value.inflight);
        if (!oldest) throw new ApiError(503, 'SERVER_BUSY', 'Flight cache is busy. Please retry shortly.', 1);
        cache.delete(oldest[0]);
      }
      entry = { params };
      cache.set(key, entry);
    }
    entry.inflight = (async () => {
      try {
        entry.data = await loadFlights(params);
        entry.savedAt = now();
        return { ...entry.data, cached: false, stale: false };
      } catch (error) {
        cache.delete(key);
        throw error;
      } finally {
        entry.inflight = undefined;
      }
    })();
    return entry.inflight;
  }

  return {
    flights, history, airportHistory, authenticated,
  };
}
