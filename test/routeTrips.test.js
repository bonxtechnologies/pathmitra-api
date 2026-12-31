/**
 * Route-trip rules that do not need a database: per-leg seats, fare band, refunds, permissions.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-route-tests-0123456789';
process.env.REDIS_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/routeTripService');
const permissions = require('../src/lib/permissions');
const { DEFAULTS } = require('../src/services/settingsService');

// Bilaspur(0) → Bhatapara(1) → Simga(2) → Raipur(3), 4 seats
const trip = (bookings) => ({
  seatsTotal: 4,
  acceptParcels: true,
  parcelCapacityKg: 20,
  stops: [0, 1, 2, 3].map((seq) => ({ seq })),
  bookings,
});
const seat = (fromSeq, toSeq, seats, status = 'CONFIRMED') => ({ kind: 'SEAT', fromSeq, toSeq, seats, status });

test('a seat freed at a junction is sold again for the next stretch', () => {
  const t = trip([seat(0, 1, 4)]);
  assert.equal(svc.availability(t, 0, 1).seatsLeft, 0);
  assert.equal(svc.availability(t, 1, 3).seatsLeft, 4);
  assert.equal(svc.availability(t, 0, 3).seatsLeft, 0);
});

test('free seats are limited by the busiest leg of the stretch', () => {
  const t = trip([seat(0, 1, 1), seat(1, 3, 2), seat(0, 3, 1)]);
  assert.deepEqual(svc.legUsage(t).seats, [2, 3, 3]);
  assert.equal(svc.availability(t, 0, 3).seatsLeft, 1);
  assert.equal(svc.availability(t, 0, 1).seatsLeft, 2);
});

test('waitlisted, cancelled and finished bookings do not hold seats', () => {
  const t = trip([seat(0, 3, 4, 'WAITLIST'), seat(0, 3, 4, 'CANCELLED'), seat(0, 1, 4, 'COMPLETED'), seat(0, 3, 1, 'BOARDED')]);
  const a = svc.availability(t, 0, 3);
  assert.equal(a.seatsLeft, 3);
  assert.equal(a.waitlist, 1);
});

test('parcels use weight capacity, not seats', () => {
  const t = trip([{ kind: 'PARCEL', fromSeq: 0, toSeq: 2, seats: 0, parcelWeightKg: 15, status: 'CONFIRMED' }]);
  const a = svc.availability(t, 1, 3);
  assert.equal(a.seatsLeft, 4);
  assert.equal(a.parcelKgLeft, 5);
});

test('bike parcel within 500 m has no detour surcharge', () => {
  const s = DEFAULTS.routeTrips;
  const d = svc.parcelDetourCharge({ walkA: 0.4, walkB: 0.3, categorySlug: 'bike', s });
  assert.equal(d.offered, true);
  assert.equal(d.extraFare, 0);
  assert.equal(svc.quotedParcelFare(4, 2, d, s), svc.parcelFare(4, 2, s));
});

test('bike parcel farther than 500 m is offered with extra charge', () => {
  const s = DEFAULTS.routeTrips;
  const d = svc.parcelDetourCharge({ walkA: 1.2, walkB: 0.4, categorySlug: 'auto', s });
  assert.equal(d.offered, true);
  assert.ok(d.extraKm > 0);
  assert.ok(d.extraFare > 0);
  assert.equal(svc.quotedParcelFare(4, 2, d, s), svc.parcelFare(4, 2, s) + d.extraFare);
});

test('bike parcel beyond max detour is not offered', () => {
  const s = DEFAULTS.routeTrips;
  const d = svc.parcelDetourCharge({ walkA: 3.4, walkB: 0.2, categorySlug: 'bike', s });
  assert.equal(d.offered, false);
});

test('car and bus parcels stay stop-based with no detour surcharge', () => {
  const s = DEFAULTS.routeTrips;
  const car = svc.parcelDetourCharge({ walkA: 2, walkB: 1.5, categorySlug: 'car', s });
  const bus = svc.parcelDetourCharge({ walkA: 4, walkB: 3, categorySlug: 'bus', s });
  assert.equal(car.extraFare, 0);
  assert.equal(bus.extraFare, 0);
  assert.equal(car.offered, true);
  assert.equal(bus.offered, true);
});

test('fare band follows the per-km rate with a minimum fare', () => {
  const s = DEFAULTS.routeTrips;
  const b = svc.band(100, s);
  assert.equal(b.suggested, Math.round(100 * s.seatRatePerKm));
  assert.ok(b.min < b.suggested && b.max > b.suggested);
  assert.equal(svc.band(2, s).suggested, s.minSeatFare);
});

test('refunds follow the hours-before-boarding rules', () => {
  const rules = DEFAULTS.routeTrips.refundRules;
  const booking = { fare: 200, status: 'CONFIRMED', paymentStatus: 'HELD' };
  const at = (h) => new Date(Date.now() + h * 3600000);
  assert.equal(svc.refundFor(booking, at(24), rules).refund, 190);
  assert.equal(svc.refundFor(booking, at(5), rules).refund, 100);
  assert.equal(svc.refundFor(booking, at(1), rules).refund, 0);
  assert.equal(svc.refundFor({ fare: 200, status: 'WAITLIST', paymentStatus: 'HELD' }, at(0.5), rules).refund, 200);
  assert.equal(
    svc.refundFor(
      { fare: 200, amountPaid: 40, depositPct: 20, paymentStatus: 'HELD', status: 'CONFIRMED' },
      at(24),
      rules
    ).refund,
    30
  );
});

test('owners have every permission; admins only what was ticked', () => {
  const owner = { role: 'SUPER_ADMIN', admin: { permissions: [] } };
  const verifier = { role: 'ADMIN', admin: { permissions: ['kyc.view', 'kyc.review', 'bogus.perm'] } };
  assert.ok(permissions.can(owner, 'admins.manage'));
  assert.ok(permissions.can(verifier, 'kyc.review'));
  assert.ok(!permissions.can(verifier, 'payouts.approve'));
  assert.deepEqual(permissions.permissionsOf(verifier), ['kyc.view', 'kyc.review']);
  assert.ok(!permissions.can({ role: 'CUSTOMER' }, 'kyc.view'));
});

test('India day range is independent of server time zone', () => {
  const { start, end } = svc.istDayRange('2026-10-20');
  assert.equal(start.toISOString(), '2026-10-19T18:30:00.000Z');
  assert.equal(end.getTime() - start.getTime(), 86400000);
});

test('effectiveDelayMin uses overdue minutes while still SCHEDULED', () => {
  const past = new Date(Date.now() - 20 * 60000);
  assert.equal(svc.effectiveDelayMin({ status: 'RUNNING', delayMin: 5, departAt: past }), 5);
  assert.ok(svc.effectiveDelayMin({ status: 'SCHEDULED', delayMin: 0, departAt: past }) >= 19);
  assert.equal(
    svc.effectiveDelayMin({ status: 'SCHEDULED', delayMin: 40, departAt: past }),
    40
  );
  assert.ok(DEFAULTS.routeTrips.partnerStartRemindMin === 180);
  assert.ok(DEFAULTS.routeTrips.startWindowMin === 0);
  assert.ok(DEFAULTS.routeTrips.hitchRadiusKm === 1);
  assert.ok(DEFAULTS.routeTrips.lateStartNotifyMin === 15);
  assert.ok(DEFAULTS.routeTrips.softStartEnabled === true);
  assert.ok(DEFAULTS.routeTrips.softStartLeaveRadiusM === 300);
  assert.equal(svc.startWindowMin(DEFAULTS.routeTrips), 0);
  const due = new Date(Date.now() - 60000);
  const future = new Date(Date.now() + 60000);
  assert.ok(svc.canStartByDepartAt({ departAt: due }, DEFAULTS.routeTrips));
  assert.ok(!svc.canStartByDepartAt({ departAt: future }, DEFAULTS.routeTrips));
  assert.ok(svc.isBusTrip({ vehicle: { category: { slug: 'bus' } } }));
  assert.ok(svc.isBusTrip({ vehicle: { category: { name: 'City Bus' } } }));
  assert.ok(!svc.isBusTrip({ vehicle: { category: { slug: 'bike' } } }));
});
