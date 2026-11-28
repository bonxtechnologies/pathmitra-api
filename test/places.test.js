const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const places = require('../src/services/placesService');

describe('placesService demo fallback', () => {
  it('searches Bilaspur landmarks without a Google key', async () => {
    const rows = await places.autocomplete('magneto', { lat: 22.08, lng: 82.15, limit: 5 });
    assert.ok(rows.length >= 1);
    assert.equal(rows[0].source, 'demo');
    assert.ok(rows[0].placeId);
    assert.ok(Number.isFinite(rows[0].lat));
  });

  it('resolves demo place details', async () => {
    const place = await places.details('bsp1');
    assert.equal(place.city, 'Bilaspur');
    assert.equal(place.placeId, 'bsp1');
  });

  it('normalizes places/ prefix on place ids', () => {
    assert.equal(places.normalizePlaceId('places/ChIJabc'), 'ChIJabc');
    assert.equal(places.normalizePlaceId('ChIJabc'), 'ChIJabc');
  });

  it('reports mapsConfigured from env', () => {
    assert.equal(typeof places.mapsConfigured(), 'boolean');
  });

  it('issues session tokens', () => {
    const a = places.newSessionToken();
    const b = places.newSessionToken();
    assert.ok(a && a !== b);
  });
});
