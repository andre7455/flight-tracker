import { ApiError } from '../lib/api-error.mjs';

const HOST = 'https://www.vesselfinder.com';
const DETAILS = /^https:\/\/www\.vesselfinder\.com\/vessels\/details\/(?:\d{7}|\d{9})$/;
const MAX_BODY = 512 * 1024;
const REFERENCE_MESSAGE = 'Public voyage reference only: ETA is estimated, not an actual arrival; last port is not a confirmed voyage origin. Dates retain source display and may omit year or timezone.';

export class BoatVoyageError extends ApiError {
  name = 'BoatVoyageError';
}
const invalid = () => new BoatVoyageError(502, 'INVALID_BOAT_VOYAGE_RESPONSE', 'VesselFinder returned an unrecognized page or mismatched vessel identity.');
const unavailable = () => new BoatVoyageError(502, 'BOAT_VOYAGE_UNAVAILABLE', 'VesselFinder voyage lookup is temporarily unavailable.');
const limited = (seconds) => new BoatVoyageError(429, 'BOAT_VOYAGE_RATE_LIMITED', 'Voyage lookup is temporarily rate limited. Please retry later.', seconds);

function decode(value) {
  const entities = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (original, entity) => {
    if (entity[0] !== '#') return entities[entity.toLowerCase()];
    const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return (n > 0) && (n <= 0x10ffff) && !((n >= 0xd800) && (n <= 0xdfff))
      ? String.fromCodePoint(n) : original;
  });
}
function text(html) {
  // Strip markup before decoding: encoded angle brackets are plain source text, not HTML.
  const value = decode(html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '').replace(/<[^>]*>/g, ' '))
    .replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return !value || /^(?:-|–|—|n\/a|unknown|not available)$/i.test(value) ? null : value;
}
function attribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'));
  return match ? decode(match[2]) : null;
}

function identity(html, mmsi) {
  const tags = [...html.matchAll(/<div\b[^>]*>/gi)].filter(([tag]) => attribute(tag, 'id') === 'djson');
  if (tags.length !== 1) throw invalid();
  const json = attribute(tags[0][0], 'data-json');
  if (!json) throw invalid();
  // djson is a flat JSON object. Validate its syntax but only deserialize identity
  // and report age. In particular, never deserialize any coordinate values.
  const string = '"(?:[^"\\\\\\x00-\\x1f]|\\\\(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))*"';
  const primitive = `(?:${string}|-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|true|false|null)`;
  const grammar = new RegExp(`^\\s*\\{\\s*(?:${string}\\s*:\\s*${primitive}(?:\\s*,\\s*${string}\\s*:\\s*${primitive})*)?\\s*\\}\\s*$`);
  if (!grammar.test(json)) throw invalid();
  const pairs = new RegExp(`(${string})\\s*:\\s*(${primitive})`, 'g');
  const selected = {};
  const keys = new Set();
  Array.from(json.matchAll(pairs)).forEach((match) => {
    const key = JSON.parse(match[1]);
    if (keys.has(key)) throw invalid();
    keys.add(key);
    if ((key === 'mmsi') || (key === 'lrpd')) selected[key] = JSON.parse(match[2]);
  });
  if ((String(selected.mmsi) !== mmsi) || !['string', 'number'].includes(typeof selected.mmsi)) throw invalid();
  if ((selected.lrpd != null) && (typeof selected.lrpd !== 'string')) throw invalid();
  return selected.lrpd == null ? null : text(selected.lrpd.replace(/</g, '&lt;'));
}

function parse(html, mmsi) {
  const positionReceived = identity(html, mmsi);
  const blocks = {};
  // Only these two semantic blocks are eligible for voyage extraction.
  Array.from(['Destination', 'Last Port']).forEach((label) => {
    const marker = new RegExp(`<div\\b[^>]*class=["'][^"']*\\bvilabel\\b[^"']*["'][^>]*>\\s*${label}\\s*</div>`, 'gi');
    const matches = [...html.matchAll(marker)];
    if (matches.length !== 1) throw invalid();
    const start = matches[0].index + matches[0][0].length;
    const rest = html.slice(start, start + 4096);
    // The port row ends at the first enclosing div after its _value div.
    const end = rest.search(/<\/div>\s*<\/div>/i);
    if (end < 0) throw invalid();
    blocks[label] = rest.slice(0, end + 6);
  });
  const port = (block) => {
    const anchor = block.match(/<a\b[^>]*href=["']\/ports\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/i);
    return anchor ? text(anchor[1]) : null;
  };
  const date = (block, prefix) => {
    const value = block.match(new RegExp(`\\b${prefix}:\\s*([^<]*)(?:<|$)`, 'i'));
    return value ? text(value[1]) : null;
  };
  const voyage = {
    destination: port(blocks.Destination),
    estimatedArrival: date(blocks.Destination, 'ETA'),
    lastPort: port(blocks['Last Port']),
    lastDeparture: date(blocks['Last Port'], 'ATD'),
    lastArrival: date(blocks['Last Port'], 'ATA'),
    positionReceived,
  };
  return Object.entries(voyage).some(([key, value]) => (key !== 'positionReceived') && (value !== null)) ? voyage : null;
}

async function boundedBody(response, signal) {
  const length = response.headers.get('content-length');
  if (length && /^\d+$/.test(length) && (Number(length) > MAX_BODY)) {
    response.body?.cancel().catch(() => {});
    throw invalid();
  }
  if (!response.body?.getReader) throw invalid();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0; let
    html = '';
  try {
    const readChunk = async () => {
      const { done, value } = await reader.read();
      if (signal.aborted) throw unavailable();
      if (done) return;
      size += value.byteLength;
      if (size > MAX_BODY) throw invalid();
      html += decoder.decode(value, { stream: true });
      await readChunk();
    };
    await readChunk();
    return html + decoder.decode();
  } finally {
    reader.cancel().catch(() => {});
  }
}
function retrySeconds(value, current) {
  if ((typeof value !== 'string') || (value.length > 200)) return 60;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Math.ceil(Number(value)) : Math.ceil(((Date.parse(value) - current)) / 1000);
  return Number.isSafeInteger(seconds) ? Math.max(60, seconds) : 60;
}

export function createBoatVoyageLookup({
  fetchImpl = fetch, now = Date.now,
  timeoutMs = 8000,
} = {}) {
  if ((typeof fetchImpl !== 'function') || (typeof now !== 'function') || !Number.isFinite(timeoutMs) || (timeoutMs <= 0)) throw new TypeError('Invalid boat voyage lookup options.');
  const cache = new Map(); const
    pending = new Map();
  let active = 0; let nextRequestAt = 0; let
    cooldownUntil = 0;

  async function load(mmsi) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new BoatVoyageError(504, 'BOAT_VOYAGE_TIMEOUT', 'VesselFinder did not respond before the voyage lookup deadline.'));
          controller.abort();
        }, timeoutMs);
      });
      const operation = async () => {
        async function requestPage(url, redirects) {
          if (controller.signal.aborted) throw unavailable();
          if (redirects) {
            if (now() < cooldownUntil) throw limited(Math.ceil(((cooldownUntil - now())) / 1000));
            const delay = Math.max(0, nextRequestAt - now());
            nextRequestAt = Math.max(nextRequestAt, now()) + 1000;
            if (delay) {
              await new Promise((resolve) => {
                let wait;
                function done() { clearTimeout(wait); controller.signal.removeEventListener('abort', done); resolve(); }
                wait = setTimeout(done, delay);
                controller.signal.addEventListener('abort', done, { once: true });
              });
            }
            if (controller.signal.aborted) throw unavailable();
            if (now() < cooldownUntil) throw limited(Math.ceil(((cooldownUntil - now())) / 1000));
          }
          const response = await fetchImpl(url, {
            redirect: 'manual',
            signal: controller.signal,
            headers: { Accept: 'text/html', 'User-Agent': 'WaypointFlightTracker/1.0 (public voyage reference)' },
          });
          if (controller.signal.aborted) throw unavailable();
          // A fetch implementation must not silently follow a redirect for us.
          if (response.redirected || (response.url && (response.url !== url))) throw invalid();
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            response.body?.cancel().catch(() => {});
            const location = response.headers.get('location');
            if ((redirects >= 2) || !location || !(/^(?:https:\/\/www\.vesselfinder\.com)?\/vessels\/details\/(?:\d{7}|\d{9})$/.test(location))) throw invalid();
            const target = new URL(location, HOST).href;
            if (!DETAILS.test(target)) throw invalid();
            return requestPage(target, redirects + 1);
          }
          if ((response.status === 403) || (response.status === 429)) {
            const seconds = retrySeconds(response.headers.get('retry-after'), now());
            cooldownUntil = Math.max(cooldownUntil, now() + (seconds * 1000));
            response.body?.cancel().catch(() => {});
            throw limited(seconds);
          }
          let voyage = null;
          if (response.status === 200) {
            const type = response.headers.get('content-type');
            if (type && !/^text\/html\b/i.test(type)) throw invalid();
            voyage = parse(await boundedBody(response, controller.signal), mmsi);
          } else {
            response.body?.cancel().catch(() => {});
            if ((response.status !== 404) && (response.status !== 410)) throw unavailable();
          }
          if (controller.signal.aborted) throw unavailable();
          return {
            mmsi,
            source: 'VesselFinder',
            sourceUrl: url,
            retrievedAt: Math.floor(now() / 1000),
            referenceData: true,
            available: voyage !== null,
            voyage,
            message: voyage ? REFERENCE_MESSAGE : 'Public voyage information is not available for this MMSI.',
          };
        }
        return requestPage(`${HOST}/vessels/details/${mmsi}`, 0);
      };
      const result = await Promise.race([operation(), timeout]);
      cache.set(mmsi, { result, expiresAt: now() + (result.available ? 900_000 : 60_000) });
      while (cache.size > 200) cache.delete(cache.keys().next().value);
      return result;
    } catch (error) {
      cooldownUntil = Math.max(cooldownUntil, now() + 15_000);
      throw error instanceof BoatVoyageError ? error : unavailable();
    } finally {
      clearTimeout(timer);
      active -= 1;
      pending.delete(mmsi);
    }
  }

  return async function lookup(mmsi) {
    if ((typeof mmsi !== 'string') || !/^\d{9}$/.test(mmsi)) throw new BoatVoyageError(400, 'INVALID_MMSI', 'Provide exactly one nine-digit MMSI string.');
    const current = now(); const
      entry = cache.get(mmsi);
    if (entry && (current < entry.expiresAt)) {
      cache.delete(mmsi); cache.set(mmsi, entry);
      return structuredClone(entry.result);
    }
    cache.delete(mmsi);
    if (pending.has(mmsi)) return structuredClone(await pending.get(mmsi));
    if ((current < cooldownUntil) || (current < nextRequestAt) || (
      active >= 2)) {
      throw limited(Math.max(1, Math.ceil(((Math.max(
        cooldownUntil,
        nextRequestAt,
      ) - current)) / 1000)));
    }

    active += 1;
    nextRequestAt = current + 1000;
    const promise = load(mmsi);
    pending.set(mmsi, promise);
    return structuredClone(await promise);
  };
}
