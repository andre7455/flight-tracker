import { ApiError } from '../lib/api-error.mjs';

const ORIGIN = 'https://www.flightstats.com';
const PUBLIC_FLIGHT = /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/;
const CALLSIGN = /^[A-Z]{3}\d[A-Z0-9]{0,6}$/;
const LIMIT = 1024 * 1024;
const gates = new WeakMap();

export class FlightItineraryError extends ApiError {
  constructor(code, message, { status = 502, retryAfter = null } = {}) {
    super(status, code, message, retryAfter);
    this.name = 'FlightItineraryError';
  }
}

function fail(code, message, options) {
  throw new FlightItineraryError(code, message, options);
}

function validDate(date) {
  return (typeof date === 'string') && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && (date.slice(0, 4) !== '0000') && Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    && (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date);
}

function normalize(value) {
  return typeof value === 'string' ? value.trim().toUpperCase().replace(/\s+/g, '') : '';
}

// Only decode text, never evaluate page scripts or turn decoded markup back into HTML.
function decode(value) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()] ?? whole;
    const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return (n > 0) && (n <= 0x10ffff) && !((n >= 0xd800) && (n <= 0xdfff)) ? String.fromCodePoint(n) : '\ufffd';
  });
}

// A deliberately narrow tree reader for the source's server-rendered ticket/rows.
// Script/style bodies (including positional JSON) are discarded before tokenization.
function htmlTree(rawHtml) {
  let html = rawHtml;

  html = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const root = { children: [] };
  const stack = [root];
  { const entries0 = Array.from(html.match(/<[^>]*>|[^<]+/g) || []); for (let index0 = 0; index0 < entries0.length; index0 += 1) {
    const token = entries0[index0];
    if (token.startsWith('</')) {
      const tag = token.match(/^<\/([\w-]+)/)?.[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
    } else if (/^<[a-z]/i.test(token)) {
      const tag = token.match(/^<([\w-]+)/)[1].toLowerCase();
      const attrs = Object.create(null);
      Array.from(token.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)).forEach((m) => { attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3]); });
      const node = { tag, attrs, children: [] };
      stack.at(-1).children.push(node);
      if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag) && !token.endsWith('/>')) {
        if (stack.length >= 128) fail('LAYOUT_CHANGED', 'FlightStats HTML nesting is unsupported.');
        stack.push(node);
      }
    } else if (!token.startsWith('<')) stack.at(-1).children.push(decode(token));
  } }
  return root;
}

const text = (node) => (typeof node === 'string' ? node : (node?.children || []).map(text).join(' ').replace(/\s+/g, ' ').trim());
function nodes(root, prefix) {
  const found = [];
  function visit(node) {
    if (!node || (typeof node === 'string')) return;
    if ((node.attrs?.class || '').split(/\s+/).some((c) => c.startsWith(`${prefix}-`))) found.push(node);
    Array.from(node.children).forEach((child) => { visit(child); });
  }
  visit(root);
  return found;
}
const first = (root, prefix) => nodes(root, prefix)[0];
const airport = (iata, name) => ({ iata: /^[A-Z]{3}$/.test(iata || '') ? iata : null, name: name || null });
const emptyTimes = () => ({ scheduled: null, estimated: null, actual: null });
const emptyItinerary = () => ({
  origin: airport(),
  destination: airport(),
  departure: emptyTimes(),
  arrival: emptyTimes(),
  status: null,
  registration: null,
  aircraftType: null,
});
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function pageDate(value) {
  const m = /\b(\d{2})-([A-Z][a-z]{2})-(\d{4})\b/.exec(value);
  if (!m || !MONTHS.includes(m[2])) return null;
  const date = `${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1]}`;
  return validDate(date) ? date : null;
}
function displayTime(value) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d(?: [A-Z]{2,6}| [+-]\d{2}:?\d{2})?$/.test(value) ? value : null;
}
function parsePage(html, flight, date) {
  const root = htmlTree(html);
  const tickets = nodes(root, 'ticket__TicketContainer');
  const matches = [];
  Array.from(tickets).forEach((ticket) => {
    const identity = first(ticket, 'ticket__FlightNumberContainer');
    if (normalize(text(identity?.children.find((c) => typeof c !== 'string'))) !== flight) return;
    const cards = nodes(ticket, 'ticket__TicketCard');
    if (cards.length !== 2) fail('LAYOUT_CHANGED', 'FlightStats ticket layout changed.');
    const departureDate = pageDate(text(cards[0]));
    if (!departureDate) fail('LAYOUT_CHANGED', 'FlightStats departure date is missing.');
    if (departureDate !== date) return;
    const itinerary = emptyItinerary();
    for (let i = 0; i < 2; i += 1) {
      const card = cards[i];
      if (!text(card).includes(i ? 'Flight Arrival Times' : 'Flight Departure Times')) fail('LAYOUT_CHANGED', 'FlightStats airport direction labels changed.');
      const info = first(card, 'ticket__InfoSection');
      const parts = info?.children.filter((c) => typeof c !== 'string') || [];
      itinerary[i ? 'destination' : 'origin'] = airport(text(first(card, 'ticket__AirportLink')), text(parts[2]));
      const times = itinerary[i ? 'arrival' : 'departure'];
      Array.from(nodes(first(card, 'ticket__TimeGroupContainer'), 'ticket__InfoSection')).forEach((group) => {
        const partsValue = group.children.filter((c) => typeof c !== 'string');
        const label = text(partsValue[0]).toLowerCase();
        if (Object.hasOwn(times, label)) times[label] = displayTime(text(partsValue[1]));
      });
    }
    if (!itinerary.origin.iata || !itinerary.destination.iata || !itinerary.departure.scheduled || !itinerary.arrival.scheduled) fail('LAYOUT_CHANGED', 'FlightStats ticket fields are missing.');
    itinerary.status = text(first(ticket, 'ticket__StatusContainer')) || null;
    matches.push(itinerary);
  });
  if (matches.length > 1) fail('AMBIGUOUS', 'Multiple FlightStats itineraries match this flight and date.');
  if (matches.length) {
    // Equipment is page-level, so never attach it to a calendar row or a multi-ticket page.
    if (tickets.length === 1) {
      const equipment = nodes(root, 'text-box__TextBoxContainer').filter((n) => text(n.children.find((c) => c.tag === 'h3')) === 'Aircraft Equipment');
      if (equipment.length === 1) {
        const description = nodes(equipment[0], 'labeled-columns__Item').find((n) => text(first(n, 'labeled-columns__Label')) === 'Description');
        matches[0].aircraftType = text(first(description, 'labeled-columns__Value')) || null;
      }
    }
    return matches[0];
  }

  // Calendar rows prove their own flight identity and date via the source's link.
  const rows = [];
  Array.from(nodes(root, 'past-upcoming-flights__LinkTableRow')).forEach((row) => {
    let url;
    try { url = new URL(row.attrs.href, ORIGIN); } catch { return; }
    if ((url.origin !== ORIGIN) || (url.pathname !== `/v2/flight-tracker/${flight.slice(0, 2)}/${flight.slice(2)}`)) return;
    const p = url.searchParams;
    const rowDate = `${p.get('year')}-${String(p.get('month')).padStart(2, '0')}-${String(p.get('date')).padStart(2, '0')}`;
    if (rowDate !== date) return;
    const airports = nodes(row, 'past-upcoming-flights__Airport');
    const times = nodes(row, 'past-upcoming-flights__TimeGroupContainer').map((n) => displayTime(text(n)));
    if ((airports.length !== 2) || (times.length !== 2) || times.some((t) => !t)) fail('LAYOUT_CHANGED', 'FlightStats calendar row layout changed.');
    const itinerary = emptyItinerary();
    const readAirport = (n) => {
      const children = n.children.filter((c) => typeof c !== 'string');
      return airport(text(children[0]), text(children[1]));
    };
    itinerary.origin = readAirport(airports[0]);
    itinerary.destination = readAirport(airports[1]);
    if (!itinerary.origin.iata || !itinerary.destination.iata) fail('LAYOUT_CHANGED', 'FlightStats calendar airports are missing.');
    [itinerary.departure.scheduled, itinerary.arrival.scheduled] = times;
    rows.push(itinerary);
  });
  if (rows.length > 1) fail('AMBIGUOUS', 'Multiple FlightStats calendar rows match this flight and date.');
  if (rows.length) return rows[0];
  if (!tickets.length && !nodes(root, 'past-upcoming-flights__TextHelper').length && !/No Flight Information Available|Flight not found|Flight Status Not Available/i.test(text(root))) {
    fail('LAYOUT_CHANGED', 'FlightStats did not return a recognized public itinerary page.');
  }
  return null;
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  let timer;
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
});

// All production instances share the source gate. A supplied clock isolates tests.
function gateFor(now) {
  if (!gates.has(now)) {
    gates.set(now, {
      active: 0, next: 0, blocked: 0, queue: Promise.resolve(),
    });
  }
  return gates.get(now);
}
async function acquire(gate, now, signal) {
  let unlock;
  const previous = gate.queue;
  Object.assign(gate, { queue: new Promise((resolve) => { unlock = resolve; }) });
  try {
    await abortable(previous, signal);
    const waitForCapacity = async () => {
      if (now() < gate.blocked) fail('COOLDOWN', 'FlightStats is temporarily unavailable; retry later.', { status: 503, retryAfter: Math.ceil(((gate.blocked - now())) / 1000) });
      const wait = gate.next - now();
      if ((gate.active < 2) && (wait <= 0)) return;
      await sleep(gate.active >= 2 ? 20 : wait, signal);
      await waitForCapacity();
    };
    await waitForCapacity();
    Object.assign(gate, { active: gate.active + 1 });
    Object.assign(gate, { next: now() + 1000 });
  } finally {
    // An aborted queued caller must not let later callers overtake the queue.
    previous.finally(unlock);
  }
}
function allowed(url, initial) {
  return (url.origin === ORIGIN) && !url.username && !url.password && !url.hash
    && (url.pathname === initial.pathname) && (url.search === initial.search);
}
async function publicHtml(initial, fetchImpl, now, gate, signal) {
  async function requestPage(url, redirects) {
    let nextUrl;
    await acquire(gate, now, signal);
    try {
      const response = await abortable(fetchImpl(url.href, { redirect: 'manual', signal, headers: { Accept: 'text/html' } }), signal);
      if (response.url && (response.url !== url.href)) fail('UNSAFE_REDIRECT', 'Fetch followed an unexpected redirect.');
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        response.body?.cancel().catch(() => {});
        const location = response.headers.get('location');
        let next;
        try { next = new URL(location, url); } catch { fail('UNSAFE_REDIRECT', 'Invalid FlightStats redirect.'); }
        if (!location || (redirects >= 2) || !allowed(next, initial)) fail('UNSAFE_REDIRECT', 'FlightStats redirected outside the allowed public page.');
        nextUrl = next;
      } else {
        if (!response.ok) {
          response.body?.cancel().catch(() => {});
          const retry = response.headers.get('retry-after');
          const retryMs = /^\d+$/.test(retry || '') ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - now()) || 0;
          const delay = Math.max([403, 429].includes(response.status) ? 60000 : 15000, retryMs);
          Object.assign(gate, { blocked: Math.max(gate.blocked, now() + delay) });
          fail('SOURCE_HTTP', `FlightStats returned HTTP ${response.status}.`, { status: 503, retryAfter: Math.ceil(delay / 1000) });
        }
        if (Number(response.headers.get('content-length')) > LIMIT) {
          response.body?.cancel().catch(() => {});
          fail('BODY_TOO_LARGE', 'FlightStats HTML exceeds 1 MiB.');
        }
        if (!response.body) fail('LAYOUT_CHANGED', 'FlightStats returned an empty body.');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let size = 0; let
          html = '';
        try {
          const readChunk = async () => {
            const { done, value } = await abortable(reader.read(), signal);
            if (done) return;
            size += value.byteLength;
            if (size > LIMIT) fail('BODY_TOO_LARGE', 'FlightStats HTML exceeds 1 MiB.');
            html += decoder.decode(value, { stream: true });
            await readChunk();
          };
          await readChunk();
          return html + decoder.decode();
        } finally {
          reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
    } finally { Object.assign(gate, { active: gate.active - 1 }); }
    return requestPage(nextUrl, redirects + 1);
  }
  return requestPage(initial, 0);
}

/**
 * @callback FlightResolver
 * @param {string} query
 * @param {{ signal: AbortSignal }} options
 * @returns {Promise<{ route?: { flightNumber?: string } }>}
 */

/** Public reference itinerary only, never a live-position or confirmed ADS-B route API.
 * Errors reject with FlightItineraryError; unsupported callsigns/unavailable dates return
 * available:false. Display times retain only the page's explicit timezone labels.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {FlightResolver} [options.resolveFlight]
 */
export function createFlightItineraryLookup({
  fetchImpl = fetch, now = Date.now, timeoutMs = 8000, resolveFlight,
} = {}) {
  if ((typeof fetchImpl !== 'function') || (typeof now !== 'function') || !Number.isFinite(timeoutMs) || (timeoutMs <= 0)
    || (((resolveFlight !== undefined) && (typeof resolveFlight !== 'function')))) throw new TypeError('Invalid flight itinerary lookup options');
  const cache = new Map(); const
    pending = new Map();
  const gate = gateFor(now);
  /** @param {{ flight?: string, date?: string }} [input] */
  return async function lookup({ flight, date } = {}) {
    const query = normalize(flight);
    if (!PUBLIC_FLIGHT.test(query) && !CALLSIGN.test(query)) fail('INVALID_FLIGHT', 'Enter a public flight number or ICAO operational callsign.', { status: 400 });
    if (!validDate(date)) fail('INVALID_DATE', 'Enter a real calendar date in YYYY-MM-DD format.', { status: 400 });
    const key = `${query}:${date}`;
    const saved = cache.get(key);
    if (saved && (saved.expires > now())) return structuredClone(saved.value);
    if (pending.has(key)) return structuredClone(await pending.get(key));
    if (pending.size >= 200) fail('BUSY', 'Too many pending flight itinerary lookups.', { status: 503 });
    const controller = new AbortController();
    const startedAt = performance.now();
    const timer = setTimeout(() => controller.abort(new FlightItineraryError('TIMEOUT', 'Flight itinerary lookup deadline exceeded.', { status: 504 })), timeoutMs);
    const work = (async () => {
      let flightNumber = PUBLIC_FLIGHT.test(query) ? query : null;
      if (!flightNumber && resolveFlight) {
        const resolved = await abortable(
          Promise.resolve().then(() => resolveFlight(query, { signal: controller.signal })),
          controller.signal,
        );

        const candidate = normalize(resolved?.route?.flightNumber);
        if (PUBLIC_FLIGHT.test(candidate)) flightNumber = candidate;
      }
      const envelope = {
        query, flightNumber, date, source: 'FlightStats', sourceUrl: null, retrievedAt: Math.floor(now() / 1000), referenceData: true, available: false, itinerary: null, message: 'Enter a public flight number; this operational callsign could not be resolved.',
      };
      if (!flightNumber) return envelope;
      const [year, month, day] = date.split('-').map(Number);
      const url = new URL(`/v2/flight-tracker/${flightNumber.slice(0, 2)}/${flightNumber.slice(2)}`, ORIGIN);
      url.search = new URLSearchParams({
        year: String(year), month: String(month), date: String(day),
      }).toString();
      envelope.sourceUrl = url.href;
      const html = await publicHtml(url, fetchImpl, now, gate, controller.signal);
      envelope.itinerary = parsePage(html, flightNumber, date);
      envelope.retrievedAt = Math.floor(now() / 1000);
      envelope.available = Boolean(envelope.itinerary);
      envelope.message = envelope.available ? 'Public FlightStats reference itinerary; not a live position. Times are displayed as published.' : 'No matching public FlightStats itinerary was found for this flight and date.';
      return envelope;
    })().then((value) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if ((performance.now() - startedAt) >= timeoutMs) fail('TIMEOUT', 'Flight itinerary lookup deadline exceeded.', { status: 504 });
      cache.delete(key);
      cache.set(key, { value, expires: now() + (value.available ? 300000 : 60000) });
      while (cache.size > 200) cache.delete(cache.keys().next().value);
      return value;
    }).catch((error) => {
      if ((error?.status !== 400) && (error?.code !== 'COOLDOWN')) Object.assign(gate, { blocked: Math.max(gate.blocked, now() + 15000) });
      if (error instanceof FlightItineraryError) throw error;
      fail('SOURCE_UNAVAILABLE', 'Flight itinerary source or callsign resolver is unavailable.', { status: 503 });
    }).finally(() => { clearTimeout(timer); pending.delete(key); });
    pending.set(key, work);
    return structuredClone(await work);
  };
}
