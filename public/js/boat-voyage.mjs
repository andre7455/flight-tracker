import { MMSI_PATTERN, escapeHtml as esc, timestamp } from './boat-utils.mjs';

const fields = [
  ['lastPort', 'Last reported port — not a confirmed origin'],
  ['lastDeparture', 'Reported departure from last port (ATD)'],
  ['destination', 'Reported destination'],
  ['estimatedArrival', 'Estimated arrival (ETA) — not an actual arrival'],
  ['lastArrival', 'Reported arrival at last port (ATA)'],
  ['positionReceived', 'Age of provider’s associated AIS report'],
];

/** @param {{ isActive: () => boolean, report?: (message: string) => void }} options */
export function createBoatVoyageView({ isActive, report = () => {} }) {
  const card = /** @type {HTMLElement} */ (
    document.querySelector('#boat-voyage-card')
  );
  let generation = 0;
  let controller;
  let selected = null;
  let retryAt = 0;
  const header = () => `<div class="detail-header"><span class="flight-avatar">↔</span><div><h2>Voyage details</h2><p>MMSI ${esc(selected)} · No API key</p></div><button type="button" id="boat-voyage-close" class="icon-button" aria-label="Close voyage details">×</button></div>`;
  function render(body) {
    card.hidden = false;
    card.innerHTML = `${header()}<div class="detail-body" aria-live="polite">${body}</div>`;
  }

  function close() {
    generation += 1;
    controller?.abort();
    controller = null;
    card.hidden = true;
    card.innerHTML = '';
  }

  async function lookup(mmsi) {
    if (!isActive()) return;
    if (!MMSI_PATTERN.test(mmsi)) {
      report('Enter a nine-digit MMSI for voyage details.');
      return;
    }
    close();
    selected = mmsi;
    const token = generation;
    const retry = '<button type="button" id="boat-voyage-retry" class="text-button">Retry voyage lookup</button>';
    if (navigator.onLine === false || document.hidden || Date.now() < retryAt) {
      render(
        `<p role="alert">${navigator.onLine === false ? 'The browser is offline.' : 'Voyage lookups are paused. Please try again later.'}</p>${retry}`,
      );
      return;
    }
    controller = new AbortController();
    const request = controller;
    const deadline = setTimeout(() => request.abort(), 12_000);
    render(
      '<div class="list-state"><span class="loading-ring"></span><p>Reading public voyage information…</p></div>',
    );
    try {
      const response = await fetch(
        `/api/boat-voyage?mmsi=${encodeURIComponent(mmsi)}`,
        {
          cache: 'no-store',
          signal: request.signal,
        },
      );
      const data = await response.json();
      if (generation !== token || !isActive()) return;
      if (!response.ok) {
        const seconds = Math.max(
          Number(data?.retryAfter) || 0,
          Number(response.headers.get('Retry-After')) || 0,
        );
        if (Number.isFinite(seconds) && seconds > 0) retryAt = Date.now() + seconds * 1000;
        throw new Error(
          typeof data?.message === 'string'
            ? data.message
            : 'Public voyage information is unavailable.',
        );
      }
      if (
        data?.mmsi !== mmsi
        || data.referenceData !== true
        || data.source !== 'VesselFinder'
        || !Number.isFinite(data.retrievedAt)
        || typeof data.available !== 'boolean'
        || !/^https:\/\/www\.vesselfinder\.com\/vessels\/details\/(?:\d{7}|\d{9})$/.test(
          data.sourceUrl,
        )
        || (data.available
          && (!data.voyage
            || fields.some(
              ([key]) => data.voyage[key] !== null
                && (typeof data.voyage[key] !== 'string'
                  || data.voyage[key].length > 500),
            )))
      ) {
        throw new Error('The voyage service returned invalid reference data.');
      }
      const rows = data.available
        ? `<dl class="aircraft-reference">${fields.map(([key, label]) => `<div><dt>${esc(label)}</dt><dd>${esc(data.voyage[key] || 'Not publicly available')}</dd></div>`).join('')}</dl>`
        : '<p>No public voyage details were found for this MMSI.</p>';
      render(
        `<p class="history-note">PUBLIC VOYAGE REFERENCE · NOT LIVE POSITIONS<br>Times are shown exactly as published; a year or time zone may be missing. A last port is not proof of the voyage’s origin, and an ETA is not an actual arrival.</p>${rows}<p class="history-note">${esc(typeof data.message === 'string' ? data.message : '')}</p><p class="history-note">Retrieved ${esc(timestamp(data.retrievedAt))} · Source reports can be older.</p><a class="text-button" href="${esc(data.sourceUrl)}" target="_blank" rel="noopener noreferrer">View source on VesselFinder ↗</a><p class="history-note">This lookup does not place vessels on the map, create follows, or change AIS tracking.</p>`,
      );
    } catch (error) {
      if (generation === token && isActive()) {
        render(
          `<p role="alert">${esc(request.signal.aborted ? 'The voyage lookup timed out.' : error.message || 'Public voyage information is unavailable.')}</p>${retry}`,
        );
      }
    } finally {
      clearTimeout(deadline);
      if (controller === request) controller = null;
    }
  }

  card.addEventListener('click', (event) => {
    const { target: eventTarget } = event;
    const target = /** @type {Element} */ (eventTarget);
    if (target.closest('#boat-voyage-close')) close();
    if (target.closest('#boat-voyage-retry') && selected) lookup(selected);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) close();
  });
  window.addEventListener('offline', close);
  return { lookup, close };
}

export default createBoatVoyageView;
