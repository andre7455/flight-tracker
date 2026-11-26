import { createAirportExplorer } from './airports.js';
import { createAircraftPhotos } from './aircraft-photo.mjs';
import { createTripFinder } from './trip.js';
import { createAircraftMap } from './aircraft-map.js';
import { createFlightDetails } from './flight-details.js';
import { createFollowedFlightsView } from './followed-flights.js';
import { createFollowedFocus } from './followed-focus.mjs';
import { createFlightItineraryView } from './flight-itinerary.mjs';
import { createBoatMode } from './boats.js';
import {
  escapeHtml as esc,
  feet,
  knots,
  kilometers,
  kilometersPerHour,
  number,
  flightName,
  ageLabel,
  filterFlights,
  bboxForBounds,
  isFreshTimestamp,
  isCurrentFlight,
  updateSelectedTrail,
  followedAircraft,
} from './flight-utils.mjs';

const $ = (selector) => document.querySelector(selector);
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const aircraftPhotos = createAircraftPhotos();
const LIVE_REFRESH_MS = 15_000;
const MISSING_TARGET_RETRY_MS = 60_000;
const ERROR_RETRY_MS = 30_000;
const MIN_REQUEST_GAP_MS = 1_100;
const MAP_DEBOUNCE_MS = 700;

const state = {
  boatMode: false,
  personal: true,
  target: null,
  targetLabel: null,
  followedEnabled: true,
  followSaving: false,
  savedMode: false,
  savedWatch: null,
  savedDetailClosed: false,
  savedCameraFollow: false,
  savedFleet: [],
  savedAvailable: true,
  savedMembers: '',
  savedOverview: true,
  savedFraming: false,
  source: 'OpenSky Network',
  flights: [],
  visible: [],
  selected: null,
  following: false,
  filter: 'all',
  query: '',
  sort: 'callsign',
  time: null,
  error: null,
  loading: true,
  nextFetch: 0,
  limit: 100,
  tab: 'position',
  trails: new Map(),
  historyEnabled: false,
};
let map;
let mapView;
let airportExplorer;
let tripFinder;
let followedView;
let followedFocus;
let flightItinerary;
let boatController;
let timer;
let moveTimer;
let request;
let refreshInterval = LIVE_REFRESH_MS;
let generation = 0;
let lastRequestAt = 0;
let modeChosen = false;
const pendingFollows = new Map();

function notice(message) {
  $('#notice-text').textContent = message;
  $('#notice').hidden = !message;
}

function setStatus(text, kind = '') {
  $('#live-label').textContent = text;
  $('#live-badge').className = `live-badge ${kind}`;
}

function renderList() {
  state.visible = (() => {
    if (state.savedMode) {
      return state.flights;
    }
    if (state.following) {
      return state.flights.filter((flight) => flight.icao24 === state.selected);
    }
    return filterFlights(state.flights, state.query, state.filter, state.sort);
  })();
  $('#list-heading-label').textContent = (() => {
    if (state.savedMode) {
      return 'FOLLOWED AIRCRAFT';
    }
    if (state.personal) {
      return 'YOUR AIRCRAFT';
    }
    if (state.following) {
      return 'FOLLOWING AIRCRAFT';
    }
    return 'IN THIS AREA';
  })();
  const count = state.visible.length;
  $('#flight-count').textContent = count.toLocaleString();
  $('#mobile-count').textContent = count.toLocaleString();
  const list = $('#flight-list');
  if (!count) {
    let title = 'A quieter patch of sky';
    let text = 'No aircraft are reported in this area. Try a different region or zoom out.';
    if (state.savedMode) {
      title = state.savedWatch
        ? 'No current aircraft position'
        : 'Choose a followed flight';
      text = state.savedWatch
        ? 'The recorded path contains historical observations. No last-known aircraft position is displayed as live.'
        : 'Select a shared recording above to view its aircraft and observed path.';
    } else if (state.personal && !state.target) {
      title = 'Track just your flight';
      text = 'Find a flight number or enter a known aircraft above. No flight-position API calls are made until you start tracking.';
    } else if (state.personal && !state.error && !state.loading) {
      title = 'Waiting for a current position';
      text = 'Your aircraft is not currently reporting a fresh position in this feed. This does not confirm a delay, cancellation, or landing. Tracking will keep checking only this aircraft.';
    } else if (state.error) {
      title = 'Live flight data unavailable';
      text = state.error;
    } else if (state.query || state.filter !== 'all') {
      title = 'No matching aircraft';
      text = 'Try a different callsign or country, or clear your filters. Search covers the current map area.';
    } else if (state.loading && !state.time) {
      title = 'Looking up…';
      text = state.personal
        ? 'Looking for a current report from your aircraft.'
        : 'Connecting to OpenSky Network.';
    }

    list.innerHTML = `<div class="list-state">${state.loading ? '<span class="loading-ring"></span>' : icon('globe')}<h2>${esc(title)}</h2><p>${esc(text)}</p></div>`;
  } else {
    list.innerHTML = state.visible
      .slice(0, state.limit)
      .map(
        (flight) => `<button class="flight-row${state.selected === flight.icao24 ? ' selected' : ''}${flight.stale ? ' stale-aircraft' : ''}" data-icao="${esc(flight.icao24)}" aria-label="View ${esc(flightName(flight))}" aria-pressed="${state.selected === flight.icao24}"><span class="flight-avatar">${icon('plane')}</span><span class="flight-meta"><span class="flight-callsign">${esc(flightName(flight))}</span><span class="flight-country">${flight.stale ? `Last known · ${ageLabel(Date.now() / 1000 - flight.lastPosition)}` : esc(flight.country || 'Unknown registration country')}</span></span><span class="flight-numbers"><span>${(() => {
          if (flight.stale) {
            return 'LAST KNOWN';
          }
          if (flight.onGround) {
            return 'On ground';
          }
          return `${number(feet(flight.altitude))} <small>ft · ${number(kilometers(flight.altitude))} km</small>`;
        })()}</span><small>${flight.stale ? 'Not live' : `${number(knots(flight.velocity))} kts · ${number(kilometersPerHour(flight.velocity))} km/h`}</small></span></button>`,
      )
      .join('');
    if (count > state.limit) {
      list.insertAdjacentHTML(
        'beforeend',
        `<div class="list-state" style="padding:18px"><p>Showing ${state.limit} of ${count.toLocaleString()} aircraft</p><button class="text-button" id="show-more">Show 100 more</button></div>`,
      );
    }
  }
  mapView?.redraw();
}

function updateTrail() {
  if (state.savedMode) {
    mapView?.setTrails(state.savedFleet);
    return;
  }
  updateSelectedTrail(state.trails, state.flights, state.selected);
  mapView?.setTrail(state.trails.get(state.selected) || []);
}

function setFollowMode(enabled) {
  state.following = Boolean(enabled && map && state.selected);
  mapView?.setFollowing(state.following);
}

const {
  render: renderDetail,
  loadMetadata,
  loadHistory,
} = createFlightDetails({
  getState: () => state,
  hasMap: () => Boolean(map),
  photos: aircraftPhotos,
});

function clearLiveData(message, status = 'UNAVAILABLE') {
  setFollowMode(false);
  state.flights = [];
  state.visible = [];
  state.selected = null;
  state.time = null;
  if (state.savedMode) state.savedFleet = [];
  state.trails.clear();
  state.error = message;
  mapView?.clear();
  $('#update-label').textContent = 'No current flight data';
  $('#footer-dot').style.background = '#b77e70';
  setStatus(status, 'offline');
  notice(`${message} No aircraft are displayed.`);
  renderList();
  renderDetail();
  updateTrail();
}

function savedFleetPositions() {
  return [
    ...state.flights,
    ...state.savedFleet.flatMap((watch) => watch.trail || []),
  ].filter(
    (point) => Number.isFinite(point.latitude)
      && Math.abs(point.latitude) <= 90
      && Number.isFinite(point.longitude)
      && Math.abs(point.longitude) <= 180,
  );
}

function savedFleetPadding() {
  if (followedFocus?.active) return { paddingTopLeft: [25, 55], paddingBottomRight: [25, 100] };
  let bottomRight = [370, 60];
  if (matchMedia('(max-width: 760px)').matches) {
    const card = $('#detail-card');
    const bottom = card.hidden
      ? 60
      : map.getContainer().getBoundingClientRect().bottom
        - card.getBoundingClientRect().top
        + 20;
    bottomRight = [50, Math.min(bottom, map.getSize().y - 100)];
  }
  return { paddingTopLeft: [50, 60], paddingBottomRight: bottomRight };
}

function savedFleetOutsideView() {
  if (!map) return false;
  const {
    paddingTopLeft: [left, top],
    paddingBottomRight: [right, bottom],
  } = savedFleetPadding();
  const size = map.getSize();
  return savedFleetPositions().some((position) => {
    const point = map.latLngToContainerPoint([
      position.latitude,
      position.longitude,
    ]);
    return (
      point.x < left
      || point.x > size.x - right
      || point.y < top
      || point.y > size.y - bottom
    );
  });
}

function showSavedFleet() {
  state.savedCameraFollow = false;
  state.savedOverview = true;
  setFollowMode(false);
  renderDetail();
  const positions = savedFleetPositions();
  if (map && positions.length) {
    state.savedFraming = true;
    try {
      map.fitBounds(
        positions.map((point) => [point.latitude, point.longitude]),
        {
          ...savedFleetPadding(),
          maxZoom: state.flights.length > 1 ? 12 : 7,
          animate: false,
        },
      );
    } finally {
      state.savedFraming = false;
    }
  }
}

function updateSavedStatus() {
  const stale = state.flights.filter((flight) => flight.stale).length;
  const live = state.flights.length - stale;
  $('#followed-focus-status').textContent = `${state.error ? `${state.error} ` : ''}${live} live · ${stale} last known · ${state.savedFleet.length} saved. Screen checks every 5s; provider checks every 15s when airborne, slower during gaps or cooldowns.`;
  $('#last-known-legend').hidden = !stale;
  setStatus(
    (() => {
      if (stale) {
        if (live) {
          return 'LIVE + LAST KNOWN';
        }
        return 'LAST KNOWN · NOT LIVE';
      }
      if (live) {
        return 'LIVE DATA';
      }
      if (state.savedWatch?.status === 'landed') {
        return 'LANDED · RECORDED';
      }
      return 'NO CURRENT POSITION';
    })(),
    stale || !live ? 'waiting' : '',
  );
  $('#update-label').textContent = (() => {
    if (stale) {
      return `${live} live · ${stale} last known (red)`;
    }
    if (live) {
      return `Updated ${ageLabel(Date.now() / 1000 - state.time)}`;
    }
    return 'Recorded path · no current aircraft position';
  })();
  $('#footer-dot').style.background = stale ? 'var(--aircraft-stale)' : '';
  notice(
    state.error
      || state.savedWatch?.lastError
      || (stale
        ? 'Red aircraft show last-known positions, not live locations. Updates are missing; positions are not extrapolated.'
        : ''),
  );
}

function renderSavedFleet() {
  state.flights = followedAircraft(state.savedFleet, state.savedAvailable);
  state.time = state.flights.length
    ? Math.max(...state.flights.map((flight) => flight.snapshotTime))
    : null;
  state.selected = (!state.savedDetailClosed
      && state.flights.find(
        (flight) => flight.watchId === state.savedWatch?.id
          || flight.icao24
            === (state.savedWatch?.flight || state.savedWatch?.lastKnown?.flight)
              ?.icao24,
      )?.icao24)
    || null;
  setFollowMode(Boolean(state.selected && state.savedCameraFollow));
  renderDetail();
  const members = state.savedFleet
    .map((watch) => watch.id)
    .sort()
    .join(',');
  if (
    members
    && !state.savedCameraFollow
    && (members !== state.savedMembers
      || (state.savedOverview && savedFleetOutsideView()))
  ) showSavedFleet();
  state.savedMembers = members;
  renderList();
  updateTrail();
  updateSavedStatus();
  mapView?.centerOnSelected();
}

function updateClock() {
  $('#utc-clock').textContent = `${new Date().toISOString().slice(11, 19)} UTC`;
  if (state.boatMode) return;
  if (state.savedMode) {
    followedView?.updateLabels();
    const flights = followedAircraft(state.savedFleet, state.savedAvailable);
    if (
      flights.some((flight, index) => flight.stale !== state.flights[index]?.stale)
    ) renderSavedFleet();
    else if (flights.some((flight) => flight.stale)) {
      renderList();
      renderDetail();
      updateSavedStatus();
    }
    return;
  }
  if (state.time == null) return;
  if (!isFreshTimestamp(state.time)) {
    clearLiveData(
      'The flight feed has expired (30-second freshness limit). Waiting for a current update.',
    );
    return;
  }
  const current = state.flights.filter((flight) => isCurrentFlight(flight));
  if (current.length !== state.flights.length) {
    state.flights = current;
    mapView?.clear();
    if (!current.some((flight) => flight.icao24 === state.selected)) {
      const wasFollowing = state.following;
      setFollowMode(false);
      state.selected = null;
      if (wasFollowing) {
        notice(
          'The aircraft’s position expired. Following stopped; no last-known position is retained.',
        );
      }
    }
    renderList();
    renderDetail();
    updateTrail();
  }
  $('#update-label').textContent = `Updated ${ageLabel(Date.now() / 1000 - state.time)}`;
}

function setLoading(loading) {
  state.loading = loading;
  $('#refresh-button').disabled = loading;
}

function cancelPendingRefresh() {
  // A response from the previous mode must never repopulate the current view.
  generation += 1;
  request?.abort();
  request = null;
  clearTimeout(timer);
  clearTimeout(moveTimer);
  setLoading(false);
}

function queryBbox() {
  if (state.following && state.selected) {
    return new URLSearchParams({ icao24: state.selected }).toString();
  }
  const bounds = map
    ? bboxForBounds(map.getBounds())
    : {
      lamin: 34,
      lamax: 72,
      lomin: -25,
      lomax: 45,
    };
  return new URLSearchParams(
    Object.entries(bounds).map(([key, value]) => [key, String(value)]),
  ).toString();
}

const polling = {
  schedule(delay = refreshInterval) {
    clearTimeout(timer);
    if (state.boatMode || state.savedMode) return;
    if (state.personal && !state.target) return;
    if (!document.hidden) {
      timer = setTimeout(
        polling.refresh,
        Math.max(delay, state.nextFetch - Date.now(), 1000),
      );
    }
  },
  async refresh() {
    clearTimeout(timer);
    if (document.hidden) return;
    if (state.boatMode) {
      await boatController.refresh();
      return;
    }
    if (state.savedMode) {
      await followedView.refresh();
      return;
    }
    if (state.personal && !state.target) {
      setLoading(false);
      setStatus('READY');
      $('#update-label').textContent = 'No flight is being tracked';
      renderList();
      return;
    }
    if (state.nextFetch > Date.now()) {
      polling.schedule(state.nextFetch - Date.now());
      return;
    }
    const requestGap = MIN_REQUEST_GAP_MS - (Date.now() - lastRequestAt);
    if (requestGap > 0) {
      polling.schedule(requestGap);
      return;
    }
    lastRequestAt = Date.now();
    request?.abort();
    generation += 1;
    const id = generation;
    request = new AbortController();
    setLoading(true);
    if (!state.time) renderList();
    try {
      const endpoint = state.personal
        ? `/api/target?${new URLSearchParams(state.target)}`
        : `/api/flights?${queryBbox()}`;
      const response = await fetch(endpoint, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(16000)]),
      });
      const data = await response.json();
      if (id !== generation) return;
      if (!response.ok) {
        state.nextFetch = Date.now() + Math.max(15, Number(data.retryAfter) || 30) * 1000;
        throw new Error(data.message || 'Flight data is temporarily unavailable.');
      }
      if (
        data.stale
        || !isFreshTimestamp(data.time)
        || !Array.isArray(data.flights)
      ) {
        throw new Error('The provider did not supply a current flight snapshot.');
      }
      state.loading = false;
      state.source = data.source || (state.personal ? 'ADSB.lol' : 'OpenSky Network');
      const followed = !state.personal && state.following ? state.selected : null;
      state.flights = data.flights.filter(
        (flight) => isCurrentFlight(flight) && (!followed || flight.icao24 === followed),
      );
      state.time = data.time;
      state.error = null;
      const lostFollow = followed && !state.flights.some((flight) => flight.icao24 === followed);
      if (!state.flights.some((flight) => flight.icao24 === state.selected)) {
        setFollowMode(false);
        state.selected = null;
      }
      state.nextFetch = data.retryAfter
        ? Date.now() + Math.max(15, data.retryAfter) * 1000
        : 0;

      if (state.personal) {
        const aircraft = state.flights[0];
        if (aircraft) {
          const firstMatch = state.target.kind !== 'hex'
            || state.target.value.toLowerCase() !== aircraft.icao24;
          state.target = { kind: 'hex', value: aircraft.icao24 };
          tripFinder.watching(state.target, aircraft.icao24);
          state.selected = aircraft.icao24;
          if (firstMatch) {
            airportExplorer?.close();
            state.tab = 'position';
          }
          // Resume following after a coverage gap, but allow zoom/pan after Stop following.
          if (firstMatch || !$('#detail-card').hasChildNodes()) setFollowMode(true);
        } else {
          mapView?.clear();
          state.nextFetch = Math.max(
            state.nextFetch,
            Date.now() + MISSING_TARGET_RETRY_MS,
          );
        }
      }
      setStatus(
        state.personal && !state.flights.length
          ? 'NO CURRENT POSITION'
          : 'LIVE DATA',
        state.personal && !state.flights.length ? 'waiting' : '',
      );
      $('#footer-dot').style.background = '';
      notice(
        lostFollow
          ? 'The aircraft no longer has a current position. Following stopped; no last-known position is retained.'
          : '',
      );
      renderList();
      renderDetail();
      updateTrail();
      mapView?.centerOnSelected();
      if (state.tab === 'aircraft' && state.selected) loadMetadata();
    } catch (error) {
      if (id !== generation || error.name === 'AbortError') return;
      state.loading = false;
      state.error = (() => {
        if (error.name === 'TimeoutError') {
          return 'The flight-data request timed out. Retrying automatically.';
        }
        if (error.message === 'Failed to fetch') {
          return 'Could not reach the server. Check your connection; retrying automatically.';
        }
        return error.message;
      })();
      state.nextFetch = Math.max(
        state.nextFetch,
        Date.now() + (state.personal ? MISSING_TARGET_RETRY_MS : ERROR_RETRY_MS),
      );
      clearLiveData(`${state.error} Updates will resume automatically.`);
      if (state.personal && state.target) {
        tripFinder.watching(
          state.target,
          null,
          `${state.error} Only this aircraft will be retried after the cooldown.`,
        );
      }
    } finally {
      if (id === generation) {
        setLoading(false);
        updateClock();
        polling.schedule();
      }
    }
  },
};

function refreshTrackingMode() {
  cancelPendingRefresh();
  polling.refresh();
}

function updateSaveButton() {
  $('#followed-fullscreen').hidden = !state.followedEnabled;
  $('#save-followed').hidden = !state.followedEnabled || !state.target || state.savedMode;
}

function stopPersonalTracking() {
  modeChosen = true;
  cancelPendingRefresh();
  state.target = null;
  state.targetLabel = null;
  clearLiveData('No flight is being tracked.', 'READY');
  setStatus('READY');
  notice('');
  $('#refresh-button').disabled = false;
  tripFinder?.watching(null);
  updateSaveButton();
}

function deselectFlight() {
  if (state.savedMode) {
    state.savedDetailClosed = true;
    state.savedCameraFollow = false;
    setFollowMode(false);
    state.selected = null;
    renderDetail();
    renderList();
    updateTrail();
    return;
  }
  if (state.personal) {
    stopPersonalTracking();
    return;
  }
  const wasFollowing = state.following;
  setFollowMode(false);
  state.selected = null;
  renderDetail();
  renderList();
  updateTrail();
  if (wasFollowing) refreshTrackingMode();
}

function selectFlight(icao, pan = true) {
  if (state.savedMode) {
    const watch = state.savedFleet.find(
      (watchItem) => watchItem.id
        === state.flights.find((flight) => flight.icao24 === icao)?.watchId,
    );
    if (watch) followedView.select(watch.id);
    return;
  }
  const flight = state.flights.find((f) => f.icao24 === icao);
  if (!flight) return;
  airportExplorer?.close();
  if (state.selected !== icao) setFollowMode(false);
  state.selected = icao;
  state.savedDetailClosed = false;
  if (state.savedMode) state.savedCameraFollow = true;

  state.tab = 'position';

  document.querySelector('.sidebar').classList.remove('open');
  $('#mobile-toggle').setAttribute('aria-expanded', 'false');
  $('#mobile-toggle').firstChild.textContent = 'Show flights ';
  renderList();
  renderDetail();
  updateTrail();
  if (pan && map) map.panTo([flight.latitude, flight.longitude], { animate: true });
}

function handleMapViewChange(type) {
  if (state.boatMode) return;
  if (state.savedMode) {
    if (type === 'movestart' && !state.savedFraming) state.savedOverview = false;
    if (state.following) mapView?.centerOnSelected();
    else if (type === 'resize' && state.savedOverview) showSavedFleet();
    return;
  }
  if (type === 'movestart') {
    if (!state.personal && !state.following) {
      clearTimeout(timer);
      clearTimeout(moveTimer);
    }
    return;
  }
  if (state.following) {
    mapView?.centerOnSelected();
    return;
  }
  if (state.personal) return;
  clearTimeout(moveTimer);
  moveTimer = setTimeout(polling.refresh, MAP_DEBOUNCE_MS);
}

function setupMap() {
  mapView = createAircraftMap({
    getFlights: () => state.visible,
    getSelected: () => state.selected,
    getSnapshotTime: () => state.time,
    onSelect: (icao) => selectFlight(icao, false),
    onViewChange: handleMapViewChange,
    notice,
  });
  if (!mapView) return;
  map = mapView.map;
  airportExplorer = createAirportExplorer({ map, onSelectAirport: deselectFlight });
}

function applySavedWatch(watch, firstSelection = false) {
  if (firstSelection) {
    airportExplorer?.close();
    state.savedDetailClosed = false;
    state.savedCameraFollow = false;
    state.tab = 'position';
    showSavedFleet();
  }
  state.savedWatch = watch;
  flightItinerary?.select(watch);
  state.source = 'ADSB.lol';
  setLoading(false);
  renderSavedFleet();
}

function openFollowedMode(watch = null) {
  if (!state.followedEnabled) return;
  if (state.savedMode && !watch) {
    showSavedFleet();
    followedView.refresh();
    return;
  }
  modeChosen = true;
  cancelPendingRefresh();
  state.target = null;
  state.personal = true;
  state.savedMode = true;
  document.body.classList.add('followed-mode');
  mapView?.setFleetView(true);
  state.savedAvailable = true;
  state.savedWatch = null;
  state.savedDetailClosed = false;
  state.savedCameraFollow = false;
  state.savedMembers = '';
  state.query = '';
  state.filter = 'all';
  tripFinder.setMode(true, true);
  tripFinder.watching(null);
  updateSaveButton();
  clearLiveData('Choose a shared recording to view its observed path.', 'READY');
  notice('');
  followedView.setVisible(true, watch);
  if (watch) applySavedWatch(watch, true);
}

async function restoreFollowedFlights() {
  if (modeChosen || !state.followedEnabled || state.boatMode || document.hidden) return;
  const watch = await followedView.restore();
  if (!modeChosen && watch) openFollowedMode(watch);
}

function resumeFlightView() {
  if (state.boatMode || state.savedMode) return;
  if (!modeChosen && state.followedEnabled) {
    queueMicrotask(() => {
      restoreFollowedFlights();
    });
  } else polling.refresh();
}

function leaveSavedMode() {
  flightItinerary?.reset();
  followedFocus?.exit();
  followedView?.setVisible(false);
  state.savedMode = false;
  document.body.classList.remove('followed-mode');
  setFollowMode(false);
  mapView?.setFleetView(false);
  state.savedWatch = null;
  state.savedDetailClosed = false;
  state.savedFleet = [];
  state.savedMembers = '';
  $('#last-known-legend').hidden = true;
}

function changeTrackingMode(personal) {
  leaveSavedMode();
  stopPersonalTracking();
  state.personal = personal;
  tripFinder.setMode(personal);
  state.error = null;
  state.query = '';
  state.filter = 'all';
  $('#search').value = '';
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('.filter[data-filter]')
  ).forEach((button) => {
    const active = button.dataset.filter === 'all';
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  renderList();
  if (!personal) polling.refresh();
}

function saveFollowedFlight() {
  const { target } = state;
  if (!target || !state.followedEnabled) return Promise.resolve(null);
  const key = `${target.kind}:${target.value.toLowerCase()}`;
  if (pendingFollows.has(key)) return pendingFollows.get(key);
  const label = state.targetLabel || $('#trip-query').value.trim() || target.value;
  const button = $('#save-followed');
  const status = $('#followed-save-status');
  state.followSaving = true;
  button.disabled = true;
  status.hidden = false;
  status.textContent = 'Saving a shared backend recording…';
  const operation = (async () => {
    try {
      const watch = await followedView.add(target, label);
      status.textContent = 'Saved. The backend will collect positions even when every frontend is closed.';
      if (
        state.personal
        && !state.savedMode
        && !state.boatMode
        && state.target === target
      ) openFollowedMode(watch);
      return watch;
    } catch (error) {
      if (state.target === target && !state.boatMode && !state.savedMode) {
        status.textContent = `Could not confirm the recording: ${error.message || 'service unavailable'}. Open Followed flights before retrying.`;
        setStatus('SAVE UNCONFIRMED', 'offline');
        tripFinder.watching(target, null, status.textContent);
        notice(status.textContent);
      }
      return null;
    } finally {
      pendingFollows.delete(key);
      state.followSaving = pendingFollows.size > 0;
      button.disabled = state.followSaving;
      if (state.target === target && !state.savedMode) setLoading(false);
      if (!state.boatMode) renderDetail();
    }
  })();
  pendingFollows.set(key, operation);
  return operation;
}

function startPersonalTracking(
  target,
  label = $('#trip-query').value.trim() || target.value,
) {
  leaveSavedMode();
  stopPersonalTracking();
  state.personal = true;
  state.target = target;
  state.targetLabel = label;
  tripFinder.setMode(true);
  tripFinder.watching(target);
  $('#trip-stop').textContent = state.followedEnabled
    ? 'Close search'
    : 'Stop tracking';
  state.error = null;
  state.loading = true;
  updateSaveButton();
  setStatus(
    state.followedEnabled ? 'SAVING FOLLOW' : 'LOOKING FOR FLIGHT',
    'waiting',
  );
  renderList();
  if (state.followedEnabled) saveFollowedFlight();
  else refreshTrackingMode();
}

function markSavedUnavailable(message) {
  state.savedAvailable = false;
  state.error = message;
  renderSavedFleet();
}

function setTransport(boats) {
  if (state.boatMode === boats) return;
  modeChosen = true;
  if (boats) {
    leaveSavedMode();
    stopPersonalTracking();
    state.boatMode = true;
    airportExplorer?.setVisible(false);
  } else {
    boatController.setActive(false);
    state.boatMode = false;
    airportExplorer?.setVisible(true);
    changeTrackingMode(true);
  }
  $('#flight-panel').hidden = boats;
  document.body.classList.toggle('boat-mode', boats);
  $('#map').setAttribute(
    'aria-label',
    boats
      ? 'Map showing current vessel positions'
      : 'Map showing current aircraft positions',
  );
  $('.map-section').setAttribute(
    'aria-label',
    boats ? 'Interactive vessel map' : 'Interactive aircraft map',
  );
  [
    ['#mode-aircraft', !boats],
    ['#mode-boats', boats],
  ].forEach(([id, active]) => {
    $(id).classList.toggle('active', active);
    $(id).setAttribute('aria-pressed', String(active));
  });
  $('#mobile-toggle').firstChild.textContent = `${$('.sidebar').classList.contains('open') ? 'Hide' : 'Show'} ${boats ? 'boats' : 'flights'} `;
  if (boats) boatController.setActive(true);
}

setInterval(updateClock, 1000);
updateClock();

$('#flight-list').addEventListener('click', (event) => {
  const row = event.target.closest('[data-icao]');
  if (row) selectFlight(row.dataset.icao);
  if (event.target.closest('#show-more')) {
    state.limit += 100;
    renderList();
  }
});
$('#search').addEventListener('input', (event) => {
  state.query = event.target.value;
  state.limit = 100;
  renderList();
});
$('#sort').addEventListener('change', (event) => {
  state.sort = event.target.value;
  renderList();
});
/** @type {NodeListOf<HTMLButtonElement>} */ (
  document.querySelectorAll('.filter[data-filter]')
).forEach((button) => button.addEventListener('click', () => {
  state.filter = button.dataset.filter;
  state.limit = 100;
  document.querySelectorAll('.filter[data-filter]').forEach((filter) => {
    filter.classList.toggle('active', filter === button);
    filter.setAttribute('aria-pressed', String(filter === button));
  });
  renderList();
}));
const regions = {
  europe: [
    [36, -13],
    [61, 32],
  ],
  america: [
    [25, -125],
    [50, -66],
  ],
  asia: [
    [5, 95],
    [43, 145],
  ],
  world: [
    [-55, -170],
    [75, 170],
  ],
};
/** @type {NodeListOf<HTMLButtonElement>} */ (
  document.querySelectorAll('.region')
).forEach((button) => button.addEventListener('click', () => {
  if (!map) return;
  if (state.boatMode) {
    boatController.showNearby(regions[button.dataset.region]);
    return;
  }
  setFollowMode(false);
  renderDetail();
  renderList();
  document
    .querySelectorAll('.region')
    .forEach((region) => region.classList.toggle('active', region === button));
  map.fitBounds(regions[button.dataset.region], {
    padding: [30, 60],
    animate: false,
  });
}));
$('#refresh-button').addEventListener('click', polling.refresh);
$('#notice-close').addEventListener('click', () => {
  $('#notice').hidden = true;
});
$('#about-button').addEventListener('click', () => $('#about-dialog').showModal());
$('#about-close').addEventListener('click', () => $('#about-dialog').close());
$('#about-dialog').addEventListener('click', (event) => {
  if (event.target === $('#about-dialog')) {
    const r = event.target.getBoundingClientRect();
    if (
      event.clientX < r.left
      || event.clientX > r.right
      || event.clientY < r.top
      || event.clientY > r.bottom
    ) event.target.close();
  }
});
$('#mobile-toggle').addEventListener('click', () => {
  const open = document.querySelector('.sidebar').classList.toggle('open');
  $('#mobile-toggle').setAttribute('aria-expanded', String(open));
  $('#mobile-toggle').firstChild.textContent = `${open ? 'Hide' : 'Show'} ${state.boatMode ? 'boats' : 'flights'} `;
});
$('#detail-card').addEventListener('click', (event) => {
  if (event.target.closest('#flight-itinerary-open') && state.savedMode) {
    if (matchMedia('(max-width: 760px)').matches && !$('.sidebar').classList.contains('open')) {
      $('#mobile-toggle').click();
    }
    flightItinerary?.focus();
  }
  if (event.target.closest('#detail-close')) deselectFlight();
  if (event.target.closest('#follow-button')) {
    updateClock();
    if (!state.selected) return;
    if (!state.savedMode && state.followedEnabled) {
      const flight = state.flights.find(
        (flightItem) => flightItem.icao24 === state.selected,
      );
      if (flight) {
        startPersonalTracking(
          { kind: 'hex', value: flight.icao24 },
          flightName(flight),
        );
      }
      return;
    }
    if (state.savedMode) state.savedCameraFollow = !state.following;
    setFollowMode(!state.following);
    mapView?.centerOnSelected();
    renderDetail();
    renderList();
    $('#follow-button')?.focus({ preventScroll: true });
    if (!state.personal) refreshTrackingMode();
  }
  if (event.target.closest('#history-tab')) {
    state.tab = 'history';
    renderDetail();
    loadHistory();
  }
  if (event.target.closest('#position-tab')) {
    state.tab = 'position';
    renderDetail();
  }
  if (event.target.closest('#history-retry')) loadHistory(true);
  if (event.target.closest('#aircraft-tab')) {
    state.tab = 'aircraft';
    renderDetail();
    loadMetadata();
  }
  if (event.target.closest('#metadata-retry')) loadMetadata(true);
});
$('#locate-button').addEventListener('click', () => {
  if (!map) return;
  if (!navigator.geolocation) {
    notice(
      'Your browser does not support location access. Choose a region instead.',
    );
    return;
  }
  if (!window.isSecureContext) {
    notice('Location access requires HTTPS or localhost. Choose a region instead.');
    return;
  }
  const button = $('#locate-button');
  button.disabled = true;
  navigator.geolocation.getCurrentPosition(
    (position) => {
      button.disabled = false;
      if (state.boatMode) $('#boat-close')?.click();
      else {
        setFollowMode(false);
        renderDetail();
        renderList();
      }
      map.setView([position.coords.latitude, position.coords.longitude], 7);
      document
        .querySelectorAll('.region')
        .forEach((region) => region.classList.remove('active'));
    },
    () => {
      button.disabled = false;
      notice(
        'Location could not be determined. Allow location access or choose a region.',
      );
    },
    { timeout: 10000, maximumAge: 300000 },
  );
});
document.addEventListener('keydown', (event) => {
  if (
    event.key === '/'
    && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)
    && !$('#about-dialog').open
  ) {
    event.preventDefault();
    if (matchMedia('(max-width: 760px)').matches) {
      document.querySelector('.sidebar').classList.add('open');
      $('#mobile-toggle').setAttribute('aria-expanded', 'true');
      $('#mobile-toggle').firstChild.textContent = state.boatMode
        ? 'Hide boats '
        : 'Hide flights ';
    }
    $(state.boatMode ? '#boat-search' : '#search').focus();
  }
  if (event.key === 'Escape' && !$('#about-dialog').open) {
    if (state.boatMode) $('#boat-close')?.click();
    else deselectFlight();
  }
});
document.addEventListener('visibilitychange', () => {
  if (state.boatMode) return;
  if (document.hidden) {
    cancelPendingRefresh();
    if (state.savedMode) markSavedUnavailable('Updates are paused while this tab is hidden.');
    else clearLiveData('Updates are paused while this tab is hidden.', 'PAUSED');
  } else {
    updateClock();
    resumeFlightView();
  }
});
window.addEventListener('offline', () => {
  if (state.boatMode) return;
  cancelPendingRefresh();
  if (state.savedMode) markSavedUnavailable('The browser is offline. Waiting for a connection.');
  else clearLiveData('The browser is offline. Waiting for a connection.');
});
window.addEventListener('online', resumeFlightView);

tripFinder = createTripFinder({
  onTrack: startPersonalTracking,
  onStop: stopPersonalTracking,
  onMode: changeTrackingMode,
});
followedView = createFollowedFlightsView({
  onList: (watches) => {
    if (!state.savedMode || state.boatMode) return;
    state.savedAvailable = watches !== null && navigator.onLine !== false && !document.hidden;
    if (watches !== null) {
      state.error = null;
      state.savedFleet = watches.map((watch) => {
        const previous = state.savedFleet.find((item) => item.id === watch.id);
        const lastKnown = watch.flight
          && isFreshTimestamp(watch.time)
          && isCurrentFlight(watch.flight)
          ? { flight: watch.flight, time: watch.time }
          : watch.lastKnown || previous?.lastKnown;
        return { ...watch, lastKnown };
      });
    }
    renderSavedFleet();
  },
  onSelecting: (id) => {
    if (state.savedMode) {
      flightItinerary?.select(state.savedFleet.find((watch) => watch.id === id));
      if (state.savedWatch?.id !== id) {
        state.savedWatch = null;
        state.selected = null;
      } else state.savedDetailClosed = false;
      showSavedFleet();
      renderDetail();
      renderList();
      updateTrail();
    }
  },
  onSelect: (watch) => {
    if (state.savedMode) applySavedWatch(watch, true);
  },
  onUpdate: (watch) => {
    if (state.savedMode) applySavedWatch(watch, state.savedWatch?.id !== watch.id);
  },
  onRemoved: (id) => {
    if (state.savedMode && state.savedWatch?.id === id) {
      flightItinerary?.reset();
      state.savedWatch = null;
      state.selected = null;
      setFollowMode(false);
      renderDetail();
      updateTrail();
    }
  },
  onError: (message) => {
    if (state.savedMode) markSavedUnavailable(message);
    else if (!state.boatMode) notice(message);
  },
});
followedView.setEnabled(state.followedEnabled);
$('#followed-show-all').addEventListener('click', showSavedFleet);
$('#tracking-followed').addEventListener('click', () => openFollowedMode());
$('#save-followed').addEventListener('click', saveFollowedFlight);

setupMap();
flightItinerary = createFlightItineraryView({
  isActive: () => state.savedMode && !state.boatMode,
  report: notice,
});
followedFocus = createFollowedFocus({
  onRequest: () => {
    if (!state.savedMode && !state.boatMode) openFollowedMode();
  },
  isAvailable: () => state.savedMode && !state.boatMode,
  onEnter: () => {
    airportExplorer?.close();
    state.savedCameraFollow = false;
    state.savedOverview = true;
    setFollowMode(false);
  },
  onLayout: () => {
    if (!map) return;
    state.savedFraming = true;
    try {
      map.invalidateSize({ pan: false, animate: false });
    } finally {
      state.savedFraming = false;
    }
    if (state.savedMode) showSavedFleet();
  },
});
boatController = createBoatMode({ map, setStatus, notice });
$('#mode-aircraft').addEventListener('click', () => setTransport(false));
$('#mode-boats').addEventListener('click', () => setTransport(true));
try {
  const config = await fetch('/api/config', {
    signal: AbortSignal.timeout(5000),
  }).then((response) => response.json());
  if (!modeChosen) state.personal = config.personalTrackingDefault !== false;
  refreshInterval = Math.max(
    LIVE_REFRESH_MS,
    config.refreshInterval || LIVE_REFRESH_MS,
  );
  state.historyEnabled = config.historyEnabled === true;
  state.followedEnabled = config.followedFlightsEnabled === true;
  followedView.setEnabled(state.followedEnabled);
  updateSaveButton();
} catch {
  /* Configuration failures retain quota-safe personal mode. */
}
await restoreFollowedFlights();
if (!modeChosen) tripFinder.setMode(state.personal);
if (!state.boatMode && !state.savedMode && state.personal && !state.target) {
  setStatus('READY');
  $('#update-label').textContent = 'No flight is being tracked';
}
if (!modeChosen) polling.refresh();
