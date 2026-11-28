/**
 * Mirrors passenger/partner decode so API CI can catch algorithm regressions.
 * Client copies live under each app src/lib/polyline.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

function decodePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    result = 0;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    coords.push({ latitude: lat / 1e5, longitude: lng / 1e5 });
  }
  return coords;
}

describe('polyline decode', () => {
  it('decodes a known short polyline', () => {
    // Google sample: (38.5, -120.2), (40.7, -120.95), (43.252, -126.453)
    const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    assert.equal(pts.length, 3);
    assert.ok(Math.abs(pts[0].latitude - 38.5) < 0.001);
    assert.ok(Math.abs(pts[0].longitude - -120.2) < 0.001);
  });
});
