import WebSocket from 'ws';

export const BOAT_MAX_AGE_SECONDS = 180;
export class AisError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {number} [retryAfter]
   */
  constructor(status, code, message, retryAfter) {
    super(message);
    this.name = 'AisError';
    this.status = status;
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

const ENDPOINT = 'wss://stream.aisstream.io/v0/stream';
const TYPES = ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport'];
const GLOBAL = [[[-90, -180], [90, 180]]];
const LIMIT = 20_000;
const MMSI = /^\d{9}$/;
const finite = (value) => (typeof value === 'number') && Number.isFinite(value);
const range = (value, min, max) => finite(value) && (value >= min) && (value <= max);
const integer = (value, min, max) => (Number.isInteger(value) && range(
  value,
  min,
  max,
) ? value : null);
const numeric = (value, min, max) => (range(value, min, max) ? value : null);
const identity = (value) => ((((typeof value === 'string') || Number.isInteger(value))) && MMSI.test(String(value)) ? String(value) : null);
function text(value, max = 120) {
  if ((typeof value !== 'string') || (value.length > max) || /[\p{Cc}]/u.test(value)) return null;
  return value.replace(/@+\s*$/u, '').trim() || null;
}
function box(value) {
  if (!value || !range(value.lamin, -90, 90) || !range(value.lamax, -90, 90)
    || !range(value.lomin, -180, 180) || !range(value.lomax, -180, 180)
    || (value.lamin >= value.lamax) || (value.lomin >= value.lomax)) {
    throw new AisError(400, 'AIS_INVALID_BBOX', 'Provide finite lamin < lamax and lomin < lomax within latitude ±90 and longitude ±180.');
  }
  return {
    lamin: value.lamin, lamax: value.lamax, lomin: value.lomin, lomax: value.lomax,
  };
}
const inside = (v, b) => (v.latitude >= b.lamin) && (v.latitude <= b.lamax)
&& (v.longitude >= b.lomin) && (v.longitude <= b.lomax);
const intersects = (a, b) => (a.lamin <= b.lamax) && (a.lamax >= b.lamin)
&& (a.lomin <= b.lomax) && (a.lomax >= b.lomin);

// Go's UTC timestamp includes microseconds and a redundant zone name; Date.parse
// is not portable for that format. Never fall back to receipt time or AIS seconds.
function providerTime(value) {
  if ((typeof value !== 'string') || (value.length > 80)) return null;
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,9}))? (\+0000) UTC$/.exec(value);
  const iso = match ? `${match[1]}T${match[2]}.${(match[3] || '').padEnd(3, '0').slice(0, 3)}Z` : value;
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.exec(iso);
  if (!parts) return null;
  const [, year, month, day, hour, minute, second] = parts.map(Number);
  const calendar = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T00:00:00Z`);
  if ((calendar.getUTCFullYear() !== year) || ((calendar.getUTCMonth() + 1) !== month)
|| (calendar.getUTCDate() !== day)
    || (hour > 23) || (minute > 59) || (second > 59)) return null;
  const milliseconds = Date.parse(iso);
  return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}
function eta(value) {
  if (!value || (integer(value.Month, 1, 12) === null) || (integer(value.Day, 1, 31) === null)
    || (integer(value.Hour, 0, 23) === null) || (integer(
    value.Minute,
    0,
    59,
  ) === null)) return null;
  return {
    month: value.Month, day: value.Day, hour: value.Hour, minute: value.Minute,
  };
}
const EMPTY_REFERENCE = {
  name: null,
  callsign: null,
  imo: null,
  shipType: null,
  destination: null,
  eta: null,
  draught: null,
  referenceAt: null,
};

/** @typedef {{ lamin: number, lamax: number, lomin: number, lomax: number }} BoundingBox */
/** @typedef {{ bbox?: BoundingBox, mmsi?: string, q?: string }} SnapshotOptions */
/**
 * Server-only, lazy shared AIS streams. Timers and randomness may be injected for tests.
 * @param {object} [options]
 * @param {string} [options.apiKey]
 * @param {typeof WebSocket} [options.WebSocketImpl]
 * @param {() => number} [options.now]
 * @param {Partial<Pick<Console, 'error' | 'warn'>>} [options.logger]
 * @param {{ setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout }} [options.timers]
 * @param {typeof setTimeout} [options.setTimeout]
 * @param {typeof clearTimeout} [options.clearTimeout]
 * @param {() => number} [options.random]
 */
export function createAisClient({
  apiKey = process.env.AISSTREAM_API_KEY, WebSocketImpl = WebSocket, now = Date.now, logger,
  timers, setTimeout: schedule = timers?.setTimeout ?? globalThis.setTimeout,
  clearTimeout: cancel = timers?.clearTimeout ?? globalThis.clearTimeout, random = Math.random,
} = {}) {
  const configured = (typeof apiKey === 'string') && Boolean(apiKey.trim());
  let started = false;
  let areas = [];
  let targets = [];
  const listeners = new Set();
  const live = new Map();
  const references = new Map();
  const slot = (kind) => ({
    kind,
    socket: null,
    connected: false,
    sent: null,
    lastSent: -Infinity,
    timer: null,
    retry: null,
    heartbeat: null,
    pongDeadline: null,
    attempts: 0,
    message: null,
  });
  const area = slot('area');
  const target = slot('target');
  const slots = [area, target];
  const seconds = () => now() / 1000;
  const desired = (s) => (s === area ? areas.length > 0 : targets.length > 0);
  const fresh = (time) => finite(time) && ((seconds() - time) < BOAT_MAX_AGE_SECONDS)
&& (time <= (seconds() + 5));
  let lastPruned = -Infinity;
  const streamOperations = {
    prune(force = false) {
    // Bound ingestion work: sweep at most once per second, but always sweep on
    // snapshots. Size limits are enforced on every insertion, even in a burst.
      if (force || ((now() - lastPruned) >= 1000) || (now() < lastPruned)) {
        lastPruned = now();
        Array.from(live).forEach(([mmsi, entries]) => {
          Array.from(entries).forEach(([source, value]) => {
            if (!fresh(value.observedAt)) entries.delete(source);
          });
          if (!entries.size) live.delete(mmsi);
        });
        Array.from(references).forEach(([mmsi, ref]) => {
          if ((seconds() - ref.referenceAt) >= 86400) references.delete(mmsi);
        });
      }
      while (live.size > LIMIT) live.delete(live.keys().next().value);
      while (references.size > LIMIT) references.delete(references.keys().next().value);
    },
    clearTelemetry(s) {
      Array.from(live).forEach(([mmsi, entries]) => {
        entries.delete(s.kind);
        if (!entries.size) live.delete(mmsi);
      });
    },
    joined(position) {
      const ref = references.get(position.mmsi) || EMPTY_REFERENCE;
      return {
        ...position, ...ref, name: ref.name ?? position.name ?? null, source: 'AISStream',
      };
    },
    latest(entries) {
      return [...entries.values()].reduce((best, value) => (!best || (value
        .observedAt > best.observedAt)
        ? value : best), null);
    },
    status() {
      return {
        configured,
        areaConnected: area.connected,
        targetConnected: target.connected,
        message: !configured ? 'A free AISStream API key is required; set AISSTREAM_API_KEY on the server.'
          : slots.map((s) => s.message).filter(Boolean).join(' ') || ((() => {
            if (!started) return 'AIS tracking is stopped.'; return (() => { if (!areas.length && !targets.length) return 'No AIS areas or target vessels are selected.'; return slots.some((s) => s.connected) ? 'Receiving live AISStream data; coverage is not guaranteed.' : 'Connecting to AISStream.'; })();
          })()),
      };
    },
    payload(s) {
      return {
        APIKey: apiKey,
        BoundingBoxes: s === area ? areas.map((b) => [[b.lamin, b.lomin],
          [b.lamax, b.lomax]]) : GLOBAL,
        ...(s === target ? { FiltersShipMMSI: targets } : {}),
        FilterMessageTypes: TYPES,
      };
    },
    clearTimer(s, key) {
      if (s[key] !== null) cancel(s[key]);
      Object.assign(s, { [key]: null });
    },
    dispose(s) {
      streamOperations.clearTimer(s, 'timer');
      streamOperations.clearTimer(s, 'heartbeat');
      streamOperations.clearTimer(s, 'pongDeadline');
      const { socket } = s;
      Object.assign(s, { socket: null });
      Object.assign(s, { connected: false });
      Object.assign(s, { sent: null });
      streamOperations.clearTelemetry(s);
      // terminate avoids hanging closing handshakes; stale socket events are ignored.
      try { if (socket) socket.terminate(); } catch {
        /* No provider diagnostics or secrets are exposed. */ }
    },
    failure(s, message, retryAfter = 0) {
      streamOperations.dispose(s);
      Object.assign(s, { message });
      // Only fixed application text is logged: provider errors may echo credentials.
      try { logger?.warn?.(message); } catch { /* Logging must not interrupt recovery. */ }
      if (!started || !configured || !desired(s) || (s.retry !== null)) return;
      const backoff = Math.min(60_000, 1000 * (2 ** Math.min(
        s.attempts,
        6,
      )) * ((1 + (Math.max(0, Math.min(1, random())) * 0.25))));
      Object.assign(s, { attempts: s.attempts + 1 });
      const deadline = Math.ceil(now() + Math.max(backoff, retryAfter * 1000));
      streamOperations.scheduleRetry(s, Number.isSafeInteger(deadline) ? deadline : now() + 60_000);
    },
    scheduleRetry(s, deadline) {
    // Node overflows delays above signed int32 to 1 ms. Keep the actual deadline
    // and re-arm bounded chunks, rather than shortening a provider's cooldown.
      Object.assign(s, {
        retry: schedule(() => {
          Object.assign(s, { retry: null });
          if (now() < deadline) streamOperations.scheduleRetry(s, deadline);
          else streamOperations.reconcile(s);
        }, Math.min(2_147_483_647, Math.max(1, Math.ceil(deadline - now())))),
      });
      s.retry?.unref?.();
    },
    heartbeat(s, socket) {
      if ((s.socket !== socket) || !s.connected || (typeof socket.ping !== 'function')) return;
      Object.assign(s, {
        heartbeat: schedule(() => {
          if ((s.socket !== socket) || !s.connected) return;
          Object.assign(s, { heartbeat: null });
          // Control-frame liveness is independent of AIS traffic: quiet filters are
          // valid. Install the deadline before ping in case a test peer pongs inline.
          Object.assign(s, {
            pongDeadline: schedule(() => {
              if ((s.socket !== socket) || !s.connected) return;
              Object.assign(s, { pongDeadline: null });
              streamOperations.failure(s, 'AISStream heartbeat timed out; reconnecting.');
            }, 10_000),
          });
          s.pongDeadline?.unref?.();
          const pingFailed = (error) => {
            if (error && (s.socket === socket)) streamOperations.failure(s, 'AISStream heartbeat failed; reconnecting.');
          };
          try { socket.ping(pingFailed); } catch { pingFailed(true); }
          streamOperations.heartbeat(s, socket);
        }, 30_000),
      });
      s.heartbeat?.unref?.();
    },
    send(s) {
      if (!s.connected || !s.socket || !desired(s)) return;
      const data = JSON.stringify(streamOperations.payload(s));
      if (data === s.sent) return;
      const wait = 1100 - (now() - s.lastSent);
      if (wait > 0) {
        if (s.timer === null) {
          Object.assign(s, {
            timer: schedule(() => {
              Object.assign(s, { timer: null }); streamOperations.send(s);
            }, wait),
          });
          s.timer?.unref?.();
        }
        return;
      }
      try {
        s.socket.send(data);
        if (s.sent !== null) streamOperations.clearTelemetry(s);
        Object.assign(s, { sent: data });
        Object.assign(s, { lastSent: now() });
      } catch { streamOperations.failure(s, 'AISStream subscription could not be sent; reconnecting.'); }
    },
    retrySeconds(response) {
      const value = response?.headers?.['retry-after'];
      if (value === undefined) return 0;
      if ((((typeof value !== 'string') && (typeof value !== 'number'))) || (((typeof value === 'string') && !value.trim()))) return 60;
      const number = Number(value);
      const date = Number.isNaN(number) && (typeof value === 'string') ? Date.parse(value) : NaN;
      const secondsValue = Number.isNaN(number) ? Math.max(0, ((date - now())) / 1000) : number;
      const milliseconds = Math.ceil(secondsValue * 1000);
      return Number.isSafeInteger(milliseconds) && (milliseconds >= 0)
&& Number.isSafeInteger(Math.ceil(now() + milliseconds)) ? secondsValue
        : 60;
    },
    reconcile(s) {
      if (!started || !configured || !desired(s)) {
        streamOperations.clearTimer(s, 'retry');
        streamOperations.dispose(s);
        Object.assign(s, { message: null });
        Object.assign(s, { attempts: 0 });
        return;
      }
      if (s.retry !== null) return;
      if (s.socket) { streamOperations.send(s); return; }
      Object.assign(s, { message: null });
      let socket;
      try { socket = new WebSocketImpl(ENDPOINT, { perMessageDeflate: true, maxPayload: 65536, handshakeTimeout: 10_000 }); } catch { streamOperations.failure(s, 'AISStream connection failed; reconnecting.'); return; }
      Object.assign(s, { socket });
      Object.assign(s, { lastSent: -Infinity });
      socket.on('open', () => {
        if (s.socket !== socket) return;
        Object.assign(s, { connected: true });
        // Send immediately, inside the three-second subscription deadline.
        streamOperations.send(s);
        streamOperations.heartbeat(s, socket);
      });
      socket.on('pong', () => {
        if ((s.socket === socket) && s.connected) streamOperations.clearTimer(s, 'pongDeadline');
      });
      socket.on('message', (data) => { if ((s.socket === socket) && s.connected) streamOperations.receive(s, data); });
      socket.on('error', () => { if (s.socket === socket) streamOperations.failure(s, 'AISStream connection failed; reconnecting.'); });
      socket.on('close', () => { if (s.socket === socket) streamOperations.failure(s, 'AISStream connection closed; reconnecting.'); });
      socket.on('unexpected-response', (_request, response) => {
        if (s.socket !== socket) return;
        const retryAfter = streamOperations.retrySeconds(response);
        // Consume/discard the response without ever inspecting or logging its body.
        response?.resume?.();
        streamOperations.failure(s, 'AISStream handshake rejected; check the server key and provider connection limits.', retryAfter);
      });
    },
    reference(body, type, mmsi, observedAt) {
      const previous = references.get(mmsi);
      if (previous && (previous.referenceAt > observedAt)) return;
      const ref = { ...(previous || EMPTY_REFERENCE), referenceAt: observedAt };
      function common(data) {
        if (!data || (typeof data !== 'object') || (data.Valid === false)) return;
        if ('Name' in data) ref.name = text(data.Name);
        if ('CallSign' in data) ref.callsign = text(data.CallSign);
        if ('Type' in data) ref.shipType = integer(data.Type, 1, 99);
      }
      if (type === 'ShipStaticData') {
        common(body);
        ref.destination = text(body.Destination);
        ref.imo = integer(body.ImoNumber, 1_000_000, 9_999_999) === null
          ? null : String(body.ImoNumber);
        ref.draught = numeric(body.MaximumStaticDraught, 0.1, 25.5);
        ref.eta = eta(body.Eta);
      } else {
        common(body.ReportA);
        common(body.ReportB);
        if (body.ReportB && (body.ReportB.Valid !== false) && ('ShipType' in body.ReportB)) ref.shipType = integer(body.ReportB.ShipType, 1, 99);
      }
      references.delete(mmsi);
      references.set(mmsi, ref);
    },
    receive(s, data) {
      let envelope;
      try {
        if ((typeof data !== 'string') && !Buffer.isBuffer(data) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
        const buffer = (() => {
          if (typeof data === 'string') return data; return (() => {
            if (Buffer.isBuffer(data)) return data; return data instanceof ArrayBuffer
              ? Buffer.from(data) : Buffer.from(
                data.buffer,
                data.byteOffset,
                data.byteLength,
              );
          })();
        })();
        if ((typeof buffer === 'string' ? Buffer.byteLength(buffer) : buffer.length) > 65536) return;
        envelope = JSON.parse(buffer.toString());
      } catch { return; }
      if (!envelope || (typeof envelope !== 'object')) return;
      if (Object.hasOwn(envelope, 'Error') || (envelope.MessageType === 'Error')) {
        streamOperations.failure(s, 'AISStream rejected the subscription; check the server key, filters, and provider limits.');
        return;
      }
      if (envelope.MessageType === 'SubscriptionConfirmation') {
        Object.assign(s, { attempts: 0 });
        // The service can continue uncompressed, but its free bandwidth limit can
        // drop messages. Report this explicitly rather than claiming full coverage.
        Object.assign(s, {
          message: envelope.Message?.CompressionEnabled === false
            ? 'AISStream compression was not negotiated; uncompressed bandwidth limits may drop messages.' : null,
        });
        return;
      }
      const type = envelope.MessageType;
      if (!TYPES.includes(type)) return;
      const body = envelope.Message?.[type];
      const mmsi = identity(envelope.MetaData?.MMSI);
      const observedAt = providerTime(envelope.MetaData?.time_utc);
      if (!body || (body.Valid !== true) || !mmsi || (identity(body.UserID) !== mmsi)
|| !fresh(observedAt)) return;
      // Do not accept unsolicited targets (including an old subscription in flight).
      if ((s === target) && !targets.includes(mmsi)) return;
      streamOperations.prune();
      if ((type === 'ShipStaticData') || (type === 'StaticDataReport')) {
        streamOperations.reference(body, type, mmsi, observedAt);
        streamOperations.prune();
        return;
      }
      if (!range(body.Latitude, -90, 90) || !range(body.Longitude, -180, 180)) return;
      const position = {
        mmsi,
        name: text(body.Name) ?? text(envelope.MetaData?.ShipName),
        latitude: body.Latitude,
        longitude: body.Longitude,
        speed: numeric(body.Sog, 0, 102.2),
        course: numeric(body.Cog, 0, 359.999999),
        heading: integer(body.TrueHeading, 0, 359),
        navigationStatus: type === 'PositionReport' ? integer(body.NavigationalStatus, 0, 14) : null,
        observedAt,
      };
      if ((s === area) && !areas.some((b) => inside(position, b))) return;
      const entries = live.get(mmsi) || new Map();
      if (entries.get(s.kind)?.observedAt >= observedAt) return;
      const prior = streamOperations.latest(entries);
      entries.set(s.kind, position);
      live.delete(mmsi);
      live.set(mmsi, entries);
      streamOperations.prune();
      if (prior && (prior.observedAt >= observedAt)) return;
      listeners.forEach((listener) => {
        try { listener(structuredClone(streamOperations.joined(position))); } catch {
        /* Subscribers are isolated from ingestion. */ }
      });
    },
  };

  return {
    configured,
    start() { started = true; slots.forEach(streamOperations.reconcile); },
    stop() { started = false; slots.forEach(streamOperations.reconcile); },
    setAreas(bboxes) {
      if (!Array.isArray(bboxes)) throw new AisError(400, 'AIS_INVALID_BBOX', 'Areas must be an array of bounding boxes.');
      const unique = new Map(Array.from(bboxes, (value) => {
        const b = box(value);
        return [JSON.stringify(b), b];
      }));
      areas = [...unique.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON
        .stringify(b)));

      streamOperations.reconcile(area);
    },
    setTargets(mmsis) {
      if (!Array.isArray(mmsis) || Array.from(mmsis).some((value) => (typeof value !== 'string') || !MMSI.test(value))) {
        throw new AisError(400, 'AIS_INVALID_MMSI', 'Target MMSIs must be nine-digit strings.');
      }
      const unique = [...new Set(mmsis)].sort();
      if (unique.length > 200) throw new AisError(429, 'AIS_TOO_MANY_TARGETS', 'AISStream permits at most 200 unique target MMSIs per subscription.');
      targets = unique;
      streamOperations.reconcile(target);
    },
    /** @param {SnapshotOptions} [options] */
    snapshot({ bbox, mmsi, q } = {}) {
      if (!configured) throw new AisError(503, 'AIS_NOT_CONFIGURED', streamOperations.status().message);
      const bounds = bbox === undefined ? null : box(bbox);
      if ((mmsi !== undefined) && (((typeof mmsi !== 'string') || !MMSI.test(mmsi)))) throw new AisError(400, 'AIS_INVALID_MMSI', 'Provide a nine-digit MMSI string.');
      if ((q !== undefined) && (((typeof q !== 'string') || (q.length > 200) || /[\p{Cc}]/u.test(q)))) throw new AisError(400, 'AIS_INVALID_QUERY', 'Search text must be at most 200 characters without controls.');
      streamOperations.prune(true);
      // A saved-target stream cannot establish area coverage, and an unrelated
      // area stream cannot establish a global MMSI lookup's availability.
      if (bounds) {
        if (!area.connected || !areas.some((b) => intersects(b, bounds))) {
          throw new AisError(503, 'AIS_CONNECTING', 'AISStream area subscription is connecting or unavailable for this bounding box.', 5);
        }
      } else if (mmsi !== undefined) {
        const areaPosition = live.get(mmsi)?.get(area.kind);
        if (!(target.connected && targets.includes(mmsi)) && !(area.connected
&& areaPosition && fresh(areaPosition.observedAt))) {
          throw new AisError(503, 'AIS_CONNECTING', 'AISStream target subscription is connecting or does not include this MMSI; no fresh area position is available.', 5);
        }
      } else if (!slots.some((s) => desired(s) && s.connected)) {
        throw new AisError(503, 'AIS_CONNECTING', 'AISStream is connecting or has no active subscription for this request. Select an area or target and retry.', 5);
      }
      const search = q?.trim().toLowerCase();
      const vessels = [];
      Array.from(live).forEach(([id, entries]) => {
        if ((mmsi !== undefined) && (id !== mmsi)) return;
        const vessel = streamOperations.joined(streamOperations.latest(entries));
        if (bounds && !inside(vessel, bounds)) return;
        if (search && ![vessel.mmsi, vessel.name, vessel.callsign,
          vessel.destination].some((value) => value?.toLowerCase().includes(search))) return;

        vessels.push(structuredClone(vessel));
      });
      return {
        vessels, time: Math.floor(seconds()), source: 'AISStream', maxDataAgeSeconds: BOAT_MAX_AGE_SECONDS, status: streamOperations.status(),
      };
    },
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('AIS listener must be a function.');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    status: streamOperations.status,
  };
}
