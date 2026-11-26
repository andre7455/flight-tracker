import { escapeHtml as esc, ageLabel } from './flight-utils.mjs';

export const MAX_WEATHER_AGE_SECONDS = 5400;
export function isCurrentWeather(observedAt, now = Date.now() / 1000) {
  return (
    Number.isFinite(observedAt)
    && observedAt > 0
    && now - observedAt < MAX_WEATHER_AGE_SECONDS
    && observedAt - now <= 300
  );
}
const reading = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: 1 })
  : null);
export function windLabel(observation) {
  const speed = reading(observation.windSpeedKt);
  const gust = reading(observation.windGustKt);
  const direction = (() => {
    if (observation.windVariable) {
      return 'Variable';
    }
    if (reading(observation.windDirectionDegrees) !== null) {
      return `${reading(observation.windDirectionDegrees)}° true`;
    }
    return 'Direction unavailable';
  })();
  if (
    speed === null
    && gust === null
    && !observation.windVariable
    && observation.windDirectionDegrees == null
  ) return 'Unavailable';
  if (
    observation.windSpeedKt === 0
    && (observation.windGustKt == null || observation.windGustKt === 0)
  ) return 'Calm';
  return `${direction} · ${speed === null ? 'speed unavailable' : `${speed} kt`}${gust === null ? '' : ` · gusts ${gust} kt`}`;
}
export function visibilityLabel(observation) {
  const value = reading(observation.visibilitySm);
  return value === null
    ? 'Unavailable'
    : `${value}${observation.visibilityAtLeast ? '+' : ''} SM`;
}
const CLOUDS = {
  CLR: 'Clear (reported)',
  SKC: 'Sky clear (reported)',
  NSC: 'No significant clouds',
  NCD: 'No clouds detected',
  FEW: 'Few clouds',
  SCT: 'Scattered',
  BKN: 'Broken',
  OVC: 'Overcast',
  VV: 'Vertical visibility',
};
const metric = (label, value, unit) => `<div><span class="metric-label">${esc(label)}</span><span class="weather-metric-value">${esc(reading(value) ?? '—')}<small>${esc(unit)}</small></span></div>`;

export function renderAirportWeather({
  data, loading, error, rawOpen = false,
}) {
  const toolbar = `<div class="weather-toolbar"><h3>Latest airport weather</h3><button id="airport-weather-refresh" class="icon-button" aria-label="Refresh airport weather" title="Refresh airport weather" ${loading ? 'disabled' : ''}><svg aria-hidden="true"><use href="#i-refresh"/></svg></button></div>`;
  if (loading) return `${toolbar}<div class="list-state weather-loading"><span class="loading-ring"></span><p>Looking up the latest METAR report…</p></div>`;
  if (error) return `${toolbar}<div class="airport-board-error"><h3>Weather unavailable</h3><p>${esc(error)}</p><button id="airport-weather-retry" class="text-button">Retry weather lookup</button></div><p class="weather-note">No previous reading, forecast, or modeled substitute is shown.</p>`;
  if (!data?.available || !data.observation) return `${toolbar}<p class="history-empty">${esc(data?.message || 'No current METAR report is available for this airport.')}</p><p class="weather-note">Some airports do not issue METAR reports. No nearby station or modeled conditions have been substituted.</p><p class="weather-source">Source: NOAA Aviation Weather Center · METAR</p>`;
  const { observation } = data;
  if (!isCurrentWeather(observation.observedAt)) return `${toolbar}<div class="airport-board-error"><h3>Weather unavailable</h3><p>The observation does not meet the 90-minute freshness limit. No old reading is displayed.</p></div>`;
  const category = ['VFR', 'MVFR', 'IFR', 'LIFR'].includes(
    observation.flightCategory,
  )
    ? observation.flightCategory
    : null;
  const observed = new Date(observation.observedAt * 1000).toISOString();
  const clouds = (observation.clouds || []).map(
    (cloud) => `${CLOUDS[cloud.cover] || cloud.cover}${reading(cloud.baseFt) === null ? '' : ` at ${reading(cloud.baseFt)} ft`}`,
  );
  return `${toolbar}<div class="weather-observed"><span class="weather-category${category ? ` category-${category.toLowerCase()}` : ''}" title="Flight category as reported by the weather provider">${esc(category || 'Category unavailable')}</span><span id="weather-age">${esc(ageLabel(Date.now() / 1000 - observation.observedAt))}</span></div><p class="weather-timestamp">Station ${esc(observation.station)} · Observed <time datetime="${esc(observed)}">${esc(observed.slice(0, 10))} ${esc(observed.slice(11, 16))} UTC</time></p><div class="weather-metrics">${metric('Temperature', observation.temperatureC, '°C')}${metric('Dew point', observation.dewpointC, '°C')}${metric('Visibility', observation.visibilitySm, `${observation.visibilityAtLeast && observation.visibilitySm != null ? '+' : ''} SM`)}${metric('Pressure', observation.pressureHpa, 'hPa')}</div><dl class="weather-readings"><div><dt>Wind</dt><dd>${esc(windLabel(observation))}</dd></div><div><dt>Ceiling</dt><dd>${observation.ceilingFt == null ? 'Not reported' : `${esc(reading(observation.ceilingFt))} ft above ground`}</dd></div><div><dt>Cloud layers</dt><dd>${esc(clouds.join(' · ') || 'No cloud layers supplied')}</dd></div><div><dt>Weather codes</dt><dd>${esc(observation.weather || 'No weather codes supplied')}</dd></div></dl><details id="raw-weather" class="raw-weather" ${rawOpen ? 'open' : ''}><summary>Raw ${esc(observation.reportType || 'METAR')} report</summary><code>${esc(observation.rawMetar)}</code></details><p class="weather-note">Latest reported observation, not instantaneous conditions or a forecast. Independent of the historical arrivals/departures date. Reports 90 minutes old or older are hidden. For exploration only—not operational weather guidance.</p><p class="weather-source">Source: <a href="https://aviationweather.gov/" target="_blank" rel="noopener noreferrer">NOAA Aviation Weather Center</a> · METAR</p>`;
}
