import { renderAirportWeather, isCurrentWeather } from './weather-view.mjs';
import { createAtcPlayer } from './atc-player.mjs';
import { escapeHtml as esc, bboxForBounds, ageLabel } from './flight-utils.mjs';

const $ = (selector) => document.querySelector(selector);
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const dateOffset = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

export function createAirportExplorer({ map, onSelectAirport }) {
  const { L } = window;
  const panel = $('#airport-card');
  const results = $('#airport-results');
  const search = $('#airport-search');
  const toggle = $('#airports-toggle');
  const status = $('#airport-layer-status');
  const pane = map.createPane('airports');
  // Above Leaflet's full-size trail canvas, which otherwise intercepts marker clicks.
  pane.style.zIndex = '450';
  const layer = L.layerGroup().addTo(map);
  let visible = true;
  let enabled = true;
  let selected = null;
  let direction = 'arrivals';
  let date = dateOffset(-1);
  let board = null;
  let boardLoading = false;
  let boardError = null;
  let boardLimit = 100;
  let boardId = 0;
  let catalogId = 0;
  let searchId = 0;
  let boardRequest;
  let catalogRequest;
  let searchRequest;
  let viewTimer;
  let searchTimer;
  let weatherView = false;
  let weatherData = null;
  let weatherError = null;
  let weatherLoading = false;
  let atcView = false;
  let atcPlayer = null;
  let weatherRequest;
  let weatherTimer;
  let weatherId = 0;
  let weatherNextAt = 0;
  let rawWeatherOpen = false;
  const markers = new Map();
  const searchMatches = new Map();
  let catalogUpdatedAt = null;

  function stopWeather() {
    weatherId += 1;
    weatherRequest?.abort();
    clearTimeout(weatherTimer);
    weatherData = null;
    weatherError = null;
    weatherLoading = false;
    rawWeatherOpen = false;
  }

  function stopAtc() {
    atcPlayer?.destroy();
    atcPlayer = null;
  }

  function close() {
    boardId += 1;
    boardRequest?.abort();
    selected = null;
    stopWeather();
    weatherView = false;
    stopAtc();
    atcView = false;
    board = null;
    boardError = null;
    boardLoading = false;
    panel.hidden = true;
  }

  function render() {
    if (!selected) {
      panel.hidden = true;
      return;
    }
    // Unrelated async board updates must never recreate a playing audio element.
    if (atcView && atcPlayer && panel.querySelector('#airport-atc')) return;
    panel.hidden = false;
    const heading = `<div class="detail-header"><span class="flight-avatar">${icon('airport')}</span><div><h2>${esc(selected.iata || selected.icao)}</h2><p>${esc(selected.icao)} · ${esc(selected.municipality || selected.country)}</p></div><button class="icon-button" id="airport-close" aria-label="Close airport details">${icon('close')}</button></div><div class="airport-name"><h3>${esc(selected.name)}</h3><p>${esc(selected.type === 'large_airport' ? 'Large airport' : 'Medium airport')} · ${esc(selected.country)} · ${selected.latitude.toFixed(4)}°, ${selected.longitude.toFixed(4)}°</p></div>`;
    const controls = `<div class="airport-history-label${(() => {
      if (weatherView) {
        return ' airport-weather-label';
      }
      if (atcView) {
        return ' airport-atc-label';
      }
      return '';
    })()}">${(() => {
      if (weatherView) {
        return 'LATEST METAR · OBSERVED WEATHER';
      }
      if (atcView) {
        return 'PUBLIC ATC AUDIO · COVERAGE UNVERIFIED';
      }
      return 'HISTORICAL FLIGHTS · NOT A LIVE BOARD';
    })()}</div><div class="detail-tabs" role="tablist" aria-label="Airport details"><button id="airport-arrivals" class="detail-tab${!weatherView && !atcView && direction === 'arrivals' ? ' active' : ''}" role="tab" aria-selected="${!weatherView && !atcView && direction === 'arrivals'}" aria-controls="airport-board">Arrivals</button><button id="airport-departures" class="detail-tab${!weatherView && !atcView && direction === 'departures' ? ' active' : ''}" role="tab" aria-selected="${!weatherView && !atcView && direction === 'departures'}" aria-controls="airport-board">Departures</button><button id="airport-weather-tab" class="detail-tab${weatherView ? ' active' : ''}" role="tab" aria-selected="${weatherView}" aria-controls="airport-weather">Weather</button><button id="airport-atc-tab" class="detail-tab${atcView ? ' active' : ''}" role="tab" aria-selected="${atcView}" aria-controls="airport-atc">ATC radio</button></div>${weatherView || atcView ? '' : `<div class="airport-date-row"><label for="airport-date">Completed UTC day</label><input id="airport-date" type="date" value="${esc(date)}" min="${dateOffset(-30)}" max="${dateOffset(-1)}"><button id="airport-board-refresh" class="icon-button" aria-label="Refresh airport records" title="Refresh airport records" ${boardLoading ? 'disabled' : ''}>${icon('refresh')}</button></div>`}`;
    let content;
    if (atcView) content = '<p class="history-empty">Loading ATC listening options…</p>';
    else if (weatherView) {
      content = renderAirportWeather({
        data: weatherData,
        loading: weatherLoading,
        error: weatherError,
        rawOpen: rawWeatherOpen,
      });
    } else if (boardLoading) content = '<div class="list-state" style="padding:25px"><span class="loading-ring"></span><p>Loading historical flight records…</p></div>';
    else if (boardError) content = `<div class="airport-board-error"><h3>Flight records unavailable</h3><p>${esc(boardError)}</p><button id="airport-board-retry" class="text-button">Retry airport records</button></div>`;
    else if (board) {
      const note = '<p class="history-note">Completed-flight observations from OpenSky’s overnight processing, not scheduled flights or current airport status. Times below are first/last observed in UTC, not confirmed gate or runway times. Airport estimates and coverage may be incomplete.</p>';
      const summary = `<div class="airport-board-summary"><strong>${board.flights.length.toLocaleString()} reported ${direction}</strong><span>${esc(date)} · UTC</span></div>`;
      const rows = board.flights
        .slice(0, boardLimit)
        .map((flight) => {
          const time = direction === 'arrivals' ? flight.arrivalTime : flight.departureTime;
          return `<div class="airport-flight-record"><div class="airport-flight-top"><strong>${esc(flight.callsign || flight.icao24.toUpperCase())}</strong><time datetime="${esc(new Date(time * 1000).toISOString())}">${esc(new Date(time * 1000).toISOString().slice(11, 16))} UTC</time></div><div class="airport-flight-route"><span>${esc(flight.departureAirport || 'Unknown origin')}</span>${icon('arrow')}<span>${esc(flight.arrivalAirport || 'Unknown destination')}</span></div><span class="airport-record-address">ICAO ${esc(flight.icao24.toUpperCase())} · ${direction === 'arrivals' ? 'Last' : 'First'} observed</span></div>`;
        })
        .join('');
      content = note
        + summary
        + (rows
          || '<p class="history-empty">No completed flights were reported for this airport and date. This is not confirmation that the airport had no traffic.</p>')
        + (board.flights.length > boardLimit
          ? '<button id="airport-board-more" class="text-button">Show 100 more records</button>'
          : '');
    } else content = '<p class="history-empty">Choose a completed UTC day to view reported flights.</p>';
    panel.innerHTML = `${heading + controls}<div id="${(() => {
      if (atcView) {
        return 'airport-atc';
      }
      if (weatherView) {
        return 'airport-weather';
      }
      return 'airport-board';
    })()}" class="detail-body" role="tabpanel" aria-labelledby="${(() => {
      if (atcView) {
        return 'airport-atc-tab';
      }
      if (weatherView) {
        return 'airport-weather-tab';
      }
      return `airport-${direction}`;
    })()}" aria-live="polite">${content}</div><div class="detail-foot"><span>Locations: OurAirports${catalogUpdatedAt ? ` · ${esc(catalogUpdatedAt.slice(0, 10))}` : ''}</span><span>${(() => {
      if (atcView) {
        return 'Audio: external providers';
      }
      if (weatherView) {
        return 'Weather: NOAA AWC';
      }
      return 'Records: OpenSky';
    })()}</span></div>`;
  }

  async function loadBoard() {
    if (!selected) return;
    boardRequest?.abort();
    boardRequest = new AbortController();
    boardId += 1;
    const id = boardId;
    board = null;
    boardError = null;
    boardLoading = true;
    boardLimit = 100;
    render();
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || date < dateOffset(-30)
      || date > dateOffset(-1)
    ) {
      boardLoading = false;
      boardError = 'Choose a valid completed UTC day within the previous 30 days.';
      render();
      return;
    }
    const params = new URLSearchParams({ airport: selected.icao, direction, date });
    try {
      const response = await fetch(`/api/airport-flights?${params}`, {
        signal: AbortSignal.any([boardRequest.signal, AbortSignal.timeout(15000)]),
      });
      const data = await response.json();
      if (id !== boardId || !selected) return;
      if (!response.ok) {
        throw new Error(
          data.message || 'Airport flight records could not be retrieved.',
        );
      }
      if (
        data.historical !== true
        || data.airport?.icao !== selected.icao
        || data.direction !== direction
        || data.date !== date
        || !Array.isArray(data.flights)
      ) {
        throw new Error(
          'The server did not return matching historical airport records.',
        );
      }
      board = data;
    } catch (error) {
      if (id !== boardId || error.name === 'AbortError') return;
      boardError = error.name === 'TimeoutError'
        ? 'The airport-history request timed out. Try again shortly.'
        : error.message;
      board = null;
    } finally {
      if (id === boardId && selected) {
        boardLoading = false;
        render();
      }
    }
  }

  const airportSelection = {
    buildMarker(airport) {
      const marker = L.marker([airport.latitude, airport.longitude], {
        pane: 'airports',
        keyboard: true,
        bubblingMouseEvents: false,
        title: `${airport.icao}${airport.iata ? ` / ${airport.iata}` : ''} — ${airport.name}`,
        icon: L.divIcon({
          className: 'airport-map-marker',
          html: `<span class="airport-map-icon">${icon('airport')}</span><span class="airport-map-code">${esc(airport.iata || airport.icao)}</span>`,
          iconSize: [48, 29],
          iconAnchor: [12, 12],
        }),
      });
      const tooltip = document.createElement('span');
      tooltip.textContent = `${airport.name} · ${airport.icao}${airport.iata ? ` / ${airport.iata}` : ''}`;
      marker.bindTooltip(tooltip, {
        direction: 'top',
        offset: [0, -9],
        className: 'aircraft-tooltip',
      });
      marker.on('click', () => airportSelection.select(airport));
      marker.addTo(layer);
      marker
        .getElement()
        .setAttribute('aria-label', `Airport ${airport.icao}: ${airport.name}`);
      return marker;
    },
    select(airport, center = false) {
      stopAtc();
      atcView = false;
      stopWeather();
      weatherView = false;
      onSelectAirport();
      selected = airport;
      direction = 'arrivals';
      board = null;
      boardError = null;
      results.hidden = true;
      if (center) {
        map.setView(
          [airport.latitude, airport.longitude],
          Math.max(7, map.getZoom()),
          {
            animate: false,
          },
        );
      }
      if (enabled && !markers.has(airport.icao)) {
        markers.set(airport.icao, airportSelection.buildMarker(airport));
      }
      loadBoard();
    },
  };

  function drawAirports(airports) {
    pane.classList.toggle('airport-labels', map.getZoom() >= 6);
    layer.clearLayers();
    markers.clear();
    if (!enabled || !visible) return;
    airports.forEach((airport) => {
      markers.set(airport.icao, airportSelection.buildMarker(airport));
    });
    if (selected && !markers.has(selected.icao)) {
      markers.set(selected.icao, airportSelection.buildMarker(selected));
    }
  }

  async function loadCatalog() {
    if (!enabled || !visible) return;
    catalogRequest?.abort();
    catalogRequest = new AbortController();
    catalogId += 1;
    const id = catalogId;
    const params = new URLSearchParams(
      Object.entries({ ...bboxForBounds(map.getBounds()), zoom: map.getZoom() }).map(
        ([key, value]) => [key, String(value)],
      ),
    );
    try {
      const response = await fetch(`/api/airports?${params}`, {
        signal: AbortSignal.any([catalogRequest.signal, AbortSignal.timeout(8000)]),
      });
      const data = await response.json();
      if (id !== catalogId || !enabled || !visible) return;
      if (!response.ok || !Array.isArray(data.airports)) throw new Error(data.message || 'Airport locations are unavailable.');
      catalogUpdatedAt = data.updatedAt;
      drawAirports(data.airports);
      status.textContent = data.truncated
        ? `Showing ${data.airports.length} of ${data.total} airports in this area. Zoom in to see more.`
        : `${data.airports.length} airports in this area · OurAirports reference data`;
      toggle.title = data.truncated
        ? 'Airport layer on — zoom in to see more'
        : 'Hide airport markers';
    } catch (error) {
      if (id !== catalogId || error.name === 'AbortError') return;
      drawAirports([]);
      status.textContent = 'Airport locations could not load. Toggle the airport layer to retry.';
      toggle.title = status.textContent;
    }
  }

  function openAtc() {
    if (!selected || (atcView && atcPlayer)) return;
    stopAtc();
    atcView = true;
    stopWeather();
    weatherView = false;
    boardId += 1;
    boardRequest?.abort();
    boardLoading = false;
    render();
    atcPlayer = createAtcPlayer({
      container: panel.querySelector('#airport-atc'),
      airport: selected.icao,
    });
  }

  async function findAirports() {
    const query = search.value.trim();
    searchRequest?.abort();
    searchId += 1;
    const id = searchId;
    if (!query) {
      results.hidden = true;
      return;
    }
    searchRequest = new AbortController();
    results.hidden = false;
    results.innerHTML = '<p>Looking up airports…</p>';
    try {
      const params = new URLSearchParams({
        lamin: '-85',
        lamax: '85',
        lomin: '-180',
        lomax: '180',
        zoom: '12',
        q: query,
      });
      const response = await fetch(`/api/airports?${params}`, {
        signal: AbortSignal.any([searchRequest.signal, AbortSignal.timeout(8000)]),
      });
      const data = await response.json();
      if (id !== searchId) return;
      if (!response.ok || !Array.isArray(data.airports)) throw new Error(data.message || 'Airport search is unavailable.');
      searchMatches.clear();
      data.airports.slice(0, 10).forEach((airport) => {
        searchMatches.set(airport.icao, airport);
      });
      results.innerHTML = data.airports.length
        ? [...searchMatches.values()]
          .map(
            (airport) => `<button class="airport-search-result" data-airport="${esc(airport.icao)}"><strong>${esc(airport.iata || airport.icao)} <small>${esc(airport.icao)}</small></strong><span>${esc(airport.name)}</span></button>`,
          )
          .join('')
          + (data.airports.length > 10
            ? '<p>Showing 10 matches. Refine your search for more specific results.</p>'
            : '')
        : '<p>No matching airports in the large/medium airport catalog.</p>';
    } catch (error) {
      if (id !== searchId || error.name === 'AbortError') return;
      results.innerHTML = `<p>${esc(error.message)}</p>`;
    }
  }

  const weatherPolling = {
    scheduleWeather(delay = 300000) {
      clearTimeout(weatherTimer);
      if (selected && weatherView && !document.hidden && navigator.onLine) {
        weatherTimer = setTimeout(
          weatherPolling.loadWeather,
          Math.min(2147483647, Math.max(delay, weatherNextAt - Date.now(), 1000)),
        );
      }
    },
    async loadWeather() {
      if (!selected || !weatherView || document.hidden) return;
      if (!navigator.onLine) {
        weatherData = null;
        weatherError = 'The browser is offline. No weather reading is shown.';
        render();
        return;
      }
      if (weatherNextAt > Date.now()) {
        weatherError
          ||= 'Weather lookups are cooling down after a failed request. Retrying automatically.';
        render();
        weatherPolling.scheduleWeather(weatherNextAt - Date.now());
        return;
      }
      weatherRequest?.abort();
      clearTimeout(weatherTimer);
      weatherRequest = new AbortController();
      weatherId += 1;
      const id = weatherId;
      const airport = selected.icao;
      weatherData = null;
      weatherError = null;
      weatherLoading = true;
      render();
      let delay = 300000;
      try {
        const response = await fetch(
          `/api/weather?${new URLSearchParams({ airport })}`,
          {
            signal: AbortSignal.any([
              weatherRequest.signal,
              AbortSignal.timeout(12000),
            ]),
          },
        );
        const data = await response.json();
        if (id !== weatherId || selected?.icao !== airport || !weatherView) return;
        if (!response.ok) {
          weatherNextAt = Date.now() + Math.max(60, Number(data.retryAfter) || 60) * 1000;
          throw new Error(data.message || 'Airport weather is unavailable.');
        }
        if (
          data.airport !== airport
          || typeof data.available !== 'boolean'
          || data.source !== 'NOAA Aviation Weather Center'
        ) {
          throw new Error(
            'The server did not return a matching airport weather report.',
          );
        }
        if (
          data.available
          && (data.observation?.station !== airport
            || !isCurrentWeather(data.observation?.observedAt))
        ) {
          throw new Error(
            'The report is missing a current observation from this airport. No reading is displayed.',
          );
        }
        if (!data.available && data.observation != null) throw new Error('The server returned an inconsistent weather response.');
        weatherData = data;
        weatherNextAt = 0;
        if (!data.available) delay = 60000;
      } catch (error) {
        if (id !== weatherId || error.name === 'AbortError') return;
        weatherData = null;
        weatherError = error.name === 'TimeoutError'
          ? 'The weather request timed out. No previous reading is retained.'
          : error.message;
        delay = 60000;
      } finally {
        if (id === weatherId && selected?.icao === airport && weatherView) {
          weatherLoading = false;
          render();
          weatherPolling.scheduleWeather(delay);
        }
      }
    },
  };

  panel.addEventListener('click', (event) => {
    if (event.target.closest('#airport-close')) close();
    if (event.target.closest('#airport-arrivals')) {
      stopAtc();
      atcView = false;
      weatherView = false;
      stopWeather();
      direction = 'arrivals';
      loadBoard();
    }
    if (event.target.closest('#airport-departures')) {
      stopAtc();
      atcView = false;
      weatherView = false;
      stopWeather();
      direction = 'departures';
      loadBoard();
    }
    if (event.target.closest('#airport-weather-tab')) {
      stopAtc();
      atcView = false;
      weatherView = true;
      render();
      weatherPolling.loadWeather();
    }
    if (event.target.closest('#airport-atc-tab')) openAtc();
    if (event.target.closest('#airport-weather-refresh, #airport-weather-retry')) weatherPolling.loadWeather();
    if (event.target.closest('#airport-board-refresh, #airport-board-retry')) loadBoard();
    if (event.target.closest('#airport-board-more')) {
      boardLimit += 100;
      render();
    }
  });
  panel.addEventListener(
    'toggle',
    (event) => {
      if (event.target.id === 'raw-weather') rawWeatherOpen = event.target.open;
    },
    true,
  );
  panel.addEventListener('change', (event) => {
    if (event.target.id === 'airport-date') {
      date = event.target.value;
      loadBoard();
    }
  });
  toggle.addEventListener('click', () => {
    enabled = !enabled;
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.title = enabled ? 'Hide airport markers' : 'Show airport markers';
    if (enabled) loadCatalog();
    else {
      catalogId += 1;
      catalogRequest?.abort();
      drawAirports([]);
      close();
      status.textContent = 'Airport layer off';
    }
  });
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchId += 1;
    searchRequest?.abort();
    searchTimer = setTimeout(findAirports, 300);
  });
  search.addEventListener('focus', () => {
    if (search.value.trim()) findAirports();
  });
  results.addEventListener('click', (event) => {
    const button = event.target.closest('[data-airport]');
    const airport = button && searchMatches.get(button.dataset.airport);
    if (!airport) return;
    airportSelection.select(airport, true);
    document.querySelector('.sidebar').classList.remove('open');
    $('#mobile-toggle').setAttribute('aria-expanded', 'false');
    $('#mobile-toggle').firstChild.textContent = 'Show flights ';
  });
  document.addEventListener('click', (event) => {
    const { target: eventTarget } = event;
    const target = /** @type {Element} */ (eventTarget);
    if (!target.closest('.airport-finder')) results.hidden = true;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      results.hidden = true;
      close();
    }
  });
  window.addEventListener('offline', () => {
    if (!selected) return;
    boardId += 1;
    boardRequest?.abort();
    board = null;
    boardLoading = false;
    stopWeather();
    weatherError = 'The browser is offline. No weather reading is shown.';
    boardError = 'The browser is offline. Historical records are unavailable until you reconnect.';
    render();
  });
  window.addEventListener('online', () => {
    if (weatherView && selected) weatherPolling.loadWeather();
  });
  document.addEventListener('visibilitychange', () => {
    if (!selected || !weatherView) return;
    if (document.hidden) {
      stopWeather();
      weatherError = 'Weather updates are paused while this tab is hidden.';
      render();
    } else weatherPolling.loadWeather();
  });
  setInterval(() => {
    const observation = weatherData?.observation;
    if (!selected || !weatherView || !observation) return;
    if (!isCurrentWeather(observation.observedAt)) {
      weatherData = null;
      weatherError = 'The METAR observation expired (90-minute freshness limit). No old reading is displayed.';
      render();
      if (!weatherLoading) weatherPolling.scheduleWeather(1000);
    } else {
      const age = ageLabel(Date.now() / 1000 - observation.observedAt);
      if ($('#weather-age') && $('#weather-age').textContent !== age) $('#weather-age').textContent = age;
    }
  }, 1000);
  map.on('moveend zoomend', () => {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(loadCatalog, 300);
  });
  loadCatalog();
  return {
    close,
    setVisible(value) {
      visible = Boolean(value);
      pane.style.display = visible ? '' : 'none';
      if (!visible) {
        close();
        Array.from(markers.values()).forEach((marker) => {
          marker.closeTooltip();
        });
        catalogId += 1;
        catalogRequest?.abort();
        searchId += 1;
        searchRequest?.abort();
        clearTimeout(viewTimer);
        clearTimeout(searchTimer);
        results.hidden = true;
      } else loadCatalog();
    },
  };
}

export default createAirportExplorer;
