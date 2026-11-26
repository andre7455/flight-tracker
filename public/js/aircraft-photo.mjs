import { escapeHtml as esc } from './flight-utils.mjs';

function allowedPhotoUrl(value, image) {
  if (
    typeof value !== 'string'
    || value.length > 2048
    || /[\s\\#]/.test(value)
    || [...value].some((character) => character.charCodeAt(0) <= 31)
  ) return false;
  try {
    const url = new URL(value);
    if (
      !/^https:\/\/(?:airport-data\.com|www\.airport-data\.com|image\.airport-data\.com)\//.test(
        value,
      )
      || url.username
      || url.password
      || url.port
    ) return false;
    const main = ['airport-data.com', 'www.airport-data.com'].includes(url.hostname);
    return image
      ? ((main && url.pathname.startsWith('/images/aircraft/thumbnails/'))
          || (url.hostname === 'image.airport-data.com'
            && url.pathname.startsWith('/aircraft/')))
          && /\.(jpe?g|png|webp|gif)$/i.test(url.pathname)
      : main && /^\/aircraft\/photo\/[^/]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}
export function validAircraftPhoto(photo) {
  return Boolean(
    photo
      && allowedPhotoUrl(photo.imageUrl, true)
      && allowedPhotoUrl(photo.pageUrl, false)
      && typeof photo.photographer === 'string'
      && photo.photographer.trim()
      && photo.photographer.length <= 200,
  );
}
export function photoMarkup({
  icao24, loading, data, error,
}) {
  if (loading) return '<div class="photo-placeholder"><span class="loading-ring"></span><span>Looking up aircraft photograph…</span></div>';
  if (error) return `<div class="photo-placeholder"><span>${esc(error)}</span><button class="text-button" data-photo-retry>Retry photograph</button></div>`;
  if (!data?.available || !validAircraftPhoto(data.photo)) return '<div class="photo-placeholder"><span>No reference photograph is available for this aircraft.</span></div>';
  const { photo } = data;
  return `<figure class="aircraft-photo-figure"><a href="${esc(photo.pageUrl)}" target="_blank" rel="noopener" title="Open the original aircraft photograph"><img class="aircraft-photo-image" src="${esc(photo.imageUrl)}" alt="Reference photograph matched to aircraft ICAO ${esc(icao24.toUpperCase())}" decoding="async"></a><figcaption><span>Photo © ${esc(photo.photographer)}</span><a href="${esc(photo.pageUrl)}" target="_blank" rel="noopener">Airport-Data.com ↗</a></figcaption></figure><p class="aircraft-photo-note">Reference photo matched by ICAO address—not a live image or proof of current livery.</p>`;
}

/** Cache only reference JSON/URLs, never image binaries or blobs. */
export function createAircraftPhotos() {
  const cache = new Map();
  let current = null;
  let request = null;
  let generation = 0;
  const container = () => document.getElementById('aircraft-photo');
  const photoLoader = {
    render() {
      const node = container();
      if (!node || !current) return;
      node.innerHTML = photoMarkup(current);
      node
        .querySelector('[data-photo-retry]')
        ?.addEventListener('click', () => photoLoader.load(current.icao24, true));
      const image = node.querySelector('img');
      image?.addEventListener('error', () => {
        if (
          !node.isConnected
          || container() !== node
          || current?.icao24 !== node.dataset.icao
        ) return;
        current.error = 'The reference photograph could not be loaded. No substitute image is shown.';
        photoLoader.render();
      });
      node.dataset.icao = current.icao24;
    },
    async load(icao24, force = false) {
      request?.abort();
      generation += 1;
      const id = generation;
      const saved = cache.get(icao24);
      if (!force && saved && saved.expires > Date.now()) {
        current = { icao24, data: saved.data, expires: saved.expires };
        photoLoader.render();
        return;
      }
      cache.delete(icao24);
      current = { icao24, loading: true };
      photoLoader.render();
      request = new AbortController();
      try {
        const response = await fetch(
          `/api/photos?${new URLSearchParams({ icao24 })}`,
          {
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
          },
        );
        const data = await response.json();
        if (id !== generation || current?.icao24 !== icao24) return;
        if (!response.ok) {
          throw new Error(
            data.message || 'Aircraft photograph lookup is unavailable.',
          );
        }
        if (
          data.icao24 !== icao24
          || data.source !== 'Airport-Data.com'
          || data.referenceData !== true
          || typeof data.available !== 'boolean'
          || (data.available && !validAircraftPhoto(data.photo))
          || (!data.available && data.photo != null)
        ) {
          throw new Error(
            'The server did not return a valid reference photo for this aircraft.',
          );
        }
        const expires = Date.now() + (data.available ? 900000 : 60000);
        cache.set(icao24, { data, expires });
        if (cache.size > 100) cache.delete(cache.keys().next().value);
        current = { icao24, data, expires };
        photoLoader.render();
      } catch (error) {
        if (id !== generation || error.name === 'AbortError') return;
        current = {
          icao24,
          error:
            error.name === 'TimeoutError'
              ? 'Photograph lookup timed out. No substitute image is shown.'
              : error.message,
          expires: Date.now() + 60000,
        };
        photoLoader.render();
      }
    },
  };

  return {
    mount(flight) {
      const icao24 = flight.icao24.toLowerCase();
      if (!/^[a-f0-9]{6}$/.test(icao24)) {
        this.clear();
        return;
      }
      if (
        current?.icao24 === icao24
        && (current.loading || current.expires > Date.now())
      ) photoLoader.render();
      else photoLoader.load(icao24);
    },
    clear() {
      generation += 1;
      request?.abort();
      current = null;
      container()?.replaceChildren();
    },
  };
}
