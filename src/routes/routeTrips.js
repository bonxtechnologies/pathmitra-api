/**
 * Scheduled route trips (junction to junction).
 * Partners publish and run trips; passengers search, book a stretch, track and cancel.
 */
const express = require('express');
const routeTripService = require('../services/routeTripService');
const routePathTemplateService = require('../services/routePathTemplateService');
const rideSelfieService = require('../services/rideSelfieService');
const settingsService = require('../services/settingsService');
const { success } = require('../utils/response');
const storage = require('../services/storageService');
const prisma = require('../config/db');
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

/** Partner fleet: save route stop addresses into PickupPoint for future search */
router.post('/points/upsert', partner, wrap(async (req, res) => {
  const stops = Array.isArray(req.body?.stops) ? req.body.stops : [];
  success(res, await routeTripService.upsertPartnerPoints(req.user, stops), 'Stops saved for future search');
}));

/** Shared corridor paths (stops + road) — any partner can browse / reuse */
router.get('/path-templates', wrap(async (req, res) => {
  success(res, await routePathTemplateService.listTemplates(req.query));
}));

router.get('/path-templates/corridor', wrap(async (req, res) => {
  success(
    res,
    await routePathTemplateService.getByCorridor(req.query.from || req.query.fromCity, req.query.to || req.query.toCity)
  );
}));

router.get('/path-templates/:id', wrap(async (req, res) => {
  const row = await routePathTemplateService.getById(req.params.id);
  if (!row) {
    const err = Object.assign(new Error('Path template not found'), { status: 404 });
    throw err;
  }
  success(res, row);
}));

router.post('/path-templates', partner, wrap(async (req, res) => {
  success(res, await routePathTemplateService.upsertTemplate(req.user, req.body || {}), 'Shared path saved', 201);
}));

router.post('/path-templates/:id/use', partner, wrap(async (req, res) => {
  success(res, await routePathTemplateService.bumpUsage(req.params.id), 'Path selected');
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

/** Instant bus map: boarding points + joinable trip counts */
router.get('/live-board-summary', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.liveBoardSummary(req.user, req.query));
}));

router.get('/bookings/mine', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.myBookings(req.user));
}));

/** Parcels addressed to me as receiver (route / shared) — before /bookings/:id */
router.get('/bookings/incoming-parcels', passenger, wrap(async (req, res) => {
  const parcelTrack = require('../services/parcelTrackService');
  const activeOnly = req.query.active === '1' || req.query.active === 'true';
  success(res, await parcelTrack.listIncomingRouteParcels(req.user, { activeOnly }));
}));

/** Sender: secure track link for route / shared parcel */
router.post('/bookings/:id/track-link', passenger, wrap(async (req, res) => {
  const parcelTrackLinkService = require('../services/parcelTrackLinkService');
  success(res, await parcelTrackLinkService.createForRouteBooking(req.user, req.params.id), 'Track link ready', 201);
}));

router.delete('/bookings/:id/track-link', passenger, wrap(async (req, res) => {
  const parcelTrackLinkService = require('../services/parcelTrackLinkService');
  success(res, await parcelTrackLinkService.revokeForRouteBooking(req.user, req.params.id), 'Track link revoked');
}));

router.post('/bookings/:id/parcel-media/view', passenger, wrap(async (req, res) => {
  const parcelMedia = require('../services/parcelMediaService');
  success(res, await parcelMedia.viewRouteMedia(req.user, req.params.id, req.body?.fileUrl));
}));

router.get('/bookings/:id', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.bookingView(req.params.id, req.user));
}));

/** Passenger rates completed route / live-seat booking (same Success screen as city rides) */
router.post('/bookings/:id/rating', passenger, wrap(async (req, res) => {
  success(res, await routeTripService.rateBooking(req.user, req.params.id, req.body || {}), 'Rated', 201);
}));

/** Other-city passenger safety selfie (non-bus scheduled trips) */
router.post('/bookings/:id/selfie', passenger, wrap(async (req, res) => {
  const out = await rideSelfieService.submitRouteBookingPassenger(req.user, req.params.id, req.body || {});
  success(res, out, 'Passenger safety selfie saved');
}));

router.get('/bookings/:id/avatar/:who', requireRoles('CUSTOMER', 'DRIVER'), wrap(async (req, res) => {
  const who = String(req.params.who || '').toLowerCase();
  if (who !== 'customer' && who !== 'driver') {
    throw Object.assign(new Error('Not found'), { status: 404 });
  }
  const booking = await prisma.routeBooking.findUnique({
    where: { id: req.params.id },
    include: {
      customer: { select: { userId: true, user: { select: { avatarUrl: true } } } },
      trip: { select: { driver: { select: { userId: true, user: { select: { avatarUrl: true } } } } } },
    },
  });
  if (!booking) throw Object.assign(new Error('Booking not found'), { status: 404 });
  const customerUserId = booking.customer?.userId;
  const driverUserId = booking.trip?.driver?.userId;
  if (req.user.id !== customerUserId && req.user.id !== driverUserId) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  const ref = who === 'customer' ? booking.customer?.user?.avatarUrl : booking.trip?.driver?.user?.avatarUrl;
  if (!ref) throw Object.assign(new Error('No profile photo'), { status: 404 });
  const ok = await storage.pipeToResponse(res, ref);
  if (!ok) throw Object.assign(new Error('Profile photo missing'), { status: 404 });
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

router.post('/bookings/:id/pay-balance', passenger, idempotency(false), wrap(async (req, res) => {
  success(res, await routeTripService.payCharterBalance(req.user, req.params.id, req.body || {}), 'Remaining fare paid');
}));

router.post('/bookings/:id/cancel', passenger, wrap(async (req, res) => {
  const out = await routeTripService.cancelBooking(req.user, req.params.id, req.body || {});
  success(res, out, out.refund ? `Cancelled. ₹${out.refund} refunded to your original payment method.` : 'Cancelled');
}));

router.post('/bookings/:id/no-show/partner', passenger, wrap(async (req, res) => {
  const { lat, lng } = req.body || {};
  const out = await routeTripService.passengerReportPartnerNoShow(req.user, req.params.id, { lat, lng });
  success(res, out, 'Partner marked no-show');
}));

/** Partner cancels one passenger booking on their trip */
router.post('/bookings/:id/partner-cancel', partner, wrap(async (req, res) => {
  const out = await routeTripService.partnerCancelBooking(req.user, req.params.id, req.body || {});
  success(res, out, 'Booking cancelled');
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
  success(res, await routeTripService.partnerTrips(req.user, {
    scope: req.query.scope,
    limit: req.query.limit,
    skip: req.query.skip,
    from: req.query.from,
    to: req.query.to,
  }));
}));

/** Whole-vehicle / charter bookings for Requests list (not offer popup) */
router.get('/charters/incoming', partner, wrap(async (req, res) => {
  success(res, await routeTripService.partnerCharterInbox(req.user));
}));

router.post('/', partner, idempotency(false), wrap(async (req, res) => {
  const out = await routeTripService.publish(req.user, req.body || {});
  success(res, out, out.schedule ? `Repeating trip saved · ${out.trips.length} trip(s) published` : 'Trip published', 201);
}));

/** Edit upcoming SCHEDULED trip (stops / time / seats) — partner My trips */
router.patch('/:id', partner, wrap(async (req, res) => {
  const out = await routeTripService.updateTrip(req.user, req.params.id, req.body || {});
  success(res, out, 'Trip updated');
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
  if (booking?.needsPayment) {
    return success(res, booking, 'Complete UPI payment to confirm this booking', 201);
  }
  success(res, booking, booking.status === 'WAITLIST' ? `Added to waitlist (#${booking.waitlistPosition})` : 'Booking confirmed', 201);
}));

module.exports = router;
