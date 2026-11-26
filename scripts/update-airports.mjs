import {
  mkdir, rename, writeFile, rm,
} from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareAirports } from '../backend/providers/airports.mjs';

export const SOURCE_URL = 'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv';
const DEFAULT_OUTPUT = fileURLToPath(new URL('../data/airports.json', import.meta.url));

/** RFC 4180 fields, including escaped quotes and embedded CRLF/LF. */
export function parseCsv(input) {
  if (typeof input !== 'string') throw new TypeError('CSV must be text.');
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let started = false;
  const finishField = () => {
    row.push(field);
    field = '';
    closed = false;
    started = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          closed = true;
        }
      } else field += c;
    } else if (c === ',') {
      finishField();
    } else if (c === '\r' || c === '\n') {
      finishField();
      rows.push(row);
      row = [];
      if (c === '\r' && text[i + 1] === '\n') i += 1;
    } else {
      if (closed) throw new Error('Unexpected character after closing CSV quote.');
      if (c === '"') {
        if (started) throw new Error('Unexpected quote in unquoted CSV field.');
        quoted = true;
        started = true;
      } else {
        field += c;
        started = true;
      }
    }
  }
  if (quoted) throw new Error('Unterminated quoted CSV field.');
  if (started || closed || row.length) {
    finishField();
    rows.push(row);
  }
  return rows;
}

export function normalizeAirports(csv) {
  const [headers, ...rows] = parseCsv(csv);
  const required = ['type', 'name', 'latitude_deg', 'longitude_deg', 'iso_country', 'municipality', 'iata_code', 'scheduled_service'];
  if (!headers || new Set(headers).size !== headers.length
    || required.some((key) => !headers.includes(key))
    || !['icao_code', 'gps_code'].some((key) => headers.includes(key))) {
    throw new Error('Unexpected OurAirports CSV headers.');
  }
  const index = Object.fromEntries(headers.map((name, i) => [name, i]));
  const airports = new Map();
  rows.forEach((row) => {
    if (row.length === 1 && row[0] === '') return;
    if (row.length !== headers.length) throw new Error('Unexpected OurAirports CSV row width.');
    const get = (key) => (row[index[key]] ?? '').trim();
    const type = get('type');
    if (type !== 'large_airport' && type !== 'medium_airport') return;
    // ident may be a local identifier; only explicitly supplied ICAO/GPS codes qualify.
    const icao = [get('icao_code'), get('gps_code')]
      .map((value) => value.toUpperCase()).find((value) => /^[A-Z]{4}$/.test(value));
    const latitudeText = get('latitude_deg');
    const longitudeText = get('longitude_deg');
    const latitude = Number(latitudeText);
    const longitude = Number(longitudeText);
    const name = get('name');
    if (!icao || !name || !latitudeText || !longitudeText || !Number.isFinite(latitude)
      || Math.abs(latitude) > 90 || !Number.isFinite(longitude)
      || Math.abs(longitude) > 180) return;
    const iata = get('iata_code').toUpperCase();
    const airport = {
      icao,
      iata: /^[A-Z]{3}$/.test(iata) ? iata : null,
      name,
      latitude,
      longitude,
      country: get('iso_country'),
      municipality: get('municipality'),
      type,
      scheduledService: get('scheduled_service') === 'yes',
    };
    const previous = airports.get(icao);
    if (!previous || compareAirports(airport, previous) < 0) airports.set(icao, airport);
  });
  return [...airports.values()].sort(compareAirports);
}

export async function updateAirports({
  outputPath = DEFAULT_OUTPUT, fetchImpl = fetch, now = () => new Date(),
} = {}) {
  const response = await fetchImpl(SOURCE_URL, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`OurAirports download failed (HTTP ${response.status}).`);
  const airports = normalizeAirports(await response.text());
  // Refuse to replace the worldwide snapshot with a partial/error response.
  if (airports.length < 1000 || new Set(airports.map((a) => a.country)).size < 100) {
    throw new Error('OurAirports download does not contain a complete worldwide catalog.');
  }
  const snapshot = {
    source: 'OurAirports', sourceUrl: SOURCE_URL, updatedAt: now().toISOString(), airports,
  };
  await mkdir(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, outputPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return snapshot;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  updateAirports().then((snapshot) => {
    const countries = new Set(snapshot.airports.map((a) => a.country)).size;
    process.stdout.write(`Saved ${snapshot.airports.length} airports across ${countries} countries (${snapshot.updatedAt}).\n`);
  }).catch((error) => {
    process.stderr.write(`Airport update failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
