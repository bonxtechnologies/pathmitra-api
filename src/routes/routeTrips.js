/**
 * Scheduled route trips (junction to junction).
 * Partners publish and run trips; passengers search, book a stretch, track and cancel.
 */
const express = require('express');
const routeTripService = require('../services/routeTripService');
const rideSelfieService = require('../services/rideSelfieService');
const settingsService = require('../services/settingsService');
const { success } = require('../utils/response');
const { authenticate, requireRoles } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');

const router = express.Router();
router.use(authenticate);

const partner = requireRoles('DRIVER');
const passenger = requireRoles('CUSTOMER');

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    next(e);
  }
};

// ---------- Shared ----------

router.get('/points', wrap(async (req, res) => {
  success(res, await routeTripService.listPoints(req.query));
}));

router.get('/settings', wrap(async (req, res) => {
  success(res, routeTripService.publicSettings(await settingsService.get('routeTrips')));
}));

// ---------- Passenger ----------

router.get('/search', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.search(req.user, req.query));
}));

/** Live / board-soon shared trips (all vehicle types) with seats left */
router.get('/near-now', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.searchNearNow(req.user, req.query));
}));

/** Instant bus map: boarding points + joinable trip counts (Option A) */
router.get('/live-board-summary', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.liveBoardSummary(req.user, req.query));
}));

router.get('/bookings/mine', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.myBookings(req.user));
}));

router.get('/bookings/:id', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.bookingView(req.params.id, req.user));
}));

/** Other-city passenger safety selfie (non-bus scheduled trips) */
router.post('/bookings/:id/selfie', passenger, wrap(async (req, res) => {
  const out = await rideSelfieService.submitRouteBookingPassenger(req.user, req.params.id, req.body || {});
  success(res, out, 'Passenger safety selfie saved');
}));

router.get('/bookings/:id/selfie/:side', requireRoles('CUSTOMER', 'DRIVER'), wrap(async (req, res) => {
  const row = await require('../config/db').routeBooking.findUnique({
    where: { id: req.params.id },
    select: { tripId: true },
  });
  if (!row) throw Object.assign(new Error('Booking not found'), { status: 404 });
  await rideSelfieService.streamRouteTripSelfie(res, row.tripId, req.params.side, {
    user: req.user,
    bookingId: req.params.id,
  });
}));

router.get('/bookings/:id/cancel-preview', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.cancelPreview(req.user, req.params.id));
}));

router.post('/bookings/:id/cancel', passenger, wrap(async (req, res) => {
  const out = await routeTripService.cancelBooking(req.user, req.params.id, req.body || {});
  success(res, out, out.refund ? `Cancelled. ₹${out.refund} refunded to your wallet.` : 'Cancelled');
}));

/** Partner collects cash / UPI after drop (same idea as city rides) */
router.get('/bookings/:id/payment', partner, wrap(async (req, res) => {
  success(res, await routeTripService.getBookingPayment(req.user, req.params.id));
}));

router.post('/bookings/:id/collect/cash', partner, wrap(async (req, res) => {
  success(res, await routeTripService.confirmBookingCash(req.user, req.params.id), 'Cash recorded');
}));

router.post('/bookings/:id/collect/qr', partner, wrap(async (req, res) => {
  success(res, await routeTripService.createBookingCollectQr(req.user, req.params.id));
}));

router.post('/bookings/:id/collect/simulate', partner, wrap(async (req, res) => {
  success(res, await routeTripService.simulateBookingPaid(req.user, req.params.id), 'Payment simulated');
}));

// ---------- Partner ----------

router.post('/quote', partner, wrap(async (req, res) => {
  success(res, await routeTripService.quote(req.body || {}));
}));

router.get('/mine', partner, wrap(async (req, res) => {
  success(res, await routeTripService.partnerTrips(req.user, { scope: req.query.scope }));
}));

router.post('/', partner, idempotency(false), wrap(async (req, res) => {
  const out = await routeTripService.publish(req.user, req.body || {});
  success(res, out, out.schedule ? `Repeating trip saved · ${out.trips.length} trip(s) published` : 'Trip published', 201);
}));

router.post('/schedules/:id/stop', partner, wrap(async (req, res) => {
  success(res, await routeTripService.stopSchedule(req.user, req.params.id), 'Repeating trip stopped');
}));

router.get('/:id/manifest', partner, wrap(async (req, res) => {
  success(res, await routeTripService.manifest(req.user, req.params.id));
}));

router.post('/:id/start', partner, wrap(async (req, res) => {
  success(res, await routeTripService.start(req.user, req.params.id), 'Trip started');
}));

/** Other-city partner safety selfie (non-bus scheduled trips) */
router.post('/:id/selfie', partner, wrap(async (req, res) => {
  const out = await rideSelfieService.submitRouteTripPartner(req.user, req.params.id, req.body || {});
  success(res, out, 'Partner safety selfie saved');
}));

router.get('/:id/selfie/:side', requireRoles('CUSTOMER', 'DRIVER'), wrap(async (req, res) => {
  await rideSelfieService.streamRouteTripSelfie(res, req.params.id, req.params.side, {
    user: req.user,
    bookingId: req.query.bookingId,
  });
}));

router.post('/:id/stops/:seq/arrive', partner, wrap(async (req, res) => {
  success(res, await routeTripService.arrive(req.user, req.params.id, req.params.seq), 'Arrived');
}));

router.post('/:id/stops/:seq/depart', partner, wrap(async (req, res) => {
  success(res, await routeTripService.depart(req.user, req.params.id, req.params.seq), 'Departed');
}));

router.post('/:id/board', partner, wrap(async (req, res) => {
  success(res, await routeTripService.board(req.user, req.params.id, req.body || {}), 'Boarded');
}));

router.post('/:id/parcels/:bookingId/deliver', partner, wrap(async (req, res) => {
  success(res, await routeTripService.deliverParcel(req.user, req.params.id, req.params.bookingId, req.body || {}), 'Parcel delivered');
}));

router.post('/:id/offline', partner, wrap(async (req, res) => {
  const out = await routeTripService.addOffline(req.user, req.params.id, req.body || {});
  const standing = String(req.body?.accommodation || '').toUpperCase() === 'STANDING' || req.body?.withoutSeat;
  success(res, out, standing ? 'Offline standing spots added' : 'Offline seats added');
}));

router.delete('/:id/offline/:bookingId', partner, wrap(async (req, res) => {
  success(res, await routeTripService.removeOffline(req.user, req.params.id, req.params.bookingId), 'Offline seats removed');
}));

router.post('/:id/complete', partner, wrap(async (req, res) => {
  success(res, await routeTripService.complete(req.user, req.params.id), 'Trip completed');
}));

router.post('/:id/cancel', partner, wrap(async (req, res) => {
  const out = await routeTripService.partnerCancel(req.user, req.params.id, req.body || {});
  success(res, out, out.penalty ? `Trip cancelled. ₹${out.penalty} late-cancellation penalty applied.` : 'Trip cancelled');
}));

router.post('/:id/location', partner, wrap(async (req, res) => {
  success(res, await routeTripService.updateLocation(req.user, req.params.id, req.body || {}, req.app.get('io')));
}));

// ---------- Passenger (trip detail + booking) ----------

router.get('/:id', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.tripForPassenger(req.user, req.params.id, req.query));
}));

router.post('/:id/book', passenger, idempotency(false), wrap(async (req, res) => {
  const booking = await routeTripService.book(req.user, req.params.id, req.body || {});
  success(res, booking, booking.status === 'WAITLIST' ? `Added to waitlist (#${booking.waitlistPosition})` : 'Booking confirmed', 201);
}));

module.exports = router;
