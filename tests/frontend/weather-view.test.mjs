import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isCurrentWeather,
  windLabel,
  visibilityLabel,
  renderAirportWeather,
} from '../../public/js/weather-view.mjs';

const report = (overrides) => ({
  available: true,
  source: 'NOAA Aviation Weather Center',
  airport: 'EGLL',
  observation: {
    station: 'EGLL',
    observedAt: Math.floor(Date.now() / 1000) - 600,
    temperatureC: 15,
    dewpointC: 9,
    windDirectionDegrees: 80,
    windVariable: false,
    windSpeedKt: 6,
    windGustKt: null,
    visibilitySm: 6,
    visibilityAtLeast: true,
    pressureHpa: 1031,
    flightCategory: 'VFR',
    clouds: [],
    ceilingFt: null,
    weather: null,
    rawMetar: 'METAR EGLL 311520Z AUTO 08006KT 9999 NCD 15/09 Q1031',
    reportType: 'METAR',
    ...overrides,
  },
});
test('weather freshness has an independent strict 90-minute limit and five-minute skew tolerance', () => {
  assert.equal(isCurrentWeather(10000, 15399.999), true);
  assert.equal(isCurrentWeather(10000, 15400), false);
  assert.equal(isCurrentWeather(10300, 10000), true);
  assert.equal(isCurrentWeather(10301, 10000), false);
  [null, undefined, 0, -1, NaN, Infinity, '10000'].forEach((iterationValue) => {
    const value = iterationValue;
    assert.equal(isCurrentWeather(value, 10000), false);
  });
});
test('wind formatting preserves calm, variable direction, gusts and unknown readings', () => {
  assert.equal(windLabel({ windSpeedKt: 0 }), 'Calm');
  assert.equal(
    windLabel({ windVariable: true, windSpeedKt: 7, windGustKt: 15 }),
    'Variable · 7 kt · gusts 15 kt',
  );
  assert.equal(
    windLabel({ windDirectionDegrees: 0, windSpeedKt: 8 }),
    '0° true · 8 kt',
  );
  assert.equal(windLabel({}), 'Unavailable');
  assert.equal(windLabel({ windSpeedKt: 10 }), 'Direction unavailable · 10 kt');
  assert.equal(
    windLabel({ windDirectionDegrees: 270 }),
    '270° true · speed unavailable',
  );
});
test('visibility preserves reported lower bounds and genuine zero', () => {
  assert.equal(
    visibilityLabel({ visibilitySm: 6, visibilityAtLeast: true }),
    '6+ SM',
  );
  assert.equal(visibilityLabel({ visibilitySm: 0 }), '0 SM');
  assert.equal(visibilityLabel({ visibilitySm: null }), 'Unavailable');
});
test('view identifies source, observation time and units without inventing clear weather or ceiling', () => {
  const html = renderAirportWeather({ data: report() });
  [
    'NOAA Aviation Weather Center',
    'Observed',
    'UTC',
    '°C',
    'hPa',
    '6',
    '+ SM',
    'No cloud layers supplied',
    'Not reported',
    'not instantaneous',
    'Independent of the historical',
    'Raw METAR',
  ].forEach((iterationValue) => {
    const text = iterationValue;
    assert.ok(html.includes(text), text);
  });
  assert.ok(!html.includes('Clear (reported)'));
});
test('view removes expired or unavailable observations and escapes raw upstream strings', () => {
  const stale = renderAirportWeather({
    data: report({ observedAt: Math.floor(Date.now() / 1000) - 5400 }),
  });
  assert.ok(stale.includes('Weather unavailable'));
  assert.ok(!stale.includes('1031'));
  const failed = renderAirportWeather({
    error: '<img src=x onerror=alert(1)>',
    data: report(),
  });
  assert.ok(failed.includes('&lt;img'));
  assert.ok(!failed.includes('1031'));
  const html = renderAirportWeather({
    data: report({
      rawMetar: '<script>alert(1)</script>',
      weather: '<img src=x>',
      clouds: [{ cover: 'BKN', baseFt: 500 }],
    }),
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('Broken at 500 ft'));
  const empty = renderAirportWeather({
    data: { available: false, observation: null },
  });
  assert.ok(empty.includes('No current METAR'));
  assert.ok(!empty.includes('weather-metrics'));
});
