import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';

const DEFAULT_DATA_PATH = new URL('../../data/atc-feeds.json', import.meta.url);
const MIME_TYPES = new Set(['audio/mpeg', 'audio/ogg', 'audio/aac', 'audio/mp4']);
const validAirport = (value) => (typeof value === 'string') && (value.length === 4) && /^[A-Z]{4}$/.test(value);
const text = (value, max) => (typeof value === 'string') && (value.length <= max) && Boolean(value.trim()) && !/[^\P{Cc}\u0080-\u009f]/u.test(value);

export class AtcError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

const unavailable = () => new AtcError(503, 'ATC_CONFIG_UNAVAILABLE', 'The local ATC feed configuration is temporarily unavailable.');

function publicHttpsUrl(value) {
  if ((typeof value !== 'string') || (value.length > 2048) || /[\s\\#]/.test(value)) return false;
  // Inspect the original authority too: URL parsing can normalize ambiguous input.
  const authority = /^https:\/\/([^/?#]+)(?:[/?]|$)/i.exec(value)?.[1];
  if (!authority || !/^[a-z0-9.-]+(?::443)?$/i.test(authority)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (url.protocol === 'https:') && !url.username && !url.password && !url.port
      && !isIP(host) && (host.length <= 253) && host.includes('.')
      && !/(^|\.)(localhost|local|internal)$/.test(host)
      && host.split('.').every((label) => (label.length <= 63) && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
      && /^[a-z][a-z0-9-]*$/i.test(host.split('.').at(-1));
  } catch { return false; }
}

function validate(body) {
  if (!body || !Array.isArray(body.feeds) || (body.feeds.length > 500)) throw unavailable();
  const byAirport = new Map();
  Array.from(body.feeds).forEach((feed) => {
    if (!feed || !validAirport(feed.airport) || !text(feed.id, 64) || !/^[a-z0-9_-]+$/.test(feed.id)
      || !text(feed.label, 120) || !text(feed.provider, 120) || (feed.permissionConfirmed !== true)
      || !publicHttpsUrl(feed.streamUrl) || !publicHttpsUrl(feed.providerUrl)
      || (((feed.frequency !== undefined) && (feed.frequency !== '') && !text(feed.frequency, 40)))
      || (((feed.mimeType !== undefined) && (feed.mimeType !== '') && !MIME_TYPES.has(feed.mimeType)))) throw unavailable();
    const feeds = byAirport.get(feed.airport) || [];
    if (feeds.some((existing) => existing.id === feed.id)) throw unavailable();
    feeds.push({
      id: feed.id,
      label: feed.label,
      frequency: feed.frequency || null,
      streamUrl: feed.streamUrl,
      provider: feed.provider,
      providerUrl: feed.providerUrl,
      mimeType: feed.mimeType || null,
    });
    byAirport.set(feed.airport, feeds);
  });
  return byAirport;
}

/** @param {{ dataPath?: string | URL }} [options] */
export function createAtcLookup({ dataPath = DEFAULT_DATA_PATH } = {}) {
  let pending;
  return async function lookup(airport) {
    if (!validAirport(airport)) {
      throw new AtcError(400, 'INVALID_AIRPORT', 'Provide exactly one uppercase four-letter ICAO airport code.');
    }
    // Configuration is read once, including failures; restart to apply changes.
    pending ??= readFile(dataPath, 'utf8').then((data) => validate(JSON.parse(data))).catch(() => { throw unavailable(); });
    const feeds = (await pending).get(airport) || [];
    return {
      airport,
      feeds: feeds.map((feed) => ({ ...feed })),
      directory: { name: 'LiveATC', url: `https://www.liveatc.net/search/?icao=${airport}`, coverageVerified: false },
      source: 'Local permitted-feed configuration',
      message: feeds.length
        ? 'Locally configured feeds have explicit permission confirmation, but live availability is unverified. Check LiveATC for directory listings; coverage and availability are unverified.'
        : 'No in-app ATC feeds are configured for this airport. Check LiveATC for directory listings; coverage and availability are unverified.',
      liveVerified: false,
    };
  };
}
