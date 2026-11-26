import { createAirportCatalog } from '../providers/airports.mjs';

const defaultCatalog = createAirportCatalog();

/** Faster airborne polling requires reported altitude in metres and a nearby known airport.
 * @param {{ altitude?: number | null, latitude?: number, longitude?: number,
 *   onGround?: boolean } | null} flight
 * @param {Pick<ReturnType<typeof createAirportCatalog>, 'isNearby'>} [catalog]
 * @returns {Promise<number>}
 */
export default async function airbornePollSeconds(flight, catalog = defaultCatalog) {
  if (!flight || flight.onGround !== false || typeof flight.altitude !== 'number'
    || !Number.isFinite(flight.altitude) || flight.altitude >= 1000) return 15;
  try {
    if (!await catalog.isNearby(flight.latitude, flight.longitude)) return 15;
  } catch { return 15; }
  if (flight.altitude < 100) return 1;
  if (flight.altitude < 500) return 5;
  return 10;
}
