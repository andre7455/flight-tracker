import { readFile } from 'node:fs/promises';

const DEFAULT_DATA_PATH = new URL('../../data/airports.json', import.meta.url);
const TYPES = new Set(['large_airport', 'medium_airport']);
const ICAO = /^[A-Z]{4}$/;
const EARTH_RADIUS_METRES = 6371000;
const NEARBY_METRES = 5000;
const RADIANS_PER_DEGREE = Math.PI / 180;

function unavailable() {
  return Object.assign(new Error('The airport catalog is temporarily unavailable.'), {
    status: 503, code: 'AIRPORTS_UNAVAILABLE',
  });
}

export function compareAirports(a, b) {
  return (Number(b.type === 'large_airport') - Number(a.type === 'large_airport'))
    || ((() => { if (a.name < b.name) return -1; return a.name > b.name ? 1 : 0; })())
    || ((() => { if (a.icao < b.icao) return -1; return a.icao > b.icao ? 1 : 0; })());
}

function validate(body) {
  if (!body || (body.source !== 'OurAirports') || (typeof body.updatedAt !== 'string')
    || !Number.isFinite(Date.parse(body.updatedAt)) || !Array.isArray(body
    .airports)) throw unavailable();
  const seen = new Set();
  const airports = body.airports.map((airport) => {
    if (!airport || !ICAO.test(airport.icao) || seen.has(airport.icao)
      || !TYPES.has(airport.type) || (typeof airport.name !== 'string') || !airport.name.trim()
      || !Number.isFinite(airport.latitude) || (Math.abs(airport.latitude) > 90)
      || !Number.isFinite(airport.longitude) || (Math.abs(airport.longitude) > 180)
      || (typeof airport.country !== 'string') || (typeof airport.municipality !== 'string')
      || (((airport.iata !== null) && (typeof airport.iata !== 'string')))
      || (typeof airport.scheduledService !== 'boolean')) throw unavailable();
    seen.add(airport.icao);
    const {
      icao, iata, name, latitude, longitude, country, municipality, type, scheduledService,
    } = airport;
    return {
      icao, iata, name, latitude, longitude, country, municipality, type, scheduledService,
    };
  }).sort(compareAirports);
  return { airports, updatedAt: body.updatedAt, byIcao: new Map(airports.map((a) => [a.icao, a])) };
}

/** @param {{ dataPath?: string | URL }} [options] */
export function createAirportCatalog({ dataPath = DEFAULT_DATA_PATH } = {}) {
  let pending;
  function load() {
    // Cache the promise too: concurrent callers share one read, including failures.
    pending ??= readFile(dataPath, 'utf8').then((text) => validate(JSON.parse(text))).catch(() => { throw unavailable(); });
    return pending;
  }
  return {
    /**
     * @param {unknown} [latitude]
     * @param {unknown} [longitude]
     */
    async isNearby(latitude, longitude) {
      if ((typeof latitude !== 'number') || !Number.isFinite(latitude)
        || (Math.abs(latitude) > 90) || (typeof longitude !== 'number')
        || !Number.isFinite(longitude) || (Math.abs(longitude) > 180)) return false;
      const data = await load();
      const latitudeRadians = latitude * RADIANS_PER_DEGREE;
      return data.airports.some((airport) => {
        const airportLatitudeRadians = airport.latitude * RADIANS_PER_DEGREE;
        const latitudeDelta = (airport.latitude - latitude) * RADIANS_PER_DEGREE;
        const longitudeDelta = (airport.longitude - longitude) * RADIANS_PER_DEGREE;
        const haversine = Math.sin(latitudeDelta / 2) ** 2
          + Math.cos(latitudeRadians) * Math.cos(airportLatitudeRadians)
          * Math.sin(longitudeDelta / 2) ** 2;
        const distance = 2 * EARTH_RADIUS_METRES
          * Math.asin(Math.sqrt(Math.max(0, Math.min(1, haversine))));
        return distance <= NEARBY_METRES;
      });
    },
    async list(bbox, { zoom = 5, query = '', limit = 250 } = {}) {
      const data = await load();
      const search = String(query).trim().toLowerCase();
      const cap = Number.isFinite(limit) ? Math.max(0, Math.min(500, Math.floor(limit))) : 250;
      const matches = data.airports.filter((a) => (a.latitude >= bbox.lamin)
&& (a.latitude <= bbox.lamax)
        && (a.longitude >= bbox.lomin) && (a.longitude <= bbox.lomax)
        && ((search || (zoom >= 6) || (a.type === 'large_airport')))
        && ((!search || [a.icao, a.iata, a.name, a.municipality, a.country]
          .some((value) => value?.toLowerCase().includes(search)))));
      return {
        airports: matches.slice(0, cap).map((a) => ({ ...a })),
        total: matches.length,
        truncated: matches.length > cap,
        source: 'OurAirports',
        updatedAt: data.updatedAt,
      };
    },
    async get(icao) {
      const data = await load();
      const airport = typeof icao === 'string' ? data.byIcao.get(icao.trim().toUpperCase()) : null;
      return airport ? { ...airport } : null;
    },
  };
}
