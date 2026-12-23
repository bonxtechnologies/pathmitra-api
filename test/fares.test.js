const test = require('node:test');
const assert = require('node:assert/strict');
const fares = require('../src/lib/fares');

const bike = {
  slug: 'bike',
  minFare: 30,
  perKmRate: 9,
  waitFreeMin: 3,
  waitPerMin: 1,
  outstationSlabs: [{ upToKm: 100, fare: 900 }, { upToKm: 50, fare: 500 }],
  parcelMinFare: 40,
  parcelPerKm: 10,
};

test('city ride is per km with a minimum fare', () => {
  assert.equal(fares.fareFor(bike, 'CITY_RIDE', 1), 30);
  assert.equal(fares.fareFor(bike, 'CITY_RIDE', 10), 90);
});

test('parcel uses its own minimum and per-km rate', () => {
  assert.equal(fares.fareFor(bike, 'PARCEL', 2), 40);
  assert.equal(fares.fareFor(bike, 'PARCEL', 6), 60);
});

test('other-city parcel uses parcel rates (not outstation slabs)', () => {
  assert.equal(fares.fareFor(bike, 'PARCEL', 80, { outstation: true }), 800);
  assert.equal(fares.fareFor(bike, 'PARCEL', 120, { outstation: true }), 1200);
  assert.equal(fares.fareFor({ ...bike, outstationSlabs: [] }, 'PARCEL', 80, { outstation: true }), 800);
  assert.equal(fares.coversOutstation(bike, 80), true);
  assert.equal(fares.coversOutstation(bike, 120), false);
});

test('outstation detection by distance or cities', () => {
  assert.equal(fares.isOutstation({ distanceKm: 51 }), true);
  // Short hops stay city rides even if city labels differ (noisy geocoder / draft defaults)
  assert.equal(fares.isOutstation({ distanceKm: 10, fromCity: 'Delhi', toCity: 'Agra' }), false);
  assert.equal(fares.isOutstation({ distanceKm: 35, fromCity: 'Delhi', toCity: 'Agra' }), true);
  assert.equal(fares.isOutstation({ distanceKm: 10, fromCity: 'Delhi', toCity: 'Delhi' }), false);
});

test('other city uses the first slab that covers the distance', () => {
  assert.equal(fares.fareFor(bike, 'MULTI_CITY', 30), 500);
  assert.equal(fares.fareFor(bike, 'MULTI_CITY', 50), 500);
  assert.equal(fares.fareFor(bike, 'MULTI_CITY', 51), 900);
  assert.equal(fares.fareFor(bike, 'MULTI_CITY', 101), null);
  assert.equal(fares.maxOutstationKm(bike), 100);
});

test('personal openDestination extrapolates beyond last outstation slab', () => {
  // Beyond 100 km slab: 900 + 1×9 = 909
  assert.equal(fares.fareFor(bike, 'MULTI_CITY', 101, { openDestination: true }), 909);
  assert.equal(
    fares.fareFor({ ...bike, outstationSlabs: [] }, 'MULTI_CITY', 80, { openDestination: true }),
    720
  );
});

test('waiting is free for the first minutes, then per minute', () => {
  const rule = fares.waitingRule(bike, 'CITY_RIDE');
  const arrived = new Date('2026-10-20T10:00:00Z');
  assert.deepEqual(fares.waitingCharge(rule, arrived, new Date('2026-10-20T10:02:30Z')), { minutes: 0, amount: 0 });
  assert.deepEqual(fares.waitingCharge(rule, arrived, new Date('2026-10-20T10:08:00Z')), { minutes: 5, amount: 5 });
  assert.deepEqual(fares.waitingCharge(rule, null, new Date()), { minutes: 0, amount: 0 });
});

test('no waiting for buses or other-city trips', () => {
  assert.equal(fares.waitingRule({ ...bike, slug: 'bus' }, 'CITY_RIDE'), null);
  assert.equal(fares.waitingRule(bike, 'MULTI_CITY'), null);
  assert.equal(fares.waitingRule({ ...bike, waitPerMin: 0 }, 'PARCEL'), null);
});

test('slabs are cleaned, sorted and de-duplicated', () => {
  assert.deepEqual(
    fares.cleanSlabs([{ upToKm: 200, fare: 1700.4 }, { upToKm: 0, fare: 1 }, { upToKm: 100, fare: 900 }, { upToKm: 100, fare: 1 }, 'x']),
    [{ upToKm: 100, fare: 900 }, { upToKm: 200, fare: 1700 }]
  );
});
