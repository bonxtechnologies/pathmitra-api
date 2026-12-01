const express = require('express');
const prisma = require('../config/db');
const rideService = require('../services/rideService');
const locationStore = require('../services/locationStore');
const locationService = require('../services/locationService');
const { success, fail } = require('../utils/response');
const { authenticate, requireRoles } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');
const notificationService = require('../services/notificationService');
const ridePaymentService = require('../services/ridePaymentService');
const duesService = require('../services/duesService');
const rideSelfieService = require('../services/rideSelfieService');
const rideVoiceService = require('../services/rideVoiceService');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const availablePartnersService = require('../services/availablePartnersService');

const router = express.Router();

async function presentRide(ride) {
  if (!ride) return ride;
  const safety = await rideSelfieService.safetyCfg();
  return rideSelfieService.withGate(ride, safety);
}

const CANCELLABLE = ['REQUESTED', 'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'];
const TRANSITIONS = {
  DRIVER_ARRIVING: ['ASSIGNED'],
  ARRIVED: ['ASSIGNED', 'DRIVER_ARRIVING'],
  IN_PROGRESS: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'],
};
/** Only the two parties move a ride along. Admins can watch rides but never change them. */
const ALLOWED_BY_ROLE = {
  customer: ['CANCELLED'],
  driver: ['DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
  admin: [],
};
/** "Arrived" must be tapped at the pickup — waiting charges start from it */
const ARRIVE_RADIUS_KM = Number(process.env.ARRIVE_RADIUS_KM) || 0.3;

/** customer | driver | admin | null — the party roles win; admin = admin panel session with rides.view (read-only) */
function rideRole(ride, user, req) {
  if (user.customer && ride.customerId === user.customer.id) return 'customer';
  if (user.driver && ride.driverId === user.driver.id) return 'driver';
  if (req?.can?.('rides.view')) return 'admin';
  return null;
}

/** Latest partner position for this ride (live store first, then the last saved presence) */
async function partnerPosition(ride) {
  const live = await locationStore.getRideLocation(ride.id);
  if (live?.lat != null && Date.now() - Number(live.at || 0) < 2 * 60 * 1000) return live;
  const d = ride.driverId
    ? await prisma.driver.findUnique({ where: { id: ride.driverId }, select: { currentLat: true, currentLng: true, lastLocationAt: true } })
    : null;
  if (d?.currentLat != null && d.lastLocationAt && Date.now() - d.lastLocationAt.getTime() < 2 * 60 * 1000) {
    return { lat: d.currentLat, lng: d.currentLng };
  }
  return null;
}

router.post('/estimate', authenticate, async (req, res, next) => {
  try {
    // Fare + road ETA/distance come from estimateFare (Routes API when key set, else road-factor)
    const data = await rideService.estimateFare(req.body);
    data.payable = data.estimatedFare;
    if (req.body.couponCode) {
      try {
        const { discountAmt, coupon } = await rideService.resolveCoupon(req.body.couponCode, data.estimatedFare, req.user.customer?.id);
        data.couponCode = coupon.code;
        data.discountAmt = discountAmt;
        data.payable = Number((data.estimatedFare - discountAmt).toFixed(2));
      } catch (e) {
        if (!e.status) throw e;
        data.couponError = e.message;
      }
    }
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

/**
 * Online + KYC-approved partners available in the passenger's city
 * (city resolved from nearest PickupPoint to lat/lng).
 */
router.get('/available-count', authenticate, async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const out = await availablePartnersService.getAvailablePartnerCount({ lat, lng });
    return success(res, out);
  } catch (e) {
    if (e.status === 400) return fail(res, e.message, 400);
    next(e);
  }
});

/**
 * Pre-book nearby partners — anonymized H3 neighborhood pins (no PII).
 */
router.get('/nearby', authenticate, async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const categoryId = req.query.categoryId || null;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return fail(res, 'lat and lng required', 400);
    }
    const pins = await locationStore.findNearbyPartners({
      lat,
      lng,
      categoryId,
      rideType: req.query.type || 'CITY_RIDE',
      anonymize: true,
      maxResults: Number(req.query.limit) || 15,
    });
    return success(res, {
      pins,
      policy: 'H3 ring search · anonymized · no Google per ping',
      store: locationStore.stats(),
    });
  } catch (e) {
    next(e);
  }
});

router.post('/', authenticate, requireRoles('CUSTOMER'), idempotency(true), async (req, res, next) => {
  try {
    if (!req.user.customer) return fail(res, 'Customer profile required', 400);
    const ride = await rideService.createRide(req.user.customer.id, req.body);

    // Stay SEARCHING — batch dispatch worker assigns for global min ETA
    // (avoids greedy "first passenger steals nearest partner")
    const io = req.app.get('io');
    if (io) {
      io.to('drivers:online').emit('ride:available', {
        id: ride.id,
        rideNumber: ride.rideNumber,
        type: ride.type,
        status: ride.status,
        categoryId: ride.categoryId,
        category: ride.category,
        pickupAddress: ride.pickupAddress,
        dropAddress: ride.dropAddress,
        pickupLat: ride.pickupLat,
        pickupLng: ride.pickupLng,
        dropLat: ride.dropLat,
        dropLng: ride.dropLng,
        estimatedFare: ride.estimatedFare,
        distanceKm: ride.distanceKm,
        durationMin: ride.durationMin,
        routePolyline: ride.routePolyline || null,
        paymentMethod: ride.paymentMethod,
        parcelDesc: ride.parcelDesc,
        fromCity: ride.fromCity,
        toCity: ride.toCity,
        customer: { user: { name: ride.customer?.user?.name || null } },
        etaMin: ride.durationMin || 8,
      });
    }
    return success(
      res,
      {
        ...ride,
        dispatch: 'queued',
        hint: 'Batch matcher runs every ~2.5s to minimise total pickup time',
      },
      'Ride requested — searching partners',
      201
    );
  } catch (e) {
    next(e);
  }
});

router.get('/mine', authenticate, async (req, res, next) => {
  try {
    const where = {};
    if (req.user.role === 'CUSTOMER' && req.user.customer) where.customerId = req.user.customer.id;
    else if (req.user.role === 'DRIVER' && req.user.driver) where.driverId = req.user.driver.id;
    else return success(res, []);

    const createdAt = {};
    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    if (from && !Number.isNaN(from.getTime())) createdAt.gte = from;
    if (to && !Number.isNaN(to.getTime())) createdAt.lte = to;
    // Next page: ?before=<createdAt of the last ride shown> (index walk, no OFFSET scan)
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) createdAt.lt = before;
    if (createdAt.gte || createdAt.lte || createdAt.lt) where.createdAt = createdAt;

    const publicUser = { select: { name: true, phone: true } };
    const rides = await prisma.ride.findMany({
      where,
      include: {
        category: true,
        driver: { select: { id: true, user: publicUser } },
        vehicle: true,
        customer: { select: { id: true, user: publicUser } },
        rating: true,
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Number(req.query.limit) || 50, 200),
    });
    const safety = await rideSelfieService.safetyCfg();
    return success(res, rides.map((r) => rideSelfieService.withGate(r, safety)));
  } catch (e) {
    next(e);
  }
});

router.get('/:id/live', authenticate, async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: { customer: true, driver: true },
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    const allowed =
      (ride.customer && ride.customer.userId === req.user.id) ||
      (ride.driver && ride.driver.userId === req.user.id) ||
      req.can('rides.view', 'safety.view');
    if (!allowed) return fail(res, 'Forbidden', 403);
    const loc = await locationStore.getRideLocation(ride.id);
    return success(res, { rideId: ride.id, status: ride.status, location: loc });
  } catch (e) {
    next(e);
  }
});

router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: {
        ...RIDE_PUBLIC_INCLUDE,
        rating: true,
        locations: { orderBy: { recordedAt: 'desc' }, take: 1 },
      },
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    const role = rideRole(ride, req.user, req);
    // Approved partners who are online may preview SEARCHING offers for their vehicle type; everything else is party-only
    const d = req.user.driver;
    const canPreview = req.user.role === 'DRIVER' && ride.status === 'SEARCHING' && d?.kycStatus === 'APPROVED' && d?.isOnline;
    if (!role && !canPreview) return fail(res, 'Forbidden', 403);
    if (!role) {
      // Offer preview: partners see the passenger's name only until they accept
      return success(res, { ...ride, customer: { user: { name: ride.customer?.user?.name || null } } });
    }
    // Selfie images are never returned — only gate flags (no download / view URLs)
    return success(res, await presentRide(ride));
  } catch (e) {
    next(e);
  }
});

router.post('/:id/accept', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const dues = await duesService.forUser(req.user.id);
    if (dues.blocked) {
      return fail(res, `Clear your dues of ₹${dues.dues} to accept rides`, 402, { code: 'DUES_LIMIT', ...dues });
    }
    // Atomic CAS inside assignDriver — concurrent accepts / dispatch share one winner
    const assigned = await rideService.assignDriver(req.params.id, req.user.driver.id);
    const presented = await presentRide(assigned);
    const io = req.app.get('io');
    if (io) {
      io.to(`ride:${assigned.id}`).emit('ride:updated', presented);
      if (assigned.customer?.userId) {
        io.to(`user:${assigned.customer.userId}`).emit('ride:updated', presented);
      }
    }
    notificationService.notifyRideStatus(assigned, req.user.id);
    return success(res, presented, 'Ride accepted');
  } catch (e) {
    next(e);
  }
});

/** Car/auto in-trip voice clip gate */
router.get('/:id/voice', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const data = await rideVoiceService.getGate(req.user, req.params.id);
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

router.get('/:id/voice/clips', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const clips = await rideVoiceService.listMine(req.user, req.params.id);
    return success(res, clips);
  } catch (e) {
    next(e);
  }
});

router.post('/:id/voice', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const clip = await rideVoiceService.addClip(req.user, req.params.id, req.body || {});
    return success(res, clip, 'Voice clip saved');
  } catch (e) {
    next(e);
  }
});

/** Other-city (MULTI_CITY) safety selfie — car/auto only */
router.post('/:id/selfie', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const updated = await rideSelfieService.submit(req.user, req.params.id, req.body || {});
    const io = req.app.get('io');
    if (io) {
      io.to(`ride:${updated.id}`).emit('ride:updated', updated);
      if (updated.customer?.userId) io.to(`user:${updated.customer.userId}`).emit('ride:updated', updated);
      if (updated.driver?.userId) io.to(`user:${updated.driver.userId}`).emit('ride:updated', updated);
    }
    const who = req.user.role === 'DRIVER' ? 'Partner' : 'Passenger';
    return success(res, updated, `${who} safety selfie saved`);
  } catch (e) {
    next(e);
  }
});

/**
 * View-only selfie stream (inline, no-store). Not a download URL — use ProtectedSelfieViewer.
 * side = passenger | partner
 */
router.get('/:id/selfie/:side', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    await rideSelfieService.streamToResponse(res, req.params.id, req.params.side, { user: req.user, admin: false });
  } catch (e) {
    next(e);
  }
});

router.post('/:id/status', authenticate, async (req, res, next) => {
  try {
    const { status, cancelReason } = req.body;
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: RIDE_PUBLIC_INCLUDE,
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    const role = rideRole(ride, req.user, req);
    if (!role) return fail(res, 'Forbidden', 403);
    if (role === 'admin') return fail(res, 'Rides are run by the passenger and partner. Admins can view them only.', 403);
    const allowed = ALLOWED_BY_ROLE[role];
    if (!allowed.includes(status)) return fail(res, `You cannot set status ${status}`, 403);

    let arrivedExtra = {};
    if (status === 'ARRIVED') {
      const at = await partnerPosition(ride);
      if (at) {
        const km = rideService.haversineKm(at.lat, at.lng, ride.pickupLat, ride.pickupLng);
        if (km > ARRIVE_RADIUS_KM) {
          return fail(res, `You are ${Math.round(km * 1000)} m from the pickup. Tap Arrived when you reach it.`, 409);
        }
      } else {
        // No fresh GPS: mark arrived but do not start the waiting clock
        arrivedExtra = { arrivedAt: null };
      }
    }

    if (status === 'IN_PROGRESS') {
      await rideSelfieService.assertCanStart(ride);
    }

    let updated;
    if (status === 'COMPLETED') {
      updated = await rideService.completeRide(req.params.id);
      await locationStore.clearRideLocation(req.params.id);
      // Trip-scoped only — delete selfie / voice files as soon as the ride ends
      await rideSelfieService.purgeForRide(req.params.id).catch((e) => console.warn('[selfie] purge', e.message));
      await rideVoiceService.purgeForRide(req.params.id).catch((e) => console.warn('[voice] purge', e.message));
      updated = await prisma.ride.findUnique({ where: { id: req.params.id }, include: { ...RIDE_PUBLIC_INCLUDE, rating: true } }) || updated;
    } else if (status === 'CANCELLED') {
      updated = await rideService.updateRideStatus(req.params.id, 'CANCELLED', {
        cancelledBy: req.user.role,
        cancelReason: cancelReason ? String(cancelReason).slice(0, 300) : null,
      }, { fromStatuses: CANCELLABLE });
      await locationStore.clearRideLocation(req.params.id);
      await rideSelfieService.purgeForRide(req.params.id).catch((e) => console.warn('[selfie] purge', e.message));
      await rideVoiceService.purgeForRide(req.params.id).catch((e) => console.warn('[voice] purge', e.message));
      updated = await prisma.ride.findUnique({ where: { id: req.params.id }, include: { ...RIDE_PUBLIC_INCLUDE, rating: true } }) || updated;
    } else {
      updated = await rideService.updateRideStatus(req.params.id, status, arrivedExtra, { fromStatuses: TRANSITIONS[status] });
    }
    const presented = await presentRide(updated);
    const io = req.app.get('io');
    if (io) {
      io.to(`ride:${updated.id}`).emit('ride:updated', presented);
      if (updated.customer?.userId) io.to(`user:${updated.customer.userId}`).emit('ride:updated', presented);
      if (updated.driver?.userId) io.to(`user:${updated.driver.userId}`).emit('ride:updated', presented);
    }
    notificationService.notifyRideStatus(updated, req.user.id);
    return success(res, presented, 'Status updated');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/location', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { lat, lng, heading, speed } = req.body;
    const result = await locationService.ingestPartnerLocation(
      req.user.driver,
      { lat, lng, heading, speed, rideId: req.params.id },
      req.app.get('io')
    );
    return success(res, result);
  } catch (e) {
    next(e);
  }
});

/** Postpaid (cash/UPI) collection at drop */
router.get('/:id/payment', authenticate, async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
    if (!ride || !rideRole(ride, req.user, req)) return fail(res, 'Ride not found', 404);
    return success(res, await ridePaymentService.getStatus(ride.id));
  } catch (e) {
    next(e);
  }
});

router.post('/:id/collect/qr', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.createCollectQr(req.params.id, req.user.driver.id), 'Show this QR to the passenger');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/collect/cash', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.confirmCash(req.params.id, req.user.driver.id), 'Cash payment recorded');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/collect/simulate', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.simulatePaid(req.params.id, req.user.driver.id), 'Payment simulated');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/rating', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    const score = Math.round(Number(req.body.score));
    if (!(score >= 1 && score <= 5)) return fail(res, 'Score must be 1 to 5');
    const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
    if (!ride || ride.customerId !== req.user.customer?.id) return fail(res, 'Ride not found', 404);
    if (ride.status !== 'COMPLETED') return fail(res, 'You can rate after the trip is completed');
    const review = req.body.review ? String(req.body.review).slice(0, 500) : null;
    const rating = await prisma.rating.upsert({
      where: { rideId: ride.id },
      create: { rideId: ride.id, customerId: ride.customerId, score, review },
      update: { score, review },
    });
    return success(res, rating, 'Rated', 201);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
