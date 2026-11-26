import {
  escapeHtml as esc,
  isFreshTimestamp,
  isCurrentFlight,
  ageLabel,
  feet,
  knots,
  kilometers,
  kilometersPerHour,
  number,
} from './flight-utils.mjs';

const REFRESH_MS = 5_000;
const ERROR_RETRY_MS = 15_000;
const DEADLINE_MS = 12_000;
const PREFERRED_KEY = 'waypoint.followed-flight';
const SHARED_NOTE = 'Recordings are shared across all frontends. The backend keeps polling active recordings even when tabs are closed.';
const PHASES = {
  landed: ['Landed', 'Confirmed ground report after observed flight.'],
  lost: ['Lost', 'No current telemetry; the last known position is not live.'],
  cruising: ['Cruising', 'Last 3 altitude observations: trend within ±0.5 m/s.'],
  climbing: ['Climbing', 'Last 3 altitude observations: rising faster than 0.5 m/s.'],
  descending: ['Descending', 'Last 3 altitude observations: falling faster than 0.5 m/s.'],
  unknown: ['Collecting data', 'Requires 3 distinct altitude observations without missing data or gaps.'],
};

/**
 * @typedef {{ icao24: string, callsign?: string, latitude: number, longitude: number,
 *   altitude: number | null, velocity: number | null, lastPosition: number,
 *   lastContact: number, onGround: boolean }} FollowedAircraft
 * @typedef {{ latitude: number, longitude: number, altitude: number | null,
 *   time: number, breakBefore?: boolean }} TrailPoint
 * @typedef {{ kind: 'hex' | 'callsign', value: string }} FollowedTarget
 * @typedef {{ id: string, status: string, trail: TrailPoint[], time?: number,
 *   flight?: FollowedAircraft, lastKnown?: { flight: FollowedAircraft, time: number },
 *   target?: FollowedTarget, trackingTarget?: FollowedTarget, label?: string,
 *   createdAt?: number, expiresAt?: number, pointCount?: number,
 *   lastPollAt?: number, nextPollAt?: number,
 *   lastError?: string, sampled?: boolean, trailUnavailable?: boolean,
 *   phase?: 'landed' | 'lost' | 'cruising' | 'climbing' | 'descending' | null }} FollowedWatch
 */

/**
 * @param {{ onSelect?: (watch: FollowedWatch) => void, onSelecting?: (id: string) => void,
 *   onUpdate?: (watch: FollowedWatch) => void, onRemoved?: (id: string) => void,
 *   onError?: (message: string) => void,
 *   onList?: (watches: FollowedWatch[] | null) => void }} [options]
 */
export function createFollowedFlightsView({
  onSelect,
  onSelecting,
  onUpdate,
  onRemoved,
  onError,
  onList,
} = {}) {
  const tab = /** @type {HTMLButtonElement} */ (
    document.querySelector('#tracking-followed')
  );
  const panel = /** @type {HTMLElement} */ (
    document.querySelector('#followed-panel')
  );
  const refreshButton = document.querySelector('#followed-refresh');
  const list = document.querySelector('#followed-list');
  const note = /** @type {HTMLElement} */ (
    document.querySelector('#followed-detail-note')
  );
  let enabled = false;
  let visible = false;
  let watches = [];
  let selectedId = null;
  let selectedDetail = null;
  let explicitSelection = false;
  let errorMessage = '';
  let generation = 0;
  let read = null;
  let timer = null;
  let readAfter = 0;
  const removing = new Set();
  // A list request started before a deletion must not resurrect its row.
  const removedIds = new Set();

  const available = () => enabled && !document.hidden && navigator.onLine !== false;
  const active = () => available() && visible;
  const validDetail = (detail) => typeof detail?.id === 'string'
    && detail.id.length > 0
    && Array.isArray(detail.trail);
  function preferredId() {
    try {
      return window.localStorage.getItem(PREFERRED_KEY);
    } catch {
      return null;
    }
  }

  function remember(id) {
    try {
      if (id) window.localStorage.setItem(PREFERRED_KEY, id);
      else window.localStorage.removeItem(PREFERRED_KEY);
    } catch {
      /* Storage is optional; the backend owns all recording data. */
    }
  }

  const timestamp = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'unavailable';
    const date = new Date(value * 1000);
    return Number.isNaN(date.getTime())
      ? 'unavailable'
      : date.toISOString().replace('T', ' ');
  };

  function renderNote() {
    note.hidden = !selectedDetail;
    note.textContent = '';
    if (!selectedDetail) return;
    const detail = selectedDetail;
    const messages = [
      detail.trailUnavailable
        ? 'Recorded path unavailable: this flight’s path has not been loaded and updates are unavailable.'
        : `Observed historical path since ${timestamp(detail.createdAt)} — not a live current path.`,
    ];
    if (detail.status === 'waiting') {
      messages.push(
        'Waiting for an observed aircraft matching the target. No assigned aircraft is inferred.',
      );
    }
    if (detail.status === 'landed') {
      messages.push(
        `Landed. Recording retained for 1 hour; expires ${timestamp(detail.expiresAt)}. The backend no longer polls this target after landing.`,
      );
    }
    if (detail.trail?.length) {
      messages.push(
        'Path altitude: green at low altitude, red at 10 km, black at 15 km and above; gray means altitude unknown.',
      );
    }
    if (detail.sampled) messages.push('This historical path has been downsampled.');
    if (detail.lastError) messages.push(String(detail.lastError));
    messages.push(SHARED_NOTE);
    note.textContent = messages.join(' ');
  }

  function presentation(watch) {
    const flight = watch.flight || watch.lastKnown?.flight;
    if (watch.status === 'landed') {
      return {
        state: 'landed',
        phase: 'landed',
        status: 'LANDED · RECORDED',
        metrics: 'Historical path retained for one hour',
      };
    }
    if (!flight || typeof flight.icao24 !== 'string') {
      if (watch.phase === 'lost') {
        return {
          state: 'stale',
          phase: 'lost',
          status: 'NO CURRENT TELEMETRY',
          metrics: 'Historical recording retained',
        };
      }
      return {
        state: 'waiting',
        phase: 'unknown',
        status: 'WAITING',
        metrics: 'No observed aircraft yet',
      };
    }
    const live = available()
      && !errorMessage
      && !watch.lastError
      && watch.flight
      && isFreshTimestamp(watch.time)
      && isCurrentFlight(watch.flight);
    return live
      ? {
        state: 'live',
        phase: flight.onGround === false
          && ['cruising', 'climbing', 'descending'].includes(watch.phase) ? watch.phase : 'unknown',
        status: 'LIVE',
        metrics: `${flight.icao24.toUpperCase()} · ${number(feet(flight.altitude))} ft (${number(kilometers(flight.altitude))} km) · ${number(knots(flight.velocity))} kts (${number(kilometersPerHour(flight.velocity))} km/h)`,
      }
      : {
        state: 'stale',
        phase: 'lost',
        status: 'LAST KNOWN · NOT LIVE',
        metrics: `${flight.icao24.toUpperCase()} · ${ageLabel(Date.now() / 1000 - flight.lastPosition)}`,
      };
  }

  function updateLabels() {
    const buttons = [
      ...(
        list.querySelectorAll('[data-watch-id]')
      ),
    ];
    watches.forEach((watch) => {
      const button = buttons.find(
        (buttonItem) => buttonItem.getAttribute('data-watch-id') === watch.id,
      );
      if (!button) return;
      const info = presentation(watch);
      /** @type {HTMLElement} */ (
        button.closest('.followed-flight')
      ).dataset.watchState = info.state;
      button.querySelector('.followed-status').textContent = info.status;
      button.querySelector('.followed-metrics').textContent = info.metrics;
      const phase = /** @type {HTMLElement} */ (button.querySelector('.followed-phase'));
      phase.dataset.flightPhase = info.phase;
      [phase.textContent, phase.title] = PHASES[info.phase];
    });
  }

  function render() {
    const shared = `<p class="history-note">${esc(SHARED_NOTE)}</p>`;
    if (errorMessage && !watches.length) {
      list.innerHTML = `<p class="list-state" role="alert">${esc(errorMessage)}</p>${shared}`;
    } else if (!watches.length) {
      list.innerHTML = `<p class="list-state">No followed flights recorded.</p>${shared}`;
    } else {
      list.innerHTML = (errorMessage
        ? `<p class="list-state" role="alert">${esc(errorMessage)}</p>`
        : '')
        + watches
          .map((watch) => {
            const label = watch.label || watch.target?.value || watch.id;
            const info = presentation(watch);
            return `<div class="followed-flight" data-watch-state="${info.state}">
          <button type="button" class="followed-flight-select${watch.id === selectedId ? ' active' : ''}" data-watch-id="${esc(watch.id)}" aria-pressed="${watch.id === selectedId}">
            <strong>${esc(label)}</strong>
            <span class="followed-status">${esc(info.status)}</span>
            <span class="followed-phase" data-flight-phase="${info.phase}" title="${esc(PHASES[info.phase][1])}">${esc(PHASES[info.phase][0])}</span>
            <span class="followed-metrics">${esc(info.metrics)}</span>
            <span class="followed-points">${esc(watch.status)} · ${esc(watch.pointCount)} observed points</span>
          </button>
          <button type="button" class="text-button" data-remove-watch="${esc(watch.id)}" aria-label="${esc(`Remove ${label}`)}" ${removing.has(watch.id) ? 'disabled' : ''}>Remove</button>
        </div>`;
          })
          .join('')
        + shared;
    }
    renderNote();
    onList?.(errorMessage ? null : watches);
  }

  function invalidate() {
    generation += 1;
    clearTimeout(timer);
    timer = null;
    read?.controller.abort();
    read = null;
  }

  function retryDelay(response, body) {
    const header = response.headers.get('Retry-After');
    const delays = [];
    if (header !== null) {
      const seconds = Number(header);
      const delay = header.trim() !== '' && Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(header) - Date.now();
      if (Number.isFinite(delay) && delay >= 0) delays.push(delay);
    }
    if (body?.retryAfter != null) {
      const seconds = Number(body.retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) delays.push(seconds * 1000);
    }
    return delays.length ? Math.max(...delays) : ERROR_RETRY_MS;
  }

  async function request(url, options = {}, controller = new AbortController()) {
    const deadline = setTimeout(() => controller.abort(), DEADLINE_MS);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const body = await response.json().catch(() => {
        if (response.ok) {
          throw new Error(
            'The followed flights service returned an invalid response.',
          );
        }
      });
      if (!response.ok) {
        throw Object.assign(
          new Error(
            typeof body?.message === 'string'
              ? body.message
              : `Followed flights request failed (${response.status}).`,
          ),
          {
            status: response.status,
            retryDelay: retryDelay(response, body),
          },
        );
      }
      return body;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(
          'The followed flights request timed out. Its outcome may be unknown; refresh before repeating a save or removal.',
        );
      }
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  function forget(id) {
    if (selectedId === id || preferredId() === id) remember(null);
    watches = watches.filter((watch) => watch.id !== id);
    if (selectedId === id) {
      selectedId = null;
      selectedDetail = null;
      explicitSelection = false;
    }
    onRemoved?.(id);
    render();
  }

  function upsert(detail) {
    if (removedIds.has(detail.id)) return;
    const index = watches.findIndex((watch) => watch.id === detail.id);
    if (index < 0) watches.push(detail);
    else watches[index] = detail;
  }

  const itemUrl = (id) => `/api/followed/${encodeURIComponent(id)}`;

  function refreshDelay() {
    if (errorMessage) return REFRESH_MS;
    return watches.reduce((delay, watch) => {
      if (
        watch.status !== 'tracking'
        || watch.lastError
        || !watch.flight
        || watch.flight.onGround !== false
        || !isFreshTimestamp(watch.time)
        || !isCurrentFlight(watch.flight)
        || !Number.isFinite(watch.lastPollAt)
        || !Number.isFinite(watch.nextPollAt)
      ) return delay;
      const interval = (watch.nextPollAt - watch.lastPollAt) * 1000;
      return interval > 0 && Number.isFinite(interval) ? Math.min(delay, interval) : delay;
    }, REFRESH_MS);
  }

  const polling = {
    schedule(delay = refreshDelay()) {
      clearTimeout(timer);
      timer = null;
      if (active()) {
        // Bound long Retry-After values to the browser's maximum timer duration.
        timer = setTimeout(
          () => {
            polling.performRead();
          },
          Math.min(2_147_483_647, Math.max(delay, readAfter - Date.now())),
        );
      }
    },
    async performRead(detailOnly = false, restoring = false) {
      const eligible = () => (restoring ? available() && !visible : active());
      if (!eligible()) return null;
      if (Date.now() < readAfter) {
        polling.schedule(readAfter - Date.now());
        return null;
      }
      if (read) return read.promise;
      clearTimeout(timer);
      const token = { generation, controller: new AbortController(), promise: null };
      read = token;
      const current = () => read === token && token.generation === generation && eligible();
      token.promise = (async () => {
        try {
          if (!detailOnly) {
            const result = await request(
              '/api/followed?trails=1',
              { cache: 'no-store' },
              token.controller,
            );
            if (!current()) return null;
            if (
              !Array.isArray(result?.watches)
              || result.watches.some(
                (watch) => typeof watch?.id !== 'string'
                  || !watch.id
                  || !Array.isArray(watch.trail),
              )
            ) {
              throw new Error('The followed flights list is invalid.');
            }
            watches = result.watches.filter((watch) => !removedIds.has(watch.id));
            errorMessage = '';
            if (restoring) {
              const preferred = preferredId();
              const newest = [...watches].sort(
                (a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0),
              );
              selectedId = watches.find((watch) => watch.id === preferred)?.id
                ?? newest.find((watch) => watch.status !== 'landed')?.id
                ?? newest[0]?.id
                ?? null;
              selectedDetail = null;
              explicitSelection = false;
              if (!selectedId) remember(null);
            } else if (
              selectedId
              && !watches.some((watch) => watch.id === selectedId)
            ) {
              const target = selectedDetail?.trackingTarget;
              const canonical = target?.kind === 'hex' && typeof target.value === 'string'
                ? watches.find(
                  (watch) => watch.trackingTarget?.kind === 'hex'
                        && typeof watch.trackingTarget.value === 'string'
                        && watch.trackingTarget.value.toLowerCase()
                          === target.value.toLowerCase(),
                )
                : null;
              if (canonical) {
                selectedId = canonical.id;
                selectedDetail = null;
                remember(selectedId);
              } else forget(selectedId);
            }
            if (!current()) return null;
            render();
            // Full collection reads already include the selected watch and its path.
            const selected = watches.find((watch) => watch.id === selectedId);
            if (
              !restoring
              && !explicitSelection
              && selectedDetail
              && validDetail(selected)
            ) {
              selectedDetail = selected;
              renderNote();
              onUpdate?.(selected);
              return selected;
            }
          }
          const id = selectedId;
          if (
            id
            && (explicitSelection
              || selectedDetail?.trailUnavailable
              || selectedDetail?.status !== 'landed')
          ) {
            let detail;
            try {
              detail = await request(
                itemUrl(id),
                { cache: 'no-store' },
                token.controller,
              );
            } catch (error) {
              if (current() && error.status === 404) forget(id);
              throw error;
            }
            if (!current() || selectedId !== id) return null;
            if (removedIds.has(id)) return null;
            if (!validDetail(detail) || detail.id !== id) throw new Error('The followed flight detail is invalid.');
            const selecting = explicitSelection;
            explicitSelection = false;
            selectedDetail = detail;
            upsert(detail);
            errorMessage = '';
            render();
            if (restoring || selecting) remember(id);
            if (!restoring) {
              if (selecting) onSelect?.(detail);
              else onUpdate?.(detail);
            }
            return detail;
          }
          if (
            !detailOnly
            && id
            && !explicitSelection
            && selectedDetail?.status === 'landed'
          ) {
            onUpdate?.(selectedDetail);
            return selectedDetail;
          }
          return null;
        } catch (error) {
          if (!current()) return null;
          readAfter = Date.now() + (error.retryDelay ?? ERROR_RETRY_MS);
          errorMessage = error.message || 'Unable to read followed flights.';
          render();
          onError?.(errorMessage);
          return null;
        } finally {
          if (read === token) {
            read = null;
            polling.schedule();
          }
        }
      })();
      return token.promise;
    },
  };

  function restore() {
    if (!available() || visible) return Promise.resolve(null);
    invalidate();
    return polling.performRead(false, true);
  }

  function select(id) {
    invalidate();
    selectedId = String(id);
    if (!available() || Date.now() < readAfter) {
      const cached = selectedDetail?.id === selectedId
        ? selectedDetail
        : watches.find((watch) => watch.id === selectedId);
      if (cached) {
        selectedDetail = validDetail(cached)
          ? cached
          : { ...cached, trail: [], trailUnavailable: true };
        explicitSelection = false;
        remember(selectedId);
        render();
        onSelect?.(selectedDetail);
        polling.schedule();
        return Promise.resolve(selectedDetail);
      }
    }
    selectedDetail = null;
    explicitSelection = true;
    onSelecting?.(selectedId);
    render();
    return polling.performRead(true);
  }

  async function add(target, label) {
    const intent = generation;
    try {
      const detail = await request('/api/followed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: target.kind,
          value: target.value,
          ...(label === undefined ? {} : { label }),
        }),
      });
      if (!validDetail(detail)) throw new Error('The followed flight detail is invalid.');
      upsert(detail);
      if (intent === generation && !removedIds.has(detail.id)) {
        invalidate();
        selectedId = detail.id;
        remember(detail.id);
        selectedDetail = detail;
        explicitSelection = false;
        errorMessage = '';
        polling.schedule();
      }
      render();
      return detail;
    } catch (error) {
      if (intent === generation) {
        errorMessage = error.message || 'Unable to save the followed flight.';
        render();
        onError?.(errorMessage);
      }
      throw error;
    }
  }

  async function remove(id) {
    if (removing.has(id)) return;
    const intent = generation;
    removing.add(id);
    render();
    function removed() {
      const wasSelected = selectedId === id;
      if (intent === generation) errorMessage = '';
      if (wasSelected) invalidate();
      removedIds.add(id);
      forget(id);
      if (wasSelected) polling.schedule();
    }
    try {
      await request(itemUrl(id), { method: 'DELETE' });
      removed();
    } catch (error) {
      if (error.status === 404) {
        removed();
      } else if (intent === generation) {
        errorMessage = error.message || 'Unable to remove the followed flight.';
        onError?.(errorMessage);
      }
    } finally {
      removing.delete(id);
      render();
    }
  }

  function environmentChanged() {
    panel.hidden = !enabled || !visible;
    invalidate();
    if (active()) polling.performRead();
  }

  function setEnabled(value) {
    enabled = Boolean(value);
    tab.hidden = !enabled;
    environmentChanged();
  }

  function setVisible(value, initialDetail) {
    visible = Boolean(value);
    if (visible && validDetail(initialDetail) && !removedIds.has(initialDetail.id)) {
      invalidate();
      panel.hidden = !enabled || !visible;
      selectedId = initialDetail.id;
      selectedDetail = initialDetail;
      explicitSelection = false;
      errorMessage = '';
      remember(initialDetail.id);
      upsert(initialDetail);
      render();
      polling.schedule();
    } else environmentChanged();
  }

  refreshButton.addEventListener('click', () => {
    polling.performRead();
  });
  list.addEventListener('click', (event) => {
    const { target: eventTarget } = event;
    const target = /** @type {Element} */ (eventTarget);
    const removeButton = /** @type {HTMLButtonElement} */ (
      target.closest('[data-remove-watch]')
    );
    if (removeButton && list.contains(removeButton)) {
      remove(removeButton.dataset.removeWatch);
      return;
    }
    const selectButton = /** @type {HTMLButtonElement} */ (
      target.closest('[data-watch-id]')
    );
    if (selectButton && list.contains(selectButton)) select(selectButton.dataset.watchId);
  });
  document.addEventListener('visibilitychange', environmentChanged);
  window.addEventListener('online', environmentChanged);
  window.addEventListener('offline', environmentChanged);
  tab.hidden = true;
  panel.hidden = true;
  render();

  return {
    setEnabled,
    setVisible,
    add,
    refresh: polling.performRead,
    select,
    restore,
    updateLabels,
  };
}

export default createFollowedFlightsView;
