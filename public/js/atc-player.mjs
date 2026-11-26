import { escapeHtml as esc } from './flight-utils.mjs';

export function publicMediaUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\#]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === 'https:'
      && !url.username
      && !url.password
      && !url.port
      && host.includes('.')
      && !/^\d+(?:\.\d+){3}$/.test(host)
      && !host.includes(':')
      && !/(^|\.)(localhost|local|internal)$/.test(host)
      && host
        .split('.')
        .every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
    );
  } catch {
    return false;
  }
}
export function atcDirectoryUrl(airport) {
  return /^[A-Z]{4}$/.test(airport)
    ? `https://www.liveatc.net/search/?icao=${airport}`
    : null;
}
export function validAtcFeed(feed) {
  return Boolean(
    feed
      && typeof feed.id === 'string'
      && /^[a-z0-9_-]{1,64}$/.test(feed.id)
      && typeof feed.label === 'string'
      && feed.label.length > 0
      && feed.label.length <= 120
      && typeof feed.provider === 'string'
      && feed.provider.length > 0
      && feed.provider.length <= 120
      && publicMediaUrl(feed.streamUrl)
      && publicMediaUrl(feed.providerUrl)
      && (feed.mimeType == null
        || ['audio/mpeg', 'audio/ogg', 'audio/aac', 'audio/mp4'].includes(
          feed.mimeType,
        )),
  );
}

export function createAtcPlayer({ container: playerContainer, airport }) {
  const container = playerContainer;
  let request;
  let destroyed = false;
  let audio = null;
  let feeds = [];
  let selectedId = null;
  let loadId = 0;
  let disconnected = false;
  let playbackFailed = false;
  const directory = atcDirectoryUrl(airport);
  function setStatus(message) {
    const status = container.querySelector('#atc-playback-status');
    if (status) status.textContent = message;
  }

  function stop(message = 'Stopped. Press Play to connect to the selected feed.') {
    disconnected = true;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio
        .querySelectorAll('source')
        .forEach((source) => source.removeAttribute('src'));
      audio.load();
    }
    setStatus(message);
  }

  function directoryMarkup() {
    return `<div class="atc-directory"><h3>Public ATC radio</h3><p>Check this airport’s public listings on LiveATC and choose a feed on the provider’s site.</p><a class="atc-directory-link" href="${esc(directory)}" target="_blank" rel="noopener noreferrer">Check ${esc(airport)} feeds on LiveATC ↗</a><p class="atc-note">Directory link only: coverage and live availability have not been verified. Some airports and countries do not permit public ATC broadcasts. Follow local law and the provider’s listening terms.</p></div>`;
  }

  function setupAudio(id) {
    stop();
    const mount = container.querySelector('#atc-audio-mount');
    if (!mount) return;
    mount.replaceChildren();
    selectedId = id;
    const feed = feeds.find((feedItem) => feedItem.id === id);
    if (!feed) {
      audio = null;
      return;
    }
    const credit = container.querySelector('#atc-feed-credit');
    credit.innerHTML = `Source: <a href="${esc(feed.providerUrl)}" target="_blank" rel="noopener noreferrer">${esc(feed.provider)}</a>${feed.frequency ? ` · ${esc(feed.frequency)}` : ''}`;
    audio = document.createElement('audio');
    audio.id = 'atc-audio';
    audio.controls = true;
    audio.preload = 'none';
    audio.setAttribute('aria-label', `${airport} ${feed.label} ATC audio`);
    // No CORS attribute or relay: native media loads directly from the permitted source.
    // Leave src unset until an explicit Play action: even metadata preloading
    // would otherwise contact a third-party audio server.
    const player = audio;
    playbackFailed = false;
    const report = (message) => {
      if (!destroyed && audio === player && player.isConnected) setStatus(message);
    };
    player.addEventListener('play', () => {
      disconnected = false;
      playbackFailed = false;
      report('Connecting to the source…');
    });
    player.addEventListener('playing', () => {
      disconnected = false;
      report('Playing source stream · timing and live status are not verified.');
    });
    player.addEventListener('waiting', () => report('Buffering source audio…'));
    player.addEventListener('stalled', () => report('The source has stopped sending audio. Availability is unverified.'));
    player.addEventListener('pause', () => {
      if (
        !disconnected
        && !playbackFailed
        && !player.error
        && player.getAttribute('src')
      ) report('Paused.');
    });
    player.addEventListener('ended', () => report('The source stream ended. No replacement audio is played.'));
    player.addEventListener('error', () => {
      if (audio === player && player.getAttribute('src')) {
        playbackFailed = true;
        report(
          'This feed could not play. It may be offline, blocked, or unsupported by your browser. No replacement audio is played.',
        );
      }
    });
    mount.appendChild(player);
    if (!navigator.onLine || document.hidden) {
      stop(
        'Disconnected while offline or hidden. Press Play after returning to reconnect.',
      );
    } else {
      setStatus(
        'Ready · press Play to contact the source. Nothing plays automatically.',
      );
    }
  }

  async function playSelected() {
    const feed = feeds.find((feedItem) => feedItem.id === selectedId);
    const player = audio;
    if (!feed || !player || destroyed) return;
    if (!navigator.onLine || document.hidden) {
      stop('Audio cannot connect while offline or hidden.');
      return;
    }
    if (!player.getAttribute('src')) player.src = feed.streamUrl;
    disconnected = false;
    playbackFailed = false;
    if (player.error) player.load();
    setStatus('Connecting to the source…');
    try {
      await player.play();
    } catch {
      if (!destroyed && audio === player && player.getAttribute('src')) {
        playbackFailed = true;
        setStatus(
          'The feed could not start. It may be offline, blocked, or unsupported. No replacement audio is played.',
        );
      }
    }
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    stop();
    audio = null;
    loadId += 1;
    const id = loadId;
    container.innerHTML = '<div class="list-state atc-loading"><span class="loading-ring"></span><p>Loading public ATC listening options…</p></div>';
    try {
      const response = await fetch(`/api/atc?${new URLSearchParams({ airport })}`, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
      });
      const data = await response.json();
      if (destroyed || id !== loadId) return;
      if (!response.ok) throw new Error(data.message || 'ATC listening options are unavailable.');
      if (
        data.airport !== airport
        || !Array.isArray(data.feeds)
        || data.feeds.length > 500
        || data.feeds.some((feed) => !validAtcFeed(feed))
        || new Set(data.feeds.map((feed) => feed.id)).size !== data.feeds.length
      ) {
        throw new Error(
          'The server did not return valid permitted feeds for this airport.',
        );
      }
      feeds = data.feeds;
      const controls = feeds.length
        ? `<div class="atc-configured"><span class="metric-label">CONFIGURED PERMITTED FEEDS · AVAILABILITY UNVERIFIED</span><label for="atc-feed-select">Choose a source</label><select id="atc-feed-select">${feeds.map((feed) => `<option value="${esc(feed.id)}">${esc(feed.label)}${feed.frequency ? ` · ${esc(feed.frequency)}` : ''}</option>`).join('')}</select><button id="atc-play" class="follow-button atc-play-button">Play radio</button><div id="atc-audio-mount"></div><p id="atc-playback-status" class="atc-status" role="status"></p><p id="atc-feed-credit" class="atc-note"></p><button id="atc-stop" class="text-button">Disconnect radio</button></div>`
        : '<div class="atc-no-feeds"><strong>No in-app feeds are configured for this airport.</strong><p>Use the public directory link below to check for coverage. In-app playback requires a source you have permission to embed, configured in <code>data/atc-feeds.json</code>.</p></div>';
      container.innerHTML = `${controls}${directoryMarkup()}<p class="atc-note">No stream is scraped, recorded, or re-broadcast by this app. Streams can be delayed or interrupted and are not operational flight guidance. Switching airports/tabs or hiding the browser tab disconnects in-app audio.</p><button id="atc-reload" class="text-button">Reload listening options</button>`;
      container
        .querySelector('#atc-feed-select')
        ?.addEventListener('change', (event) => setupAudio(event.target.value));
      container.querySelector('#atc-play')?.addEventListener('click', playSelected);
      container.querySelector('#atc-stop')?.addEventListener('click', () => stop());
      container.querySelector('#atc-reload').addEventListener('click', load);
      if (feeds.length) setupAudio(feeds[0].id);
    } catch (error) {
      if (destroyed || id !== loadId || error.name === 'AbortError') return;
      container.innerHTML = `<div class="airport-board-error"><h3>In-app radio unavailable</h3><p>${esc(error.name === 'TimeoutError' ? 'The listening-options request timed out.' : error.message)}</p></div>${directoryMarkup()}<button id="atc-reload" class="text-button">Retry listening options</button>`;
      container.querySelector('#atc-reload').addEventListener('click', load);
    }
  }

  function restoreSource() {
    const feed = feeds.find((feedItem) => feedItem.id === selectedId);
    if (
      audio
      && feed
      && navigator.onLine
      && !document.hidden
      && !audio.getAttribute('src')
    ) {
      setStatus(
        'Ready to reconnect · press Play radio. Nothing resumes automatically.',
      );
    }
  }

  function visibility() {
    if (document.hidden) {
      stop(
        'Disconnected while the browser tab was hidden. Return and press Play to reconnect.',
      );
    } else restoreSource();
  }

  function offline() {
    stop(
      'Disconnected because the browser is offline. No cached or recorded audio is played.',
    );
  }

  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('offline', offline);
  window.addEventListener('online', restoreSource);
  load();
  return {
    destroy() {
      destroyed = true;
      loadId += 1;
      request?.abort();
      stop();
      audio = null;
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', restoreSource);
      container.replaceChildren();
    },
  };
}
