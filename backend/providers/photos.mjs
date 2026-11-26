import { ApiError } from '../lib/api-error.mjs';

const PROVIDER = 'https://airport-data.com/api/ac_thumb.json';
const SOURCE = 'Airport-Data.com';
const REFERENCE_MESSAGE = 'Reference photograph matched by ICAO address; not a live image or proof of current livery.';
const EMPTY_MESSAGE = 'Photograph not available.';
const CONTROL = /[\p{Cc}]/u;

export class PhotoError extends ApiError {
  name = 'PhotoError';
}

const malformed = () => new PhotoError(502, 'INVALID_PHOTO_RESPONSE', 'The photograph provider returned invalid metadata.');
const unavailable = () => new PhotoError(502, 'PHOTOS_UNAVAILABLE', 'The photograph provider is temporarily unavailable.');
const limited = (retryAfter) => new PhotoError(429, 'PHOTOS_RATE_LIMITED', 'Photograph lookup is temporarily rate limited. Please retry later.', retryAfter);

function validText(value, max) {
  return (typeof value === 'string') && (value.length > 0) && (value.length <= max)
    && (value.trim() === value) && !CONTROL.test(value);
}

function photoUrl(value, image) {
  if (!validText(value, 2048) || /\s|\\/.test(value)) throw malformed();
  let url;
  try { url = new URL(value); } catch { throw malformed(); }
  // Reject even explicitly written default ports and URL-parser normalization tricks.
  if (!/^https:\/\/(?:airport-data\.com|www\.airport-data\.com|image\.airport-data\.com)\//.test(value)
    || (url.protocol !== 'https:') || url.username || url.password || url.port || url.hash || value.includes('#')) throw malformed();
  const main = ['airport-data.com', 'www.airport-data.com'].includes(url.hostname);
  if (image) {
    if (!((main && url.pathname.startsWith('/images/aircraft/thumbnails/'))
      || ((url.hostname === 'image.airport-data.com') && url.pathname.startsWith('/aircraft/')))
      || !/\.(?:jpe?g|png|webp|gif)$/i.test(url.pathname)) throw malformed();
  } else if (!main || !/^\/aircraft\/photo\/[^/]+\/?$/.test(url.pathname)) throw malformed();
  if (/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c|2f|2e)/i.test(url.pathname)) throw malformed();
  return value;
}

function normalize(body) {
  if (!body || (typeof body !== 'object') || Array.isArray(body)) throw malformed();
  if (body.status === 404) return null;
  if ((body.status !== 200) || !Number.isSafeInteger(body.count) || (body.count < 0) || (
    body.count > 10)
    || !Array.isArray(body.data) || (body.data.length > 10) || (body.count !== body.data
    .length)) throw malformed();
  if (body.count === 0) return null;
  const photos = body.data.map((item) => {
    if (!item || !validText(item.photographer, 200)) throw malformed();
    return {
      imageUrl: photoUrl(item.image, true),
      pageUrl: photoUrl(
        item.link,
        false,
      ),
      photographer: item.photographer,
    };
  });
  return photos[0];
}

function retrySeconds(value, current) {
  if ((typeof value !== 'string') || (value.length > 200) || CONTROL.test(value)) return 60;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Math.ceil(Number(value)) : Math.ceil(((Date.parse(value) - current)) / 1000);
  return Number.isSafeInteger(seconds) && (seconds > 0) ? Math.min(seconds, 86400) : 60;
}

/** Metadata only: image binaries are fetched directly by the browser, never relayed here. */
export function createPhotoLookup({ fetchImpl = fetch, now = Date.now, timeoutMs = 8000 } = {}) {
  const cache = new Map();
  const pending = new Map();
  let active = 0;
  let nextRequestAt = 0;
  let cooldownUntil = 0;

  async function load(icao24) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new PhotoError(504, 'PHOTOS_TIMEOUT', 'The photograph provider did not respond in time.'));
          controller.abort();
        }, timeoutMs);
      });
      const operation = async () => {
        const url = new URL(PROVIDER);
        url.searchParams.set('m', icao24);
        url.searchParams.set('n', '1');
        const response = await fetchImpl(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'WaypointFlightTracker/1.0 (aircraft reference thumbnails)' },
          signal: controller.signal,
          redirect: 'error',
        });
        if (controller.signal.aborted) throw unavailable();
        if (response.status === 429) {
          const retryAfter = retrySeconds(response.headers.get('retry-after'), now());
          cooldownUntil = Math.max(cooldownUntil, now() + (retryAfter * 1000));
          throw limited(retryAfter);
        }
        if (response.status === 404) return null;
        if (!response.ok) throw unavailable();
        let body;
        try { body = await response.json(); } catch { throw malformed(); }
        if (controller.signal.aborted) throw unavailable();
        return normalize(body);
      };
      const photo = await Promise.race([operation(), timeout]);
      const result = {
        icao24,
        source: SOURCE,
        retrievedAt: Math.floor(now() / 1000),
        referenceData: true,
        available: photo !== null,
        photo,
        message: photo ? REFERENCE_MESSAGE : EMPTY_MESSAGE,
      };
      cache.set(icao24, { result, expiresAt: now() + (photo ? 15 * 60_000 : 60_000) });
      while (cache.size > 200) cache.delete(cache.keys().next().value);
      return structuredClone(result);
    } catch (error) {
      if (error instanceof PhotoError) throw error;
      throw unavailable();
    } finally {
      clearTimeout(timer);
      active -= 1;
      pending.delete(icao24);
    }
  }

  return async function lookup(rawIcao24) {
    let icao24 = rawIcao24;

    if ((typeof icao24 !== 'string') || !/^[a-f0-9]{6}$/i.test(icao24)) {
      throw new PhotoError(400, 'INVALID_ICAO24', 'Provide exactly one icao24 aircraft address containing six hexadecimal characters.');
    }
    icao24 = icao24.toLowerCase();
    const current = now();
    const entry = cache.get(icao24);
    if (entry && (current < entry.expiresAt)) {
      cache.delete(icao24);
      cache.set(icao24, entry);
      return structuredClone(entry.result);
    }
    cache.delete(icao24);
    if (pending.has(icao24)) return structuredClone(await pending.get(icao24));
    if ((current < cooldownUntil) || (current < nextRequestAt) || (active >= 2)) {
      throw limited(Math.max(1, Math.ceil(((Math.max(
        cooldownUntil,
        nextRequestAt,
      ) - current)) / 1000)));
    }
    active += 1;
    nextRequestAt = current + 1000;
    const promise = load(icao24);
    pending.set(icao24, promise);
    return promise;
  };
}
