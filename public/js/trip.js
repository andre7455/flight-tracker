import { escapeHtml as esc } from './flight-utils.mjs';

export function createTripFinder({ onTrack, onStop, onMode }) {
  const $ = (selector) => document.querySelector(selector);
  let request;
  let generation = 0;
  let nextLookupAt = 0;
  const result = $('#trip-result');
  function cancel() {
    generation += 1;
    request?.abort();
    $('#trip-form button').disabled = false;
  }

  function watching(target, aircraft, message) {
    const status = $('#trip-watch-status');
    status.hidden = !target;
    $('#trip-stop').hidden = !target;
    status.textContent = target
      ? message
        || (aircraft
          ? `Watching aircraft ${aircraft.toUpperCase()}. Callsigns may change; no future flight assignment is verified.`
          : `Looking for ${target.value.toUpperCase()}. No current position means unavailable, not cancelled or delayed. Checks slow to once a minute without coverage.`)
      : '';
  }

  function setMode(personal, followed = false) {
    cancel();
    $('#trip-finder').hidden = !personal || followed;
    $('#area-search').hidden = personal;
    $('#area-filters').hidden = personal;
    [
      ['#tracking-personal', personal && !followed],
      ['#tracking-explore', !personal],
      ['#tracking-followed', followed],
    ].forEach(([id, active]) => {
      $(id).classList.toggle('active', active);
      $(id).setAttribute('aria-pressed', String(active));
    });
  }

  $('#tracking-personal').addEventListener('click', () => onMode(true));
  $('#tracking-explore').addEventListener('click', () => onMode(false));
  $('#trip-kind').addEventListener('change', () => {
    cancel();
    result.hidden = true;
    $('#trip-query').placeholder = {
      route: 'e.g. BA123',
      callsign: 'e.g. BAW123',
      registration: 'e.g. G-XWBA',
      hex: 'e.g. 406B0A',
    }[$('#trip-kind').value];
  });
  $('#trip-stop').addEventListener('click', () => {
    cancel();
    watching(null);
    onStop();
  });
  $('#trip-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (document.hidden || !navigator.onLine) return;
    if (Date.now() < nextLookupAt) {
      result.hidden = false;
      result.textContent = `Lookup is cooling down. Try again in ${Math.ceil((nextLookupAt - Date.now()) / 1000)} seconds.`;
      return;
    }
    cancel();
    const value = $('#trip-query').value.replace(/\s/g, '').toUpperCase();
    const kind = $('#trip-kind').value;
    if (!value) return;
    onStop();
    watching(null);
    result.hidden = false;
    if (kind !== 'route') {
      result.hidden = true;
      onTrack({ kind, value });
      return;
    }
    const id = generation;
    request = new AbortController();
    $('#trip-form button').disabled = true;
    result.textContent = 'Looking up the recorded route…';
    try {
      const response = await fetch(
        `/api/route?${new URLSearchParams({ flight: value })}`,
        {
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
        },
      );
      const data = await response.json();
      if (id !== generation) return;
      if (!response.ok) {
        nextLookupAt = Date.now() + Math.max(1, Number(data.retryAfter) || 15) * 1000;
        throw new Error(data.message || 'Route lookup is unavailable.');
      }
      if (!data.route) {
        result.textContent = 'No recorded route found. Try the operating airline’s flight number, or use a known radio callsign or aircraft registration. No aircraft assignment is inferred.';
        return;
      }
      const { route } = data;
      const airport = (valueItem) => (valueItem
        ? `${valueItem.iata || valueItem.icao || 'Unknown'} · ${valueItem.name || 'Airport name unavailable'}`
        : 'Unavailable');
      result.innerHTML = `<strong>Recorded route · ADSBDB</strong><p>${esc(route.flightNumber || value)}${route.airline?.name ? ` · ${esc(route.airline.name)}` : ''}</p><div class="trip-route"><span>${esc(airport(route.origin))}</span><span aria-hidden="true">↓</span><span>${esc(airport(route.destination))}</span></div><p class="trip-note">Reference data, not a verified itinerary, schedule, aircraft assignment or current destination. Confirm the route with the airline.</p><p class="trip-note">Retrieved ${esc(new Date(data.retrievedAt * 1000).toISOString().slice(11, 19))} UTC. Tracking saves a shared backend recording automatically. Live positions become available only when a matching aircraft is reporting.</p>${route.callsign ? '<button id="trip-track" class="follow-button">Track this flight</button>' : '<p>No matching ICAO radio callsign is available. Use a known aircraft registration instead.</p>'}`;
      $('#trip-track')?.addEventListener('click', () => {
        onTrack({ kind: 'callsign', value: route.callsign });
      });
    } catch (error) {
      if (id !== generation || error.name === 'AbortError') return;
      result.textContent = error.name === 'TimeoutError'
        ? 'Route lookup timed out. No route is shown.'
        : error.message;
    } finally {
      if (id === generation) $('#trip-form button').disabled = false;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancel();
  });
  window.addEventListener('offline', cancel);
  return { setMode, watching };
}

export default createTripFinder;
