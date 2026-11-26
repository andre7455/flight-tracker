const normalize = (value) => (typeof value === 'string' ? value.trim().toUpperCase().replace(/\s+/g, '') : '');
const publicFlight = /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/;
const flightInput = /^(?:[A-Z0-9]{2}\d{1,4}[A-Z]?|[A-Z]{3}\d[A-Z0-9]{0,6})$/;
const today = () => new Date().toISOString().slice(0, 10);
const leaf = (value) => value === null || (typeof value === 'string' && value.length <= 2000);
function validDate(value) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !value.startsWith('0000')
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}
function validSource(value, flight, date) {
  if (value === null) return flight === null;
  if (typeof value !== 'string' || !flight) return false;
  try {
    const url = new URL(value);
    const [year, month, day] = date.split('-').map(Number);
    return (
      url.origin === 'https://www.flightstats.com'
      && !url.username
      && !url.password
      && !url.hash
      && url.pathname
        === `/v2/flight-tracker/${flight.slice(0, 2)}/${flight.slice(2)}`
      && [...url.searchParams.keys()].sort().join(',') === 'date,month,year'
      && url.searchParams.get('year') === String(year)
      && url.searchParams.get('month') === String(month)
      && url.searchParams.get('date') === String(day)
    );
  } catch {
    return false;
  }
}
function validResponse(data, query, date) {
  if (
    !data
    || data.query !== query
    || data.date !== date
    || data.source !== 'FlightStats'
    || data.referenceData !== true
    || typeof data.available !== 'boolean'
    || !Number.isFinite(data.retrievedAt)
    || data.retrievedAt <= 0
    || !Number.isFinite(new Date(data.retrievedAt * 1000).getTime())
    || !leaf(data.message)
    || !(
      data.flightNumber === null
      || (typeof data.flightNumber === 'string' && publicFlight.test(data.flightNumber))
    )
    || !validSource(data.sourceUrl, data.flightNumber, date)
  ) return false;
  if (!data.available) return data.itinerary === null;
  const { itinerary } = data;
  return (
    data.flightNumber !== null
    && !!itinerary
    && ['origin', 'destination'].every(
      (key) => itinerary[key]
        && ['iata', 'name'].every((field) => leaf(itinerary[key][field])),
    )
    && ['departure', 'arrival'].every(
      (key) => itinerary[key]
        && ['scheduled', 'estimated', 'actual'].every((field) => leaf(itinerary[key][field])),
    )
    && ['status', 'registration', 'aircraftType'].every((key) => leaf(itinerary[key]))
  );
}
function candidate(watch) {
  const candidates = [
    watch?.flight?.callsign,
    watch?.lastKnown?.flight?.callsign,
    watch?.target?.kind === 'callsign' ? watch.target.value : null,
  ];
  for (let index = 0; index < candidates.length; index += 1) {
    const value = candidates[index];
    const flight = normalize(value);
    if (flight.length <= 10 && flightInput.test(flight)) return flight;
  }
  return '';
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// The form belongs to the persistent followed panel, never the re-rendered detail card.
/** @param {{ isActive: () => boolean, report?: (message: string) => void }} options */
export function createFlightItineraryView({ isActive, report = () => {} }) {
  const form = document.querySelector('#flight-itinerary-form');
  const flight = /** @type {HTMLInputElement} */ (
    document.querySelector('#flight-itinerary-flight')
  );
  const date = /** @type {HTMLInputElement} */ (
    document.querySelector('#flight-itinerary-date')
  );
  const result = /** @type {HTMLElement} */ (
    document.querySelector('#flight-itinerary-result')
  );
  const selection = document.querySelector('#flight-itinerary-selection');
  let generation = 0;
  let controller = null;
  let deadline = null;
  let selectedId = null;
  let selectedCallsign = '';
  let retryAt = 0;
  result.setAttribute('aria-live', 'polite');
  // Long source strings must also fit the narrow focus rail and mobile viewport.
  result.style.overflowWrap = 'anywhere';
  date.value = today();

  function clear() {
    generation += 1;
    controller?.abort();
    controller = null;
    clearTimeout(deadline);
    deadline = null;
    result.replaceChildren();
    result.hidden = true;
  }

  function alert(message) {
    result.replaceChildren();
    const node = element('p', message);
    node.setAttribute('role', 'alert');
    result.append(node);
    result.hidden = false;
    report(message);
  }

  function reset() {
    clear();
    selectedId = null;
    selectedCallsign = '';
    flight.value = '';
    date.value = today();
    if (selection) selection.textContent = '';
  }

  function select(watch) {
    if (!isActive() || !watch) {
      reset();
      return;
    }
    const callsign = candidate(watch);
    if (watch.id === selectedId && callsign === selectedCallsign) return;
    clear();
    selectedId = watch.id;
    selectedCallsign = callsign;
    flight.value = callsign;
    if (selection) {
      selection.textContent = callsign
        ? `Selected callsign: ${callsign}. Submit to look up a public flight reference.`
        : 'No flight callsign reported. Enter a public flight number to look up its itinerary.';
    }
  }

  function render(data) {
    result.replaceChildren();
    result.hidden = false;
    result.append(
      element(
        'p',
        'DATE-SPECIFIC PUBLIC FLIGHT REFERENCE · NOT LIVE POSITIONS',
        'history-note',
      ),
    );
    result.append(
      element(
        'p',
        `Query: ${data.query} · Date: ${data.date} · Public flight number: ${data.flightNumber || 'Unresolved'}`,
      ),
    );
    result.append(
      element(
        'p',
        'This reference is not a guarantee of the aircraft’s current assignment. Times and time zones are shown exactly as published, without conversion.',
        'history-note',
      ),
    );
    if (data.available) {
      const { itinerary } = data;
      const airport = (value) => [value.iata, value.name].filter(Boolean).join(' — ') || 'Not reported';
      result.append(
        element(
          'p',
          `${airport(itinerary.origin)} → ${airport(itinerary.destination)}`,
        ),
      );
      const list = element('dl', undefined, 'aircraft-reference');
      const row = (label, value) => {
        const entry = element('div');
        entry.append(element('dt', label), element('dd', value || 'Not reported'));
        list.append(entry);
      };
      ['departure', 'arrival'].forEach((direction) => {
        ['scheduled', 'estimated', 'actual'].forEach((kind) => {
          row(
            `${direction[0].toUpperCase()}${direction.slice(1)} — ${kind}`,
            itinerary[direction][kind],
          );
        });
      });
      row('Status', itinerary.status);
      if (itinerary.aircraftType) row('Aircraft type', itinerary.aircraftType);
      if (itinerary.registration) row('Reported registration', itinerary.registration);
      result.append(list);
    } else {
      result.append(
        element(
          'p',
          'No public itinerary is available for this flight and date. No route has been inferred.',
        ),
      );
    }
    if (data.message) result.append(element('p', data.message, 'history-note'));
    result.append(
      element(
        'p',
        `Retrieved ${new Date(data.retrievedAt * 1000).toISOString()}`,
        'history-note',
      ),
    );
    if (data.sourceUrl) {
      const link = element('a', 'View source on FlightStats ↗', 'text-button');
      link.href = data.sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      result.append(link);
    }
  }

  const isOnline = () => navigator.onLine !== false;

  async function submit(event) {
    event.preventDefault();
    clear();
    if (!isActive()) return;
    if (!isOnline() || document.hidden) {
      alert('Flight itinerary lookups are paused while offline or hidden.');
      return;
    }
    const query = normalize(flight.value);
    const chosenDate = date.value;
    if (query.length > 10 || !flightInput.test(query) || !validDate(chosenDate)) {
      alert('Enter a public flight number or reported callsign and a valid date.');
      return;
    }
    if (Date.now() < retryAt) {
      alert('FlightStats lookups are paused. Please try again later.');
      return;
    }
    const token = generation;
    const request = new AbortController();
    controller = request;
    result.hidden = false;
    result.append(element('p', 'Reading public flight itinerary…'));
    // Invalidate the generation as well as aborting: a late JSON reader may ignore abort.
    deadline = setTimeout(() => {
      if (token !== generation) return;
      clear();
      if (isActive() && !document.hidden && navigator.onLine !== false) alert('The flight itinerary lookup timed out.');
    }, 12_000);
    try {
      const response = await fetch(
        `/api/flight-itinerary?${new URLSearchParams({ flight: query, date: chosenDate })}`,
        {
          cache: 'no-store',
          signal: request.signal,
        },
      );
      // Honor a cooldown even if the error body is not valid JSON.
      const header = response.headers.get('Retry-After');
      const seconds = header !== null && header.trim() !== '' ? Number(header) : NaN;
      const headerRetry = Number.isFinite(seconds)
        ? Date.now() + Math.max(0, seconds) * 1000
        : Date.parse(header);
      if (!response.ok && Number.isFinite(headerRetry)) retryAt = Math.max(retryAt, headerRetry);
      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error('The itinerary service returned invalid reference data.');
      }
      if (
        token !== generation
        || request.signal.aborted
        || !isActive()
        || document.hidden
        || !isOnline()
      ) return;
      if (!response.ok) {
        if (Number.isFinite(data?.retryAfter) && data.retryAfter > 0) {
          retryAt = Math.max(retryAt, Date.now() + data.retryAfter * 1000);
        }
        throw new Error(
          typeof data?.message === 'string'
            ? data.message
            : 'Public flight itinerary information is unavailable.',
        );
      }
      if (!validResponse(data, query, chosenDate)) throw new Error('The itinerary service returned invalid reference data.');
      render(data);
    } catch (error) {
      if (token === generation && isActive() && !document.hidden && isOnline()) {
        alert(
          error.message || 'Public flight itinerary information is unavailable.',
        );
      }
    } finally {
      if (token === generation) {
        clearTimeout(deadline);
        deadline = null;
        controller = null;
      }
    }
  }

  form.addEventListener('submit', (event) => {
    submit(event);
  });
  [flight, date].forEach((input) => {
    input.addEventListener('input', clear);
    input.addEventListener('change', clear);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clear();
  });
  window.addEventListener('offline', clear);
  window.addEventListener('pagehide', clear);
  return {
    select,
    reset,
    focus() {
      if (!isActive() || document.body.classList.contains('followed-focus')) return;
      flight.focus({ preventScroll: true });
      form.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
  };
}

export default createFlightItineraryView;
