import http from 'node:http';
import { log, error as logError } from 'node:console';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createAircraftLookup } from './providers/metadata.mjs';
import { createAirportCatalog } from './providers/airports.mjs';
import { createWeatherLookup, WeatherError } from './providers/weather.mjs';
import { createAtcLookup, AtcError } from './providers/atc.mjs';
import { createPhotoLookup, PhotoError } from './providers/photos.mjs';
import { createRouteLookup, createTargetLookup, TripError } from './providers/trip.mjs';
import { ApiError } from './lib/api-error.mjs';
import { createFollowedFlights, FollowedError } from './tracking/followed.mjs';
import { createAisClient, AisError } from './providers/ais.mjs';
import { createBoatService, BoatError } from './tracking/boats.mjs';
import { createBoatVoyageLookup, BoatVoyageError } from './providers/boat-voyage.mjs';
import { createFlightItineraryLookup, FlightItineraryError } from './providers/flight-itinerary.mjs';
import {
  createOpenSkyClient, parseBbox, parseFlightQuery, REFRESH_INTERVAL, MAX_DATA_AGE_SECONDS,
} from './providers/opensky.mjs';

export {
  DEFAULT_BBOX, normalizeStates, normalizeHistory, parseBbox, parseRetryAfter,
} from './providers/opensky.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DAY_SECONDS = 86_400;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function json(res, status, body, retryAfter) {
  if (res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
  });
  res.end(data);
}

/** @param {ConstructorParameters<typeof ApiError>} fallback */
async function withProvider(operation, ErrorType, ...fallback) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ErrorType) {
      throw new ApiError(error.status, error.code, error.message, ErrorType === AtcError
        ? undefined : error.retryAfter);
    }
    throw new ApiError(...fallback);
  }
}

function boundedJsonBody(req, boat = false) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    req.resume();
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', boat ? 'Use application/json for saved boat requests.' : 'Use application/json for followed flight requests.');
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let data;
    let end;
    let failed;
    const cleanup = () => {
      req.off('data', data);
      req.off('end', end);
      req.off('error', failed);
      req.off('aborted', failed);
    };
    failed = () => {
      cleanup();
      reject(new ApiError(400, 'INVALID_INPUT', 'Unable to read the JSON request body.'));
    };
    data = (chunk) => {
      size += chunk.length;
      if (size > 2048) {
        cleanup();
        req.resume();
        reject(new ApiError(413, 'BODY_TOO_LARGE', 'JSON request body must not exceed 2048 bytes.'));
      } else chunks.push(chunk);
    };
    end = () => {
      cleanup();
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (boat) {
          if (!input || (typeof input !== 'object') || Array.isArray(input)
            || Object.keys(input).some((key) => !['mmsi', 'label'].includes(key))
            || (typeof input.mmsi !== 'string') || !/^\d{9}$/.test(input.mmsi)
            || ((Object.hasOwn(input, 'label') && (((typeof input.label !== 'string')
              || !input.label.trim() || (input.label.length > 120) || /[\p{Cc}]/u.test(input.label)))))) throw new Error();
          resolve({ mmsi: input.mmsi, ...(Object.hasOwn(input, 'label') ? { label: input.label } : {}) });
          return;
        }
        if (!input || (typeof input !== 'object') || Array.isArray(input)
          || Object.keys(input).some((key) => !['kind', 'value', 'label'].includes(key))
          || (typeof input.kind !== 'string') || (typeof input.value !== 'string')
          || ((Object.hasOwn(input, 'label') && (typeof input.label !== 'string')))) throw new Error();
        resolve({ kind: input.kind, value: input.value, ...(Object.hasOwn(input, 'label') ? { label: input.label } : {}) });
      } catch {
        reject(new ApiError(400, 'INVALID_INPUT', boat ? 'Provide a JSON object containing a nine-digit mmsi and an optional label of 1–120 characters only.' : 'Provide a JSON object containing kind, value and an optional label only.'));
      }
    };
    req.on('data', data);
    req.on('end', end);
    req.on('error', failed);
    req.on('aborted', failed);
  });
}

function checkMutationOrigin(req) {
  if (req.headers.origin === undefined) return;
  try {
    const origin = new URL(req.headers.origin);
    if (!['http:', 'https:'].includes(origin.protocol) || (origin.host !== req.headers.host)) throw new Error();
  } catch {
    throw new ApiError(403, 'FORBIDDEN', 'Cross-origin mutations are not allowed.');
  }
}

/**
 * Provider clients and their in-memory caches are isolated to each server instance.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {boolean} [options.serveStatic]
 * @param {string} [options.publicDir]
 * @param {string} [options.leafletDir]
 * @param {string} [options.airportDataPath]
 * @param {string} [options.atcDataPath]
 * @param {string} [options.followedDataPath]
 * @param {ReturnType<typeof createFollowedFlights>} [options.followedService]
 * @param {string} [options.aisApiKey]
 * @param {string} [options.boatDataPath]
 * @param {ReturnType<typeof createBoatService>} [options.boatService]
 * @param {string} [options.clientId]
 * @param {string} [options.clientSecret]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.minRequestIntervalMs]
 * @param {number} [options.maxConcurrent]
 * @param {Console} [options.logger]
 */
export function createServer({
  fetchImpl = globalThis.fetch,
  serveStatic = process.env.SERVE_STATIC !== 'false',
  publicDir = path.join(ROOT, 'public'),
  leafletDir = path.join(ROOT, 'node_modules/leaflet/dist'),
  airportDataPath,
  atcDataPath,
  followedDataPath = process.env.FOLLOWED_DATA_PATH,
  followedService,
  aisApiKey = process.env.AISSTREAM_API_KEY,
  boatDataPath = process.env.BOAT_DATA_PATH,
  boatService,
  clientId = process.env.OPENSKY_CLIENT_ID,
  clientSecret = process.env.OPENSKY_CLIENT_SECRET,
  now = Date.now,
  timeoutMs = 10_000,
  minRequestIntervalMs = 1_000,
  maxConcurrent = 2,
  logger = console,
} = {}) {
  const {
    flights, history, airportHistory, authenticated,
  } = createOpenSkyClient({
    fetchImpl, clientId, clientSecret, now, timeoutMs, minRequestIntervalMs, maxConcurrent, logger,
  });
  const lookupOptions = { fetchImpl, now, timeoutMs: Math.min(timeoutMs, 8000) };
  const lookupAircraft = createAircraftLookup(lookupOptions);
  const airportCatalog = createAirportCatalog({ dataPath: airportDataPath });
  const lookupAtc = createAtcLookup({ dataPath: atcDataPath });
  const lookupWeather = createWeatherLookup(lookupOptions);
  const lookupPhoto = createPhotoLookup(lookupOptions);
  const lookupBoatVoyage = createBoatVoyageLookup(lookupOptions);
  const lookupRoute = createRouteLookup(lookupOptions);
  const lookupFlightItinerary = createFlightItineraryLookup({
    ...lookupOptions, resolveFlight: lookupRoute,
  });
  const lookupTarget = createTargetLookup({ ...lookupOptions, airportCatalog });
  const logFollowedFailure = () => {
    try { logger?.error?.('[server] Followed flight lifecycle/storage failure.'); } catch { /* Cleanup must continue if logging fails. */ }
  };
  const followedFlights = followedService ?? createFollowedFlights({
    lookupTarget,
    airportCatalog,
    now,
    dataPath: followedDataPath,
    logger: { error: logFollowedFailure },
  });

  const logBoatFailure = () => {
    try { logger?.error?.('[server] Boat lifecycle/storage failure.'); } catch { /* Cleanup must continue if logging fails. */ }
  };
  const ais = boatService ? null : createAisClient({ apiKey: aisApiKey, now, logger });
  const boats = boatService ?? createBoatService({
    ais, now, dataPath: boatDataPath, logger: { error: logBoatFailure },
  });
  const boatsConfigured = ais ? ais.status().configured : (typeof aisApiKey === 'string') && Boolean(aisApiKey.trim());

  async function withAirportCatalog(operation) {
    try {
      return await operation();
    } catch (error) {
      if ((error?.status === 503) && (error?.code === 'AIRPORTS_UNAVAILABLE')) {
        throw new ApiError(503, 'AIRPORTS_UNAVAILABLE', 'The airport catalog is temporarily unavailable.');
      }
      throw error;
    }
  }

  async function serveStaticFile(req, res, pathname) {
    const vendor = pathname.startsWith('/vendor/leaflet/');
    const root = vendor ? leafletDir : publicDir;
    const relative = vendor ? pathname.slice('/vendor/leaflet/'.length) : pathname.slice(1) || 'index.html';
    let handle;
    try {
      const [realRoot, realFile] = await Promise.all([realpath(root),
        realpath(path.resolve(root, relative))]);
      const inside = path.relative(realRoot, realFile);
      if (inside.startsWith(`..${path.sep}`) || (inside === '..') || path.isAbsolute(inside)) {
        throw new ApiError(403, 'FORBIDDEN', 'Access denied.');
      }
      handle = await open(realFile, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) throw new ApiError(404, 'NOT_FOUND', 'File not found.');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(realFile).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else await pipeline(handle.createReadStream({ autoClose: false }), res);
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new ApiError(404, 'NOT_FOUND', 'File not found.');
      if (['EACCES', 'EPERM'].includes(error.code)) throw new ApiError(403, 'FORBIDDEN', 'Access denied.');
      throw error;
    } finally {
      await handle?.close();
    }
  }

  const server = Object.assign(http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (!req.url || (req.url.length > 8192)) throw new ApiError(414, 'URI_TOO_LONG', 'Request URL is too long.');
      let pathname;
      try { pathname = decodeURIComponent(req.url.split('?')[0]); } catch { throw new ApiError(400, 'INVALID_PATH', 'Invalid URL encoding.'); }
      // Inspect the raw decoded path before URL parsing can collapse dot segments.
      if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some((part) => part.startsWith('.'))) {
        throw new ApiError(403, 'FORBIDDEN', 'Access denied.');
      }
      const api = pathname.startsWith('/api/');
      if (!api && !serveStatic) throw new ApiError(404, 'NOT_FOUND', 'File not found.');
      const followedCollection = pathname === '/api/followed';
      const followedItem = pathname.startsWith('/api/followed/');
      const boatCollection = pathname === '/api/boat-follows';
      const boatItem = pathname.startsWith('/api/boat-follows/');
      const boatViewer = pathname.startsWith('/api/boats/viewers/');
      const allowed = (() => { if (followedCollection || boatCollection) return ['GET', 'POST']; return (() => { if (followedItem || boatItem) return ['GET', 'DELETE']; return (() => { if (boatViewer) return ['DELETE']; return api ? ['GET'] : ['GET', 'HEAD']; })(); })(); })();
      if (!allowed.includes(req.method)) {
        res.setHeader('Allow', allowed.join(', '));
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
      }
      if (pathname === '/api/flight-itinerary') {
        const params = new URL(req.url, 'http://localhost').searchParams;
        if (([...params].length !== 2) || (params.getAll('flight').length !== 1) || (params.getAll('date').length !== 1)) {
          throw new ApiError(400, 'INVALID_INPUT', 'Provide one flight number and one date only.');
        }
        return json(res, 200, await withProvider(
          () => lookupFlightItinerary({ flight: params.get('flight'), date: params.get('date') }),
          FlightItineraryError,
          502,
          'FLIGHT_ITINERARY_UNAVAILABLE',
          'Public flight itinerary information is unavailable.',
        ));
      }
      if (pathname === '/api/boat-voyage') {
        const params = [...new URL(req.url, 'http://localhost').searchParams];
        if ((params.length !== 1) || (params[0][0] !== 'mmsi')) throw new ApiError(400, 'INVALID_INPUT', 'Provide one mmsi parameter only.');
        return json(res, 200, await withProvider(
          () => lookupBoatVoyage(params[0][1]),
          BoatVoyageError,
          502,
          'BOAT_VOYAGE_UNAVAILABLE',
          'Public boat voyage information is unavailable.',
        ));
      }
      if (followedCollection || followedItem) {
        const params = [...new URL(req.url, 'http://localhost').searchParams];
        const includeTrails = followedCollection && (req.method === 'GET')
          && (params.length === 1) && (params[0][0] === 'trails') && (params[0][1] === '1');
        if (params.length && !includeTrails) {
          throw new ApiError(400, 'INVALID_INPUT', 'Only collection GET accepts a single trails=1 query parameter.');
        }
        const id = followedItem ? pathname.slice('/api/followed/'.length) : null;
        if (followedItem && !/^[a-f0-9-]{36}$/.test(id)) {
          throw new ApiError(400, 'INVALID_INPUT', 'Provide a valid followed flight identifier.');
        }
        if (req.method !== 'GET') checkMutationOrigin(req);
        try {
          if (req.method === 'POST') return json(res, 201, await followedFlights.add(await boundedJsonBody(req)));
          if (req.method === 'DELETE') {
            await followedFlights.remove(id);
            return json(res, 200, { removed: true });
          }
          return json(res, 200, await (followedCollection
            ? followedFlights.list({ includeTrails }) : followedFlights.get(id)));
        } catch (error) {
          if (error instanceof FollowedError) {
            throw new ApiError(
              error.status,
              error.code,
              error.message,
              error.retryAfter,
            );
          }
          throw error;
        }
      }
      if (boatCollection || boatItem || boatViewer || (pathname === '/api/boats')) {
        const params = new URL(req.url, 'http://localhost').searchParams;
        try {
          if (pathname === '/api/boats') {
            const keys = ['viewer', 'mmsi', 'lamin', 'lamax', 'lomin', 'lomax', 'q'];
            if ([...params.keys()].some((key) => !keys.includes(key)
|| (params.getAll(key).length !== 1))) {
              throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Unknown or duplicate boat query parameters.');
            }
            const viewer = params.get('viewer');
            if (!/^[A-Za-z0-9_-]{8,80}$/.test(viewer || '')) throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Provide a safe viewer ID of 8–80 characters.');
            const hasBbox = ['lamin', 'lamax', 'lomin', 'lomax'].some((key) => params.has(key));
            const hasMmsi = params.has('mmsi');
            if (hasBbox === hasMmsi) throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Choose exactly one area or MMSI.');
            if (hasMmsi && !/^\d{9}$/.test(params.get('mmsi'))) throw new ApiError(400, 'BOAT_INVALID_INPUT', 'MMSI must be a nine-digit string.');
            const q = params.get('q');
            if ((q !== null) && (((q.length > 100) || /[\p{Cc}]/u.test(q)))) throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Search text must be at most 100 characters without controls.');
            return json(res, 200, await boats.browse({
              viewer,
              ...(hasMmsi ? { mmsi: params.get('mmsi') } : { bbox: parseBbox(params) }),
              ...(q !== null ? { q } : {}),
            }));
          }
          if ([...params].length) throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Saved boat and viewer routes do not accept query parameters.');
          const id = (() => { if (boatViewer) return pathname.slice('/api/boats/viewers/'.length); return boatItem ? pathname.slice('/api/boat-follows/'.length) : null; })();
          if (((boatViewer && !/^[A-Za-z0-9_-]{8,80}$/.test(id))) || ((boatItem && !/^\d{9}$/.test(id)))) {
            throw new ApiError(400, 'BOAT_INVALID_INPUT', 'Provide a valid boat or viewer identifier.');
          }
          if (req.method !== 'GET') checkMutationOrigin(req);
          if (req.method === 'POST') return json(res, 201, await boats.add(await boundedJsonBody(req, true)));
          if (req.method === 'DELETE') {
            await (boatViewer ? boats.dropViewer(id) : boats.remove(id));
            return json(res, 200, { removed: true });
          }
          return json(res, 200, await (boatCollection ? boats.list() : boats.get(id)));
        } catch (error) {
          if ((error instanceof BoatError) || (
            error instanceof AisError)) {
            throw new ApiError(
              error.status,
              error.code,
              error.message,
              error.retryAfter,
            );
          }

          throw error;
        }
      }
      if (pathname === '/api/health') return json(res, 200, { status: 'ok' });
      if (pathname === '/api/config') {
        return json(res, 200, {
          refreshInterval: REFRESH_INTERVAL,
          maxDataAgeSeconds: MAX_DATA_AGE_SECONDS,
          provider: 'OpenSky Network',
          personalTrackingDefault: true,
          followedFlightsEnabled: true,
          authenticated,
          historyEnabled: authenticated,
          airportHistoryEnabled: authenticated,
          boats: {
            configured: boatsConfigured, provider: 'AISStream', maxDataAgeSeconds: 180, targetLimit: 200,
          },
        });
      }
      const params = api ? new URL(req.url, 'http://localhost').searchParams : null;
      if (pathname === '/api/airports') {
        const bbox = parseBbox(params);
        const zooms = params.getAll('zoom');
        const queries = params.getAll('q');
        const zoom = zooms.length ? Number(zooms[0]) : 5;
        if ((zooms.length > 1) || ((zooms.length && !zooms[0].trim()))
|| !Number.isFinite(zoom) || (zoom < 2) || (zoom > 12)) {
          throw new ApiError(400, 'INVALID_ZOOM', 'Provide at most one finite zoom between 2 and 12.');
        }
        if ((queries.length > 1) || (((queries[0]?.length || 0)) > 100)) throw new ApiError(400, 'INVALID_QUERY', 'Provide at most one airport query of up to 100 characters.');
        return json(res, 200, await withAirportCatalog(() => airportCatalog.list(bbox, { zoom, query: queries[0] || '', limit: 250 })));
      }
      if ((pathname === '/api/atc') || (pathname === '/api/weather')) {
        const airports = params.getAll('airport');
        if ((airports.length !== 1) || (airports[0].length !== 4) || !/^[A-Z]{4}$/.test(airports[0])) {
          throw new ApiError(400, 'INVALID_AIRPORT', 'Provide exactly one uppercase four-letter ICAO airport code.');
        }
        const airport = await withAirportCatalog(() => airportCatalog.get(airports[0]));
        if (!airport) throw new ApiError(404, 'AIRPORT_NOT_FOUND', 'Airport not found in the airport catalog.');
        return json(res, 200, await (pathname === '/api/atc'
          ? withProvider(
            () => lookupAtc(airports[0]),
            AtcError,
            503,
            'ATC_CONFIG_UNAVAILABLE',
            'The local ATC feed configuration is temporarily unavailable.',
          )
          : withProvider(
            () => lookupWeather(airports[0]),
            WeatherError,
            502,
            'WEATHER_UNAVAILABLE',
            'The weather provider is temporarily unavailable.',
          )));
      }
      if (pathname === '/api/airport-flights') {
        const airports = params.getAll('airport');
        const directions = params.getAll('direction');
        const dates = params.getAll('date');
        if ((airports.length !== 1) || !/^[a-z0-9]{4}$/i.test(airports[0])) throw new ApiError(400, 'INVALID_AIRPORT', 'Provide exactly one four-character alphanumeric ICAO airport code.');
        if ((directions.length !== 1) || !['arrivals', 'departures'].includes(directions[0])) throw new ApiError(400, 'INVALID_DIRECTION', 'Provide exactly one direction: arrivals or departures.');
        const today = Math.floor(now() / ((DAY_SECONDS * 1000))) * DAY_SECONDS;
        const date = dates.length ? dates[0] : new Date(((today - DAY_SECONDS)) * 1000)
          .toISOString().slice(
            0,
            10,
          );
        const begin = Date.parse(`${date}T00:00:00.000Z`) / 1000;
        if ((dates.length > 1) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(begin)
          || (new Date(begin * 1000).toISOString().slice(0, 10) !== date)
          || (begin < (today - (30 * DAY_SECONDS))) || (begin >= today)) {
          throw new ApiError(400, 'INVALID_DATE', 'Date must be a valid YYYY-MM-DD within the previous 30 completed UTC days, excluding today.');
        }
        const airport = await withAirportCatalog(() => airportCatalog.get(airports[0]
          .toUpperCase()));

        if (!airport) throw new ApiError(404, 'AIRPORT_NOT_FOUND', 'Airport not found in the airport catalog.');
        if (!authenticated) throw new ApiError(503, 'AIRPORT_HISTORY_NOT_CONFIGURED', 'Airport arrival/departure history requires OpenSky API credentials configured on the server. Access depends on account permissions; these are historical completed-flight records, not a live board.');
        return json(res, 200, await airportHistory(
          airport,
          directions[0],
          date,
          begin,
          begin + DAY_SECONDS,
        ));
      }
      if (pathname === '/api/photos') {
        const addresses = params.getAll('icao24');
        if ((addresses.length !== 1) || !/^[a-f0-9]{6}$/i.test(addresses[0])) {
          throw new ApiError(400, 'INVALID_ICAO24', 'Provide exactly one icao24 aircraft address containing six hexadecimal characters.');
        }
        return json(res, 200, await withProvider(
          () => lookupPhoto(addresses[0]),
          PhotoError,
          502,
          'PHOTOS_UNAVAILABLE',
          'The photograph provider is temporarily unavailable.',
        ));
      }
      if ((pathname === '/api/route') || (pathname === '/api/target')) {
        const required = pathname === '/api/route' ? ['flight'] : ['kind', 'value'];
        if (required.some((key) => params.getAll(key).length !== 1)
|| [...params.keys()].some((key) => !required.includes(key))) {
          throw new ApiError(400, 'INVALID_INPUT', 'Provide exactly one of each required lookup parameter.');
        }
        return json(res, 200, await withProvider(
          () => (pathname === '/api/route'
            ? lookupRoute(params.get('flight'))
            : lookupTarget({ kind: params.get('kind'), value: params.get('value') })),
          TripError,
          502,
          'LOOKUP_UNAVAILABLE',
          'Flight lookup is temporarily unavailable.',
          30,
        ));
      }
      if (pathname === '/api/aircraft') {
        const addresses = params.getAll('icao24');
        const callsigns = params.getAll('callsign');
        if ((addresses.length !== 1) || (callsigns.length > 1)) throw new ApiError(400, 'INVALID_INPUT', 'Provide one icao24 and at most one callsign.');
        try {
          return json(res, 200, await lookupAircraft({
            icao24: addresses[0],
            callsign: callsigns[0],
          }));
        } catch (error) {
          throw new ApiError(error.status || 502, error.code || 'METADATA_UNAVAILABLE', error.message || 'Aircraft reference data is unavailable.', error.retryAfter);
        }
      }
      if (pathname === '/api/history') {
        if (!authenticated) throw new ApiError(503, 'HISTORY_NOT_CONFIGURED', 'Recent flight history requires OpenSky API credentials configured on the server. Access also depends on your OpenSky account permissions.');
        const values = params.getAll('icao24');
        if ((values.length !== 1) || !/^[a-f0-9]{6}$/i.test(values[0])) {
          throw new ApiError(400, 'INVALID_ICAO24', 'Provide exactly one icao24 aircraft address containing six hexadecimal characters.');
        }
        return json(res, 200, await history(values[0].toLowerCase()));
      }
      if (pathname === '/api/flights') {
        const result = await flights(parseFlightQuery(params));
        return json(res, 200, result, result.retryAfter);
      }
      if (api) throw new ApiError(404, 'NOT_FOUND', 'API endpoint not found.');
      await serveStaticFile(req, res, pathname);
    } catch (error) {
      if (res.headersSent || res.destroyed) return undefined;
      const safeError = error instanceof ApiError ? error : new ApiError(500, 'INTERNAL_ERROR', 'An internal server error occurred.');
      if (!(error instanceof ApiError)) logger.error?.('[server] Unexpected request failure.');
      json(res, safeError.status, {
        code: safeError.code,
        message: safeError.message,
        ...(safeError.retryAfter ? { retryAfter: safeError.retryAfter } : {
        }),
      }, safeError.retryAfter);
    }
    return undefined;
  }), {
    boats,
    /** @type {Promise<void>} */
    boatsStopped: Promise.resolve(),
    followedFlights,
    /** @type {Promise<void>} */
    followedFlightsStopped: Promise.resolve(),
  });
  server.on('listening', () => {
    try { Promise.resolve(boats.start()).catch(logBoatFailure); } catch { logBoatFailure(); }
    try {
      Promise.resolve(followedFlights.start()).catch(logFollowedFailure);
    } catch { logFollowedFailure(); }
  });
  server.on('close', () => {
    server.boatsStopped = Promise.resolve().then(() => boats.stop()).catch(logBoatFailure);
    server.followedFlightsStopped = Promise.resolve().then(() => followedFlights.stop())
      .catch(logFollowedFailure);
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(port) || (port < 0) || (port > 65535)) throw new Error('PORT must be an integer between 0 and 65535.');
  const server = createServer({
    followedDataPath: process.env.FOLLOWED_DATA_PATH || path.join(ROOT, '.runtime', 'followed.json'),
    boatDataPath: process.env.BOAT_DATA_PATH || path.join(ROOT, '.runtime', 'boats.json'),
  });
  server.on('error', (error) => {
    const code = 'code' in error ? error.code : undefined;
    logError(`Server failed: ${code || 'unknown error'}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    const address = server.address();
    if (address && (typeof address !== 'string')) {
      log(`Flight tracker listening on http://${host}:${address.port}`);
    }
  });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('Shutting down flight tracker.');
    const deadline = setTimeout(() => server.closeAllConnections(), 10_000);
    deadline.unref();
    server.close(async () => {
      await Promise.all([server.followedFlightsStopped, server.boatsStopped]);
      clearTimeout(deadline);
    });
    server.closeIdleConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
