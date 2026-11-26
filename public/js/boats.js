import { createBoatVoyageView } from './boat-voyage.mjs';
import {
  MMSI_PATTERN,
  escapeHtml as esc,
  isFreshVessel,
  matchesVessel,
  formatEta,
  shipTypeLabel,
  navigationLabel,
  trailSegments,
  timestamp,
} from './boat-utils.mjs';

const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const SHARED_NOTE = 'Saved watches continue on the backend, independently of this browser, until AIS reports Moored after the backend has seen the vessel underway. The observed path is then retained for 1 hour. Up to 200 unique provider target filters are shared by saved watches and live previews.';
const STATIC_NOTE = 'Name, callsign, IMO, ship type, draught, destination and ETA are AIS-reported, not a verified voyage or schedule. ETA has no year. No route, port call or arrival is inferred from the destination.';
const number = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? String(Math.round(value * 10) / 10)
  : '—');

/**
 * @param {{ map: import('leaflet').Map | null,
 *   setStatus?: (text: string, kind: string) => void, notice?: (text: string) => void }} options
 */
export function createBoatMode({
  map: leafletMap,
  setStatus = () => {},
  notice = () => {},
}) {
  const map = leafletMap;
  const $ = (selector) => document.querySelector(selector);
  const panel = $('#boat-panel');
  const list = $('#boat-results');
  const card = $('#boat-card');
  const search = $('#boat-search');
  const input = $('#boat-mmsi');
  const { L } = window;
  const layers = map && L ? L.layerGroup() : null;
  const markers = map && L ? L.layerGroup().addTo(layers) : null;
  const paths = map && L ? L.layerGroup().addTo(layers) : null;
  const renderer = map && L ? L.canvas({ padding: 0.5 }) : null;
  const originalZoom = map
    ? Object.fromEntries(
      ['scrollWheelZoom', 'doubleClickZoom', 'touchZoom'].map((key) => [
        key,
        map.options[key],
      ]),
    )
    : {};
  let enabled = false;
  let tab = 'live';
  let preview = null;
  let viewer = null;
  let selected = null;
  let detail = null;
  let cardOpen = false;
  let following = false;
  let centering = false;
  let cameraIntent = 0;
  let vessels = [];
  let watches = [];
  let liveAvailable = false;
  let renderedSignature = '';
  let message = '';
  let generation = 0;
  let selectionGeneration = 0;
  let read = null;
  let timer = null;
  let watchdog = null;
  let moveTimer = null;
  let retryAt = 0;
  const deleted = new Set();
  const operations = new Map();
  const busy = new Set();
  const active = () => enabled && !document.hidden && navigator.onLine !== false;
  const report = (text) => {
    if (active()) notice(text);
  };
  const status = (text, kind = '') => {
    if (active()) setStatus(text, kind);
  };
  const voyageView = createBoatVoyageView({ isActive: () => enabled, report });
  const itemUrl = (id) => `/api/boat-follows/${encodeURIComponent(id)}`;
  const currentVessels = () => (!active() || !liveAvailable
    ? []
    : (tab === 'saved'
      ? watches.map((watch) => (watch.id === selected && detail ? detail.vessel : watch.vessel))
      : vessels
    ).filter((vessel) => isFreshVessel(vessel)));
  const selectedVessel = () => currentVessels().find((vessel) => vessel.mmsi === selected) || null;

  async function request(url, options = {}, controller = new AbortController()) {
    const deadline = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(url, {
        cache: 'no-store',
        ...options,
        signal: controller.signal,
      });
      const body = response.status === 204 ? null : await response.json();
      if (!response.ok) {
        const retry = Number(
          body?.retryAfter ?? response.headers.get('Retry-After'),
        );
        throw Object.assign(
          new Error(body?.message || `Boat request failed (${response.status}).`),
          {
            delay:
              Number.isFinite(retry) && retry > 0
                ? Math.min(retry * 1000, 2_147_483_647)
                : 10_000,
          },
        );
      }
      return body;
    } finally {
      clearTimeout(deadline);
    }
  }

  function dropViewer() {
    const id = viewer;
    viewer = null;
    // Cleanup is the only request allowed after deactivation. A new lease gets a new ID,
    // so a delayed DELETE can never cancel a subsequently activated view.
    if (id) {
      fetch(`/api/boats/viewers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        keepalive: true,
      }).catch(() => {});
    }
  }

  function invalidate({ drop = false } = {}) {
    generation += 1;
    read?.abort();
    read = null;
    clearTimeout(timer);
    clearTimeout(moveTimer);
    timer = null;
    moveTimer = null;
    if (drop) dropViewer();
  }

  function centerSelected() {
    const vessel = selectedVessel();
    if (!following || !active() || !vessel || centering) return;
    const center = map.getCenter();
    if (
      Math.abs(center.lat - vessel.latitude) < 0.000001
      && Math.abs(center.lng - vessel.longitude) < 0.000001
    ) return;
    centering = true;
    try {
      map.setView([vessel.latitude, vessel.longitude], map.getZoom(), {
        animate: false,
        reset: true,
      });
    } finally {
      centering = false;
    }
  }

  function setFollowing(value) {
    following = Boolean(value && selected && map && active());
    if (map) {
      Object.keys(originalZoom).forEach((key) => {
        map.options[key] = following ? 'center' : originalZoom[key];
      });
    }
    if (following) centerSelected();
  }

  function mapColors() {
    const style = getComputedStyle(document.documentElement);
    const color = (name) => style.getPropertyValue(name).trim();
    return {
      stroke: color('--boat-stroke') || color('--airport'),
      selected: color('--ink'),
      fill: color('--boat') || color('--green'),
      path: color('--boat-path') || color('--airport'),
    };
  }

  function renderPath() {
    paths?.clearLayers();
    const historical = Boolean(detail && Array.isArray(detail.trail));
    const note = $('#boat-history-note');
    if (note) {
      note.hidden = !historical;
      note.textContent = historical
        ? `Saved observed historical path — not a current position or planned route. Gaps are not connected.${detail.sampled ? ' Path has been downsampled.' : ''}${detail.status === 'arrived' ? ` AIS reported Moored after underway; retained until ${timestamp(detail.expiresAt)}.` : ''}`
        : '';
    }
    if (historical && paths) {
      const colors = mapColors();
      trailSegments(detail.trail).forEach((segment) => {
        L.polyline(segment, {
          renderer,
          color: colors.path,
          weight: 3,
          opacity: 0.7,
          dashArray: '5 5',
          interactive: false,
        }).addTo(paths);
      });
    }
  }

  function renderList() {
    const query = search.value;
    const fresh = currentVessels();
    const count = $('#mobile-count');
    if (enabled && count) count.textContent = fresh.length.toLocaleString();
    $('#boat-nearby').setAttribute('aria-pressed', String(tab === 'live'));
    $('#boat-saved').setAttribute('aria-pressed', String(tab === 'saved'));
    const note = $('#boat-mode-note');
    if (note) {
      note.textContent = tab === 'saved'
        ? SHARED_NOTE
        : `${preview ? `Global MMSI preview ${preview}.` : 'Live boats in this map area.'} AISStream observations only; positions expire after 180 seconds. Search filters the loaded name, MMSI, callsign and destination locally.`;
    }
    if (tab === 'saved') {
      const visible = watches.filter((watch) => matchesVessel(
        {
          ...watch.vessel,
          mmsi: watch.id,
          name: watch.label || watch.vessel?.name,
        },
        query,
      ));
      list.innerHTML = visible
        .map(
          (watch) => `<div class="followed-flight">
        <button type="button" class="followed-flight-select${selected === watch.id ? ' active' : ''}" data-boat-watch="${esc(watch.id)}" aria-pressed="${selected === watch.id}">
          <strong>${icon('boat')}${esc(watch.label || watch.id)}</strong><span>${esc(watch.id)} · ${esc(watch.status === 'arrived' ? 'Moored after underway (AIS)' : watch.status)} · ${esc(watch.pointCount)} observed points${isFreshVessel(watch.vessel) && liveAvailable ? ' · current report' : ' · no current position'}</span>
        </button><button type="button" class="text-button" data-remove-boat="${esc(watch.id)}" ${busy.has(watch.id) ? 'disabled' : ''}>Remove</button></div>`,
        )
        .join('')
        || '<p class="list-state">No matching followed boats. Save a nine-digit MMSI, even before its first position is received.</p>';
    } else {
      list.innerHTML = fresh
        .filter((vessel) => matchesVessel(vessel, query))
        .map(
          (
            vessel,
          ) => `<button type="button" class="flight-row${selected === vessel.mmsi ? ' selected' : ''}" data-mmsi="${esc(vessel.mmsi)}" aria-pressed="${selected === vessel.mmsi}">
        <span class="flight-avatar">${icon('boat')}</span><span class="flight-meta"><span class="flight-callsign">${esc(vessel.name || vessel.mmsi)}</span><span class="flight-country">${esc(vessel.mmsi)} · ${esc(navigationLabel(vessel.navigationStatus))}</span></span><span class="flight-numbers"><span>${number(vessel.speed)} <small>kn</small></span><small>${esc(vessel.destination || 'Destination not reported')}</small></span></button>`,
        )
        .join('')
        || `<p class="list-state">${esc(message || (preview ? 'Waiting for a fresh AIS report for this MMSI. A missing position does not confirm arrival.' : 'No fresh observed boats in this area.'))}</p>`;
    }
    if (tab === 'saved' && message) {
      list.insertAdjacentHTML(
        'afterbegin',
        `<p class="list-state" role="status">${esc(message)}</p>`,
      );
    }
  }

  function renderCard() {
    card.hidden = !enabled || !selected || !cardOpen;
    if (card.hidden) return;
    const vessel = selectedVessel();
    const watch = detail || watches.find((watchItem) => watchItem.id === selected);
    const metric = (label, value) => `<div><span class="metric-label">${esc(label)}</span><span class="metric-value">${esc(value)}</span></div>`;
    card.innerHTML = `<div class="detail-header"><span class="flight-avatar">${icon('boat')}</span><div><h2>${esc(vessel?.name || watch?.label || selected)}</h2><p>MMSI ${esc(selected)} · AISStream</p></div><button type="button" id="boat-close" class="icon-button" aria-label="Close vessel details">${icon('close')}</button></div>
      <div class="flight-state"><strong>${esc(vessel ? navigationLabel(vessel.navigationStatus) : 'No fresh position')}</strong><span>${vessel ? esc(timestamp(vessel.observedAt)) : 'No extrapolation'}</span></div>
      ${
  vessel
    ? `<div class="metrics">${metric('Speed (knots)', number(vessel.speed))}${metric('Course (°)', number(vessel.course))}${metric('Heading (°)', number(vessel.heading))}${metric('Draught (m, AIS-reported)', number(vessel.draught))}</div>
      <div class="detail-coordinates"><span>${vessel.latitude.toFixed(4)}°, ${vessel.longitude.toFixed(4)}°</span><span>Observed position</span></div>
      <div class="detail-panel"><p>Callsign: ${esc(vessel.callsign || 'Not reported')} · IMO: ${esc(vessel.imo || 'Not reported')}</p><p>Type: ${esc(shipTypeLabel(vessel.shipType))}</p><p>AIS-reported destination: ${esc(vessel.destination || 'Not reported')}</p><p>AIS-reported ETA: ${esc(formatEta(vessel.eta))}</p></div>`
    : '<p class="history-note">Waiting for a fresh observed position. Historical points are never displayed as a live vessel.</p>'
}
      ${
  watch
    ? `<p class="history-note">${esc(
      (() => {
        if (watch.status === 'arrived') {
          return `AIS reported Moored after backend-observed underway. Retained until ${timestamp(watch.expiresAt)}.`;
        }
        if (watch.status === 'waiting') {
          return 'Saved watch is waiting for its first observed position.';
        }
        return 'Saved backend watch is tracking AIS reports.';
      })(),
    )} ${esc(SHARED_NOTE)}</p>`
    : ''
}
      <div class="follow-controls"><button type="button" id="boat-follow" class="follow-button${following ? ' active' : ''}" aria-pressed="${following}" ${map ? '' : 'disabled'}>${icon('crosshair')}${following ? 'Stop local camera' : 'Follow vessel'}</button><span>${following ? 'Centered · zoom freely' : 'Camera only; does not stop a saved watch'}</span></div>
      <div class="follow-controls"><button type="button" id="boat-save" class="text-button" ${busy.has(selected) ? 'disabled' : ''}>Save to followed boats</button></div>
      <div class="follow-controls"><button type="button" id="boat-voyage" class="text-button">Voyage details · no API key</button></div>
      <p class="history-note">${esc(STATIC_NOTE)}</p><div class="detail-foot"><span>AISStream</span><span>Observed reports only</span></div>`;
  }

  function liveUrl() {
    // Lease identifier only, not an authentication token; HTTP LAN pages may lack randomUUID.
    if (!viewer) {
      viewer = globalThis.crypto?.randomUUID?.()
        || `boat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    }
    const params = new URLSearchParams({ viewer });
    if (preview) params.set('mmsi', preview);
    else {
      const bounds = map?.getBounds();
      if (!bounds) {
        throw new Error(
          'A map is required for nearby boats. You can still find a vessel by MMSI.',
        );
      }
      const south = Math.max(-90, bounds.getSouth());
      const north = Math.min(90, bounds.getNorth());
      // The backend accepts one non-wrapping area, not antimeridian boxes.
      const west = Math.max(-180, bounds.getWest());
      const east = Math.min(180, bounds.getEast());
      if (south >= north || west >= east) throw new Error('Move the map to a non-wrapping area to browse boats.');
      Object.entries({
        lamin: south,
        lamax: north,
        lomin: west,
        lomax: east,
      }).forEach(([key, value]) => params.set(key, String(value)));
    }
    return `/api/boats?${params}`;
  }

  function closeMobile() {
    document.querySelector('.sidebar')?.classList.remove('open');
    const toggle = $('#mobile-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      if (toggle.firstChild?.nodeType === 3) toggle.firstChild.textContent = 'Show boats ';
    }
  }

  const boatLifecycle = {
    renderMarkers() {
      markers?.clearLayers();
      if (!markers) return;
      const colors = mapColors();
      currentVessels().forEach((vessel) => {
        const marker = L.circleMarker([vessel.latitude, vessel.longitude], {
          renderer,
          radius: vessel.mmsi === selected ? 8 : 5,
          weight: 2,
          color: vessel.mmsi === selected ? colors.selected : colors.stroke,
          fillColor: colors.fill,
          fillOpacity: 0.9,
        });
        const label = document.createElement('span');
        label.textContent = `${vessel.name || 'Vessel'} · ${vessel.mmsi}`;
        marker.bindTooltip(label);
        marker.on('click', () => {
          if (active()) boatLifecycle.select(vessel.mmsi);
        });
        marker.addTo(markers);
      });
    },
    render() {
      if (!enabled) return;
      renderList();
      renderCard();
      boatLifecycle.renderMarkers();
      renderedSignature = currentVessels()
        .map((vessel) => vessel.mmsi)
        .join(',');
      centerSelected();
    },
    schedule() {
      clearTimeout(timer);
      if (active()) {
        timer = setTimeout(
          () => {
            boatLifecycle.refresh();
          },
          Math.max(10_000, retryAt - Date.now()),
        );
      }
    },
    async refresh() {
      if (!active() || read) return;
      if (Date.now() < retryAt) {
        boatLifecycle.schedule();
        return;
      }
      clearTimeout(timer);
      const controller = new AbortController();
      read = controller;
      const epoch = generation;
      const selection = selectionGeneration;
      const camera = cameraIntent;
      const id = selected;
      const current = () => active() && epoch === generation && read === controller;
      try {
        if (tab === 'saved') {
          const result = await request('/api/boat-follows', {}, controller);
          if (!current()) return;
          if (!Array.isArray(result?.watches)) throw new Error('Invalid followed boats response.');
          watches = result.watches.filter(
            (watch) => MMSI_PATTERN.test(watch.id) && !deleted.has(watch.id),
          );
          // Fetch detail on every saved refresh, including arrived historical paths.
          if (id && selection === selectionGeneration && !deleted.has(id)) {
            if (!watches.some((watch) => watch.id === id)) {
              detail = null;
              selected = null;
              setFollowing(false);
              renderPath();
            } else {
              const resultItem = await request(itemUrl(id), {}, controller);
              if (
                !current()
                || selection !== selectionGeneration
                || selected !== id
                || deleted.has(id)
              ) return;
              if (resultItem?.id !== id || !Array.isArray(resultItem.trail)) throw new Error('Invalid saved boat detail.');
              const firstDetail = !detail;
              detail = resultItem;
              renderPath();
              if (
                firstDetail
                && map
                && !following
                && cardOpen
                && camera === cameraIntent
              ) {
                const point = isFreshVessel(resultItem.vessel)
                  ? resultItem.vessel
                  : resultItem.trail.at(-1);
                if (
                  point
                  && Number.isFinite(point.latitude)
                  && Number.isFinite(point.longitude)
                ) {
                  map.panTo([point.latitude, point.longitude], { animate: false });
                }
              }
            }
          }
          liveAvailable = true;
          message = '';
          status('Followed boats');
        } else {
          const result = await request(liveUrl(), {}, controller);
          if (!current()) return;
          if (!Array.isArray(result?.vessels)) throw new Error('Invalid boat position response.');
          vessels = result.vessels.filter(
            (vessel) => isFreshVessel(vessel) && (!preview || vessel.mmsi === preview),
          );
          liveAvailable = true;
          message = result.status?.message || '';
          status(
            (() => {
              if (result.status?.configured === false) {
                return 'AIS not configured';
              }
              if (vessels.length) {
                return 'Live boats';
              }
              return 'Waiting for AIS';
            })(),
            (() => {
              if (result.status?.configured === false) {
                return 'offline';
              }
              if (vessels.length) {
                return '';
              }
              return 'waiting';
            })(),
          );
        }
        boatLifecycle.render();
      } catch (error) {
        if (!current()) return;
        liveAvailable = false;
        vessels = [];
        message = error.name === 'AbortError'
          ? 'Boat request timed out. Refresh to try again.'
          : error.message;
        retryAt = Date.now() + (error.delay || 10_000);
        boatLifecycle.render();
        status('Boat data unavailable', 'offline');
        report(message);
      } finally {
        if (read === controller) {
          read = null;
          boatLifecycle.schedule();
        }
      }
    },
    select(id) {
      if (
        !active()
        || !MMSI_PATTERN.test(id)
        || (tab === 'saved' && deleted.has(id))
      ) return;
      voyageView.close();
      invalidate();
      selectionGeneration += 1;
      setFollowing(false);
      selected = id;
      detail = null;
      cardOpen = true;
      renderPath();
      if (tab === 'saved') {
        // Do not reuse a previous summary's position while the new detail is pending.
        liveAvailable = false;
        boatLifecycle.render();
        boatLifecycle.refresh();
      } else {
        boatLifecycle.render();
        const vessel = selectedVessel();
        if (vessel && map) map.panTo([vessel.latitude, vessel.longitude], { animate: false });
        boatLifecycle.schedule();
      }
      closeMobile();
    },
  };

  function changeView(nextTab, mmsi = null, bounds = null) {
    if (!active()) return;
    voyageView.close();
    invalidate({ drop: true });
    selectionGeneration += 1;
    setFollowing(false);
    tab = nextTab;
    preview = mmsi;
    selected = mmsi;
    detail = null;
    cardOpen = Boolean(mmsi);
    vessels = [];
    liveAvailable = false;
    message = '';
    retryAt = 0;
    if (bounds && map) map.fitBounds(bounds, { padding: [30, 60], animate: false });
    renderPath();
    boatLifecycle.render();
    boatLifecycle.refresh();
  }

  async function save(id) {
    if (!active() || !MMSI_PATTERN.test(id)) {
      if (enabled) report('Enter a nine-digit MMSI to save.');
      return;
    }
    if (busy.has(id)) return;
    const epoch = generation;
    const operation = (operations.get(id) || 0) + 1;
    operations.set(id, operation);
    busy.add(id);
    // A deliberate re-save is allowed, but older list reads must not restore a deletion.
    invalidate();
    boatLifecycle.render();
    try {
      const result = await request('/api/boat-follows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mmsi: id }),
      });
      if (operations.get(id) !== operation) return;
      deleted.delete(id);
      if (!enabled || !active() || generation !== epoch + 1) return;
      if (result?.id === id) {
        watches = [...watches.filter((watch) => watch.id !== id), result];
      }
      report(`MMSI ${id} saved. ${SHARED_NOTE}`);
    } catch (error) {
      if (enabled && active() && generation === epoch + 1) {
        report(
          `Could not confirm save: ${error.message} Refresh before retrying; the backend may have saved it.`,
        );
      }
    } finally {
      if (operations.get(id) === operation) busy.delete(id);
      if (enabled) {
        boatLifecycle.render();
        if (active()) boatLifecycle.refresh();
      }
    }
  }

  async function remove(id) {
    if (!active() || !MMSI_PATTERN.test(id) || busy.has(id)) return;
    const operation = (operations.get(id) || 0) + 1;
    operations.set(id, operation);
    busy.add(id);
    deleted.add(id);
    invalidate();
    const epoch = generation;
    watches = watches.filter((watch) => watch.id !== id);
    if (selected === id) {
      selectionGeneration += 1;
      selected = null;
      detail = null;
      cardOpen = false;
      setFollowing(false);
      renderPath();
    }
    boatLifecycle.render();
    try {
      await request(itemUrl(id), { method: 'DELETE' });
      if (operations.get(id) === operation) {
        // Invalidate reads begun during deletion before lifting the tombstone. A
        // later explicit save by another client must be visible on a fresh read.
        invalidate();
        deleted.delete(id);
      }
    } catch (error) {
      if (operations.get(id) === operation) deleted.delete(id);
      if (active() && generation === epoch) {
        report(
          `Could not confirm removal: ${error.message} Refresh to check the backend watch.`,
        );
      }
    } finally {
      if (operations.get(id) === operation) busy.delete(id);
      if (enabled) {
        boatLifecycle.render();
        if (active()) boatLifecycle.refresh();
      }
    }
  }

  function suspend() {
    voyageView.close();
    invalidate({ drop: true });
    setFollowing(false);
    liveAvailable = false;
    vessels = [];
    if (enabled) {
      boatLifecycle.render();
      status(document.hidden ? 'Boat view paused' : 'Offline', 'offline');
    }
  }

  function resume() {
    if (!enabled) return;
    if (!active()) {
      suspend();
      return;
    }
    invalidate();
    retryAt = 0;
    liveAvailable = false;
    boatLifecycle.render();
    boatLifecycle.refresh();
  }

  function setActive(value) {
    if (enabled === Boolean(value)) return;
    enabled = Boolean(value);
    invalidate({ drop: true });
    setFollowing(false);
    liveAvailable = false;
    vessels = [];
    clearInterval(watchdog);
    watchdog = null;
    panel.hidden = !enabled;
    if (!enabled) {
      voyageView.close();
      card.hidden = true;
      markers?.clearLayers();
      layers?.remove();
      renderer?.remove();
      return;
    }
    layers?.addTo(map);
    renderPath();
    boatLifecycle.render();
    // Expiry is independent of network success and the ten-second snapshot cadence.
    watchdog = setInterval(() => {
      if (!active()) return;
      const next = currentVessels()
        .map((vessel) => vessel.mmsi)
        .join(',');
      if (next !== renderedSignature) boatLifecycle.render();
    }, 1000);
    retryAt = 0;
    if (active()) boatLifecycle.refresh();
  }

  panel.addEventListener('click', (event) => {
    if (!active()) return;
    const removeButton = event.target.closest('[data-remove-boat]');
    if (removeButton) {
      remove(removeButton.dataset.removeBoat);
      return;
    }
    const savedRow = event.target.closest('[data-boat-watch]');
    const row = event.target.closest('[data-mmsi]');
    if (savedRow || row) boatLifecycle.select(savedRow?.dataset.boatWatch || row.dataset.mmsi);
  });
  search.addEventListener('input', () => {
    if (enabled) renderList();
  });
  $('#boat-mmsi-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const id = input.value.trim();
    if (!MMSI_PATTERN.test(id)) {
      if (enabled) report('MMSI must contain exactly nine digits.');
      return;
    }
    changeView('live', id);
  });
  $('#boat-nearby').addEventListener('click', () => changeView('live'));
  $('#boat-saved').addEventListener('click', () => changeView('saved'));
  $('#boat-voyage-mmsi').addEventListener('click', () => {
    voyageView.lookup(input.value.trim());
    closeMobile();
  });
  $('#boat-save-mmsi').addEventListener('click', (event) => {
    event.preventDefault();
    save(input.value.trim());
  });
  $('#boat-refresh').addEventListener('click', () => {
    if (active()) boatLifecycle.refresh();
  });
  card.addEventListener('click', (event) => {
    if (!active()) return;
    if (event.target.closest('#boat-close')) {
      cameraIntent += 1;
      cardOpen = false;
      setFollowing(false);
      if (preview) {
        invalidate({ drop: true });
        preview = null;
        vessels = [];
        liveAvailable = false;
        boatLifecycle.render();
        boatLifecycle.refresh();
      } else renderCard();
    } else if (event.target.closest('#boat-follow')) {
      if (!following && tab === 'live' && selected && preview !== selected) {
        invalidate({ drop: true });
        preview = selected;
        setFollowing(true);
        renderCard();
        boatLifecycle.refresh();
      } else {
        setFollowing(!following);
        renderCard();
      }
    } else if (event.target.closest('#boat-voyage')) {
      voyageView.lookup(selected);
      closeMobile();
    } else if (event.target.closest('#boat-save')) save(selected);
  });

  map?.on('movestart zoomstart', () => {
    if (active() && !centering) cameraIntent += 1;
  });
  map?.on('moveend', () => {
    if (!active() || centering) return;
    if (following) {
      centerSelected();
      return;
    }
    if (tab !== 'live' || preview) return;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      if (!active() || following || tab !== 'live' || preview) return;
      invalidate();
      boatLifecycle.refresh();
    }, 400);
  });
  map?.on('zoomend', () => {
    if (active() && following) centerSelected();
  });

  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('offline', resume);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  window.addEventListener('themechange', () => {
    if (active()) {
      boatLifecycle.renderMarkers();
      renderPath();
    }
  });

  return {
    setActive,
    refresh: boatLifecycle.refresh,
    showNearby: (bounds) => changeView('live', null, bounds),
  };
}

export default createBoatMode;
