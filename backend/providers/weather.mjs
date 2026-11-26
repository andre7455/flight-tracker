import { ApiError } from '../lib/api-error.mjs';

const SOURCE = 'NOAA Aviation Weather Center';
const SOURCE_URL = 'https://aviationweather.gov/';
const MAX_AGE = 5400;
const TTL = 300_000;
const MESSAGE = 'Latest reported METAR observation; not instantaneous conditions or a forecast. For exploration only, not operational weather guidance.';
const NO_REPORT = 'No current METAR report is available for this airport.';

export class WeatherError extends ApiError {}

const bounded = (value, min, max) => ((typeof value === 'number') && Number.isFinite(value) && (value >= min) && (value <= max) ? value : null);
const text = (value, max) => ((typeof value === 'string') && value.trim() && (value.length <= max) ? value.trim() : null);
const invalid = () => new WeatherError(502, 'WEATHER_INVALID_RESPONSE', 'The weather provider returned an invalid METAR report.', 60);

function validateAge(observedAt, current) {
  if (observedAt <= (current - MAX_AGE)) {
    throw new WeatherError(503, 'WEATHER_STALE', 'The latest METAR observation is at least 90 minutes old. No current observation is available.', 60);
  }
  if (observedAt > (current + 300)) {
    throw new WeatherError(503, 'WEATHER_FUTURE', 'The METAR observation timestamp is more than 5 minutes in the future.', 60);
  }
}

function normalize(records, station, current) {
  if (!Array.isArray(records) || records.some((record) => !record || (typeof record !== 'object') || Array.isArray(record) || (typeof record.icaoId !== 'string') || (record.icaoId.length !== 4) || !/^[A-Z]{4}$/.test(record.icaoId))) throw invalid();
  const matching = records.filter((record) => record.icaoId === station);
  if (!matching.length) return null;
  if (matching.some((record) => !Number.isSafeInteger(record.obsTime)
|| (record.obsTime <= 0))) throw invalid();
  const report = matching.reduce((latest, record) => (record.obsTime > latest.obsTime
    ? record : latest));
  const rawMetar = text(report.rawOb, 2048);
  if (!rawMetar) throw invalid();
  validateAge(report.obsTime, current);
  const visibility = (typeof report.visib === 'string') && /^\d+(?:\.\d+)?\+?$/.test(report.visib) ? report.visib : null;
  const visibilitySm = bounded(visibility === null ? report.visib : Number(visibility.replace(/\+$/, '')), 0, 1000);
  const clouds = Array.isArray(report.clouds) ? report.clouds.flatMap((cloud) => {
    if (!cloud || !['CLR', 'SKC', 'NSC', 'NCD', 'FEW', 'SCT', 'BKN', 'OVC', 'VV'].includes(cloud.cover)) return [];
    return [{ cover: cloud.cover, baseFt: bounded(cloud.base, 0, 100_000) }];
  }) : [];
  const ceilings = clouds.filter((cloud) => ['BKN', 'OVC', 'VV'].includes(cloud.cover) && (cloud.baseFt !== null)).map((cloud) => cloud.baseFt);
  return {
    station,
    observedAt: report.obsTime,
    temperatureC: bounded(report.temp, -100, 70),
    dewpointC: bounded(report.dewp, -100, 70),
    windDirectionDegrees: bounded(report.wdir, 0, 360),
    windVariable: report.wdir === 'VRB',
    windSpeedKt: bounded(report.wspd, 0, 300),
    windGustKt: bounded(report.wgst, 0, 300),
    visibilitySm,
    visibilityAtLeast: (visibilitySm !== null) && (visibility?.endsWith('+') === true),
    pressureHpa: bounded(report.altim, 800, 1100),
    flightCategory: ['VFR', 'MVFR', 'IFR', 'LIFR'].includes(report.fltCat) ? report.fltCat : null,
    weather: text(report.wxString, 256),
    clouds,
    ceilingFt: ceilings.length ? Math.min(...ceilings) : null,
    rawMetar,
    reportType: ['METAR', 'SPECI'].includes(report.metarType) ? report.metarType : null,
  };
}

function retrySeconds(value, current) {
  if (value && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Math.max(1, Math.ceil(Number(value)));
    return Number.isSafeInteger(current + (seconds * 1000)) ? seconds : 60;
  }
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil(((date - current)) / 1000)) : 60;
}

/** Independent admission controls: no OAuth, no queued requests, no stale fallback. */
export function createWeatherLookup({
  fetchImpl = globalThis.fetch,
  now = Date.now, timeoutMs = 8000,
} = {}) {
  const cache = new Map();
  const pending = new Map();
  let nextRequestAt = 0;
  let cooldownUntil = 0;
  let active = 0;

  async function load(airport) {
    try {
      const url = new URL('https://aviationweather.gov/api/data/metar');
      url.searchParams.set('ids', airport);
      url.searchParams.set('format', 'json');
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'WaypointFlightTracker/1.0 (airport METAR viewer)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      let records;
      if ((response.status === 204) || (response.status === 404)) {
        await response.body?.cancel().catch(() => {});
        records = [];
      } else if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 429) {
          cooldownUntil = Math.max(cooldownUntil, now() + (retrySeconds(response.headers.get('retry-after'), now()) * 1000));
          throw new WeatherError(429, 'WEATHER_RATE_LIMITED', 'The weather provider rate limit was reached. Please retry after the cooldown.', Math.max(1, Math.ceil(((cooldownUntil - now())) / 1000)));
        }
        throw new WeatherError(502, 'WEATHER_UNAVAILABLE', 'The weather provider is temporarily unavailable.', 60);
      } else {
        try { records = await response.json(); } catch (error) {
          if ((error?.name === 'TimeoutError') || (error?.name === 'AbortError')) throw error;
          throw invalid();
        }
      }
      const retrieved = now();
      const observation = normalize(records, airport, retrieved / 1000);
      const payload = {
        airport,
        source: SOURCE,
        sourceUrl: SOURCE_URL,
        available: observation !== null,
        observation,
        retrievedAt: Math.floor(retrieved / 1000),
        maxAgeSeconds: MAX_AGE,
        refreshInterval: TTL,
        cached: false,
        message: observation ? MESSAGE : NO_REPORT,
      };
      cache.set(airport, { payload, expiresAt: retrieved + (observation ? TTL : 60_000) });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return structuredClone(payload);
    } catch (error) {
      if (error instanceof WeatherError) throw error;
      const timeout = (error?.name === 'TimeoutError') || (error?.name === 'AbortError');
      throw new WeatherError(timeout ? 504 : 502, timeout ? 'WEATHER_TIMEOUT' : 'WEATHER_UNAVAILABLE', timeout ? 'The weather provider did not respond before the timeout.' : 'The weather provider is temporarily unavailable.', 60);
    } finally {
      active -= 1;
      pending.delete(airport);
    }
  }

  return async function lookup(airport) {
    if ((typeof airport !== 'string') || (airport.length !== 4) || !/^[A-Z]{4}$/.test(airport)) {
      throw new WeatherError(400, 'INVALID_AIRPORT', 'Provide exactly one uppercase four-letter ICAO airport code.');
    }
    const current = now();
    const entry = cache.get(airport);
    if (entry && (current < entry.expiresAt)) {
      if (entry.payload.observation) {
        validateAge(
          entry.payload.observation.observedAt,
          current / 1000,
        );
      }
      cache.delete(airport);
      cache.set(airport, entry);
      return structuredClone({ ...entry.payload, cached: true });
    }
    cache.delete(airport);
    if (pending.has(airport)) return pending.get(airport);
    const blockedUntil = Math.max(cooldownUntil, nextRequestAt);
    if ((current < blockedUntil) || (active >= 2)) {
      throw new WeatherError(429, 'WEATHER_RATE_LIMITED', 'Weather requests are temporarily limited. Please retry shortly.', Math.max(1, Math.ceil(((blockedUntil - current)) / 1000)));
    }
    nextRequestAt = current + 1000;
    active += 1;
    const promise = Promise.resolve().then(() => load(airport));
    pending.set(airport, promise);
    return promise;
  };
}
