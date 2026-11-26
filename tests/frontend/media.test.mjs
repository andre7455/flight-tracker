import test from 'node:test';
import assert from 'node:assert/strict';
import { validAircraftPhoto, photoMarkup } from '../../public/js/aircraft-photo.mjs';
import {
  publicMediaUrl,
  atcDirectoryUrl,
  validAtcFeed,
} from '../../public/js/atc-player.mjs';

const photo = {
  imageUrl:
    'https://airport-data.com/images/aircraft/thumbnails/001/939/001939596.jpg',
  pageUrl: 'https://airport-data.com/aircraft/photo/001939596',
  photographer: 'Example Photographer',
};
test('photo view preserves attribution, source URLs and reference context without stock fallbacks', () => {
  assert.equal(validAircraftPhoto(photo), true);
  const html = photoMarkup({ icao24: 'abc123', data: { available: true, photo } });
  [
    photo.imageUrl,
    photo.pageUrl,
    'Photo © Example Photographer',
    'ABC123',
    'not a live image',
    'current livery',
  ].forEach((iterationValue) => {
    const expected = iterationValue;
    assert.ok(html.includes(expected), expected);
  });
  assert.ok(
    !photoMarkup({ icao24: 'abc123', data: { available: false } }).includes('<img'),
  );
  assert.ok(
    !photoMarkup({
      icao24: 'abc123',
      error: 'Image unavailable',
      data: { available: true, photo },
    }).includes('<img'),
  );
});
test('photo URLs and credits cannot inject arbitrary images, links or markup', () => {
  [
    ['javascript', 'alert(1)'].join(':'),
    'http://airport-data.com/images/aircraft/thumbnails/x.jpg',
    'https://evil.example/photo.jpg',
    'https://airport-data.com@evil.example/photo.jpg',
    'https://airport-data.com/api/ac_thumb.json',
    'https://airport-data.com:444/images/aircraft/thumbnails/x.jpg',
  ].forEach((iterationValue) => {
    const imageUrl = iterationValue;
    assert.equal(validAircraftPhoto({ ...photo, imageUrl }), false, imageUrl);
  });
  assert.equal(
    validAircraftPhoto({ ...photo, pageUrl: 'https://evil.example/' }),
    false,
  );
  assert.equal(validAircraftPhoto({ ...photo, photographer: '' }), false);
  const html = photoMarkup({
    icao24: 'abc123',
    data: {
      available: true,
      photo: { ...photo, photographer: '<script>alert(1)</script>' },
    },
  });
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});
test('ATC links are airport-specific directory checks, not claims of feed coverage', () => {
  assert.equal(atcDirectoryUrl('KJFK'), 'https://www.liveatc.net/search/?icao=KJFK');
  ['JFK', 'kjfk', 'KJFK&foo=1', '<img>'].forEach((iterationValue) => {
    const code = iterationValue;
    assert.equal(atcDirectoryUrl(code), null);
  });
});
test('ATC player accepts only public HTTPS configuration and supported native media declarations', () => {
  const feed = {
    id: 'tower',
    label: 'Tower',
    streamUrl: 'https://radio.example/approved',
    provider: 'Feed owner',
    providerUrl: 'https://radio.example/terms',
    mimeType: 'audio/mpeg',
  };
  assert.equal(validAtcFeed(feed), true);
  assert.equal(validAtcFeed({ ...feed, mimeType: 'text/html' }), false);
  [
    ['javascript', 'alert(1)'].join(':'),
    'http://radio.example/audio',
    'https://user:secret@radio.example/audio',
    'https://127.0.0.1/audio',
    'https://[::1]/audio',
    'https://localhost/audio',
    'https://home.local/audio',
    'https://service.internal/audio',
    'https://radio.example:444/audio',
  ].forEach((iterationValue) => {
    const url = iterationValue;

    assert.equal(publicMediaUrl(url), false, url);
    assert.equal(validAtcFeed({ ...feed, streamUrl: url }), false, url);
  });
});
