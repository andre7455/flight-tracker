import {
  escapeHtml as esc,
  feet,
  knots,
  kilometers,
  kilometersPerHour,
  verticalFeet,
  number,
  flightName,
  ageLabel,
} from './flight-utils.mjs';

const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const metadataKey = (flight) => `${flight.icao24}:${flight.callsign || ''}`;
const selectedFlight = (state) => state.flights.find((flight) => flight.icao24 === state.selected);

function historyRowMarkup(flight) {
  const departure = new Date(flight.departureTime * 1000);
  const arrival = new Date(flight.arrivalTime * 1000);
  return `<div class="history-row">
    <div class="history-route"><span title="Departure airport ICAO code">${esc(flight.departureAirport || 'Unknown')}</span>${icon('arrow')}<span title="Arrival airport ICAO code">${esc(flight.arrivalAirport || 'Unknown')}</span></div>
    <div class="history-meta"><span>${esc(flight.callsign || 'No callsign')}</span><span>${departure.toISOString().slice(5, 10)} · ${departure.toISOString().slice(11, 16)} → ${arrival.toISOString().slice(11, 16)}${arrival.getUTCDate() !== departure.getUTCDate() ? ' (+1d)' : ''}</span></div>
  </div>`;
}

function positionMarkup(flight) {
  if (flight.stale) return `<p class="history-note">Current altitude, speed and flight state are unavailable. This is the last observed location, not the aircraft’s current position.</p><div class="detail-coordinates"><span>${flight.latitude.toFixed(4)}°, ${flight.longitude.toFixed(4)}°</span></div>`;
  return `<div class="flight-state">
    <strong><span class="status-dot"></span>${flight.onGround ? 'ON THE GROUND' : 'IN THE AIR'}</strong><span>${ageLabel(flight.lastContact == null ? NaN : Date.now() / 1000 - flight.lastContact)}</span>
  </div>
  <div class="metrics">
    <div><span class="metric-label">ALTITUDE</span><span class="metric-value">${number(feet(flight.altitude))}<small>ft</small></span><span class="metric-secondary">${number(kilometers(flight.altitude))} km</span></div>
    <div><span class="metric-label">GROUND SPEED</span><span class="metric-value">${number(knots(flight.velocity))}<small>kts</small></span><span class="metric-secondary">${number(kilometersPerHour(flight.velocity))} km/h</span></div>
    <div><span class="metric-label">HEADING</span><span class="metric-value">${flight.heading == null ? '—' : Math.round(flight.heading)}<small>°</small></span></div>
    <div><span class="metric-label">VERTICAL RATE</span><span class="metric-value">${number(verticalFeet(flight.verticalRate))}<small>ft/min</small></span></div>
  </div>
  <div class="detail-coordinates"><span>${flight.latitude.toFixed(4)}°, ${flight.longitude.toFixed(4)}°</span><span>Squawk ${esc(flight.squawk || '—')}</span></div>`;
}

function headerMarkup(flight) {
  return `<div class="detail-header">
    <span class="flight-avatar">${icon('plane')}</span>
    <div><h2>${esc(flightName(flight))}</h2><p>${esc(flight.country || 'Unknown registration country')} · ${esc(flight.icao24.toUpperCase())}</p></div>
    <button class="icon-button" id="detail-close" aria-label="Close aircraft details">${icon('close')}</button>
  </div>
  <section id="aircraft-photo" class="aircraft-photo" aria-label="Aircraft reference photograph"></section>`;
}

function followMarkup(
  {
    following, savedMode, followedEnabled, followSaving,
  },
  mapAvailable,
) {
  const labels = savedMode
    ? ['Keep centered', 'Stop centering']
    : ['Follow aircraft', 'Stop following'];
  const label = labels[following ? 1 : 0];
  const hint = (() => {
    if (savedMode) {
      return 'Backend recording stays active; Remove stops it';
    }
    if (followedEnabled) {
      return 'Follow and record on the shared backend';
    }
    if (following) {
      return 'Centered · zoom freely';
    }
    return 'Keep this aircraft centered';
  })();
  const disabled = followSaving || (!mapAvailable && (savedMode || !followedEnabled));
  return `<div class="follow-controls">
    <button id="follow-button" class="follow-button${following ? ' active' : ''}" aria-pressed="${following}" ${disabled ? 'disabled' : ''}>${icon('crosshair')}${followSaving ? 'Saving follow…' : label}</button>
    <span>${hint}</span>
  </div>`;
}

function tabsMarkup(tab, stale) {
  return `<div class="detail-tabs" role="tablist" aria-label="Aircraft details">
    ${[
    ['position', stale ? 'Last known position' : 'Live position'],
    ['history', 'Recent flights'],
    ['aircraft', 'Aircraft info'],
  ]
    .map(
      ([id, label]) => `<button class="detail-tab${tab === id ? ' active' : ''}" id="${id}-tab" role="tab" aria-selected="${tab === id}" aria-controls="detail-panel">${label}</button>`,
    )
    .join('\n    ')}
  </div>`;
}

function footerMarkup({ tab, source, savedMode }, stale) {
  const [credit, note] = (() => {
    if (tab === 'aircraft') return ['ADSBDB · Reference data', 'Not live telemetry'];
    if (tab === 'history') return ['OpenSky Network', 'Airports shown as ICAO codes'];
    if (savedMode) return [esc(source), 'Paths = all followed recordings'];
    if (stale) return [esc(source), 'Last known · not live'];
    return [esc(source), 'Trail = selected airborne reports'];
  })();
  return `<div class="detail-foot">
    <span>${credit}</span>
    <span>${note}</span>
  </div>`;
}

export function createFlightDetails({
  getState,
  hasMap,
  photos,
  fetchImpl = fetch,
}) {
  const history = new Map();
  const metadata = new Map();

  function cacheEntry(cache, key, entry) {
    cache.set(key, entry);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }

  function historyMarkup(flight) {
    if (!getState().historyEnabled) return '<p class="history-empty">Recent flight history needs OpenSky API credentials on the server. Add them to your <code>.env</code> file and restart the container to enable it. Access also depends on your OpenSky account permissions.</p>';
    const entry = history.get(flight.icao24);
    if (!entry || entry.loading) return '<div class="list-state" style="padding:20px"><span class="loading-ring"></span><p>Looking up recent flights…</p></div>';
    if (entry.error) return `<p class="history-empty">${esc(entry.error)}</p><button class="text-button" id="history-retry">Try again</button>`;
    const intro = '<p class="history-note">Previous 48 hours · UTC<br>Provider-reported flights, not a complete logbook. Updated by OpenSky overnight; today’s flights may not appear yet. Airports may be unknown.</p>';
    if (!entry.flights.length) return `${intro}<p class="history-empty">No completed flights were reported for this aircraft in this window.</p>`;
    return intro + entry.flights.map(historyRowMarkup).join('');
  }

  function metadataMarkup(flight) {
    const entry = metadata.get(metadataKey(flight));
    if (!entry || entry.loading) return '<div class="list-state" style="padding:20px"><span class="loading-ring"></span><p>Looking up aircraft reference data…</p></div>';
    if (entry.error) return `<p class="history-empty">${esc(entry.error)}</p><button class="text-button" id="metadata-retry">Retry aircraft lookup</button>`;
    const {
      aircraft, airline, aircraftMessage, airlineMessage, retrievedAt,
    } = entry.data;
    const rows = [
      ['Registration', aircraft?.registration],
      ['Aircraft type', aircraft?.type],
      ['ICAO type', aircraft?.icaoType],
      ['Manufacturer', aircraft?.manufacturer],
      ['Registered owner', aircraft?.owner],
      ['Registration country', aircraft?.country],
      ['Callsign operator', airline?.name],
      [
        'Operator codes',
        airline ? [airline.icao, airline.iata].filter(Boolean).join(' / ') : null,
      ],
      ['Radio callsign', airline?.callsign],
    ];
    return `<p class="history-note">REFERENCE DATA · ADSBDB<br>Aircraft identity and callsign-operator directory—not live flight status or a confirmed itinerary.</p>
    <dl class="aircraft-reference">${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value || 'Unavailable')}</dd></div>`).join('')}</dl>
    <p class="history-note">${esc([aircraftMessage, airlineMessage].filter(Boolean).join(' '))}</p>
    <div class="destination-unavailable"><span class="metric-label">CURRENT DESTINATION</span>Unavailable — no verified current-flight source.</div>
    <p class="history-note">Lookup retrieved ${esc(new Date(retrievedAt * 1000).toISOString().slice(11, 19))} UTC. Reference data may be incomplete or outdated; the callsign operator is not necessarily the marketing airline.</p>`;
  }

  function render() {
    const state = getState();
    const card = /** @type {HTMLElement} */ (document.querySelector('#detail-card'));
    const flight = selectedFlight(state);
    if (!flight || !state.selected) {
      photos.clear();
      card.replaceChildren();
      card.hidden = true;
      return;
    }

    card.hidden = false;
    const body = (() => {
      if (state.tab === 'aircraft') {
        return metadataMarkup(flight);
      }
      if (state.tab === 'history') {
        return historyMarkup(flight);
      }
      return positionMarkup(flight);
    })();
    card.innerHTML = `${headerMarkup(flight)}
      ${flight.stale ? `<div class="flight-state stale-aircraft"><strong><span class="status-dot"></span>LAST KNOWN · NOT LIVE</strong><span>${ageLabel(Date.now() / 1000 - flight.lastPosition)}</span></div><p class="history-note">Position observed ${esc(new Date(flight.lastPosition * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC'))}. Updates missing; location is not extrapolated.</p>` : ''}
      ${followMarkup(state, hasMap())}
      ${state.savedMode ? '<div class="follow-controls"><button id="flight-itinerary-open" type="button" class="text-button">Look up departure &amp; arrival</button><span>Published route and times · choose the flight date</span></div>' : ''}
      ${tabsMarkup(state.tab, flight.stale)}
      <div class="detail-body" id="detail-panel" role="tabpanel" aria-labelledby="${state.tab}-tab">${body}</div>
      ${footerMarkup(state, flight.stale)}`;
    photos.mount(flight);
  }

  async function load(reference, force = false) {
    const state = getState();
    const flight = reference && selectedFlight(state);
    if (reference ? !flight : !state.historyEnabled || !state.selected) return;
    const cache = reference ? metadata : history;
    const key = reference ? metadataKey(flight) : state.selected;
    const tab = reference ? 'aircraft' : 'history';
    const cached = cache.get(key);
    if (
      !force
      && cached
      && (cached.loading || Date.now() - cached.at < (reference ? 900000 : 600000))
    ) return;
    cacheEntry(cache, key, { loading: true, at: Date.now() });
    if (!reference || state.tab === tab) render();
    const params = new URLSearchParams({ icao24: reference ? flight.icao24 : key });
    if (reference && /^[A-Z0-9]{1,8}$/i.test(flight.callsign)) params.set('callsign', flight.callsign);
    const url = reference
      ? `/api/aircraft?${params}`
      : `/api/history?icao24=${encodeURIComponent(key)}`;
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(reference ? 12000 : 15000),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(
          data.message
            || (reference
              ? 'Aircraft reference data is unavailable.'
              : 'History is temporarily unavailable.'),
        );
      }
      cacheEntry(cache, key, {
        ...(reference ? { data } : { flights: data.flights }),
        at: Date.now(),
      });
    } catch (error) {
      const timeout = reference
        ? 'Aircraft lookup timed out. Try again shortly.'
        : 'History request timed out. Try again shortly.';
      cacheEntry(cache, key, {
        error: error.name === 'TimeoutError' ? timeout : error.message,
        at: Date.now(),
      });
    }
    const current = getState();
    const selected = reference && selectedFlight(current);
    const sameSelection = reference
      ? selected && metadataKey(selected) === key
      : current.selected === key;
    if (sameSelection && current.tab === tab) render();
  }

  return {
    render,
    loadHistory: (force = false) => load(false, force),
    loadMetadata: (force = false) => load(true, force),
  };
}

export default createFlightDetails;
