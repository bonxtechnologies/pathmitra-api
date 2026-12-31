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
const rideChatService = require('../services/rideChatService');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const { presentRide, presentOffer, stripSecrets } = require('../lib/ridePresent');
const availablePartnersService = require('../services/availablePartnersService');
const rideReliabilityService = require('../services/rideReliabilityService');
const settingsService = require('../services/settingsService');
const parcelTrackService = require('../services/parcelTrackService');
const parcelTrackLinkService = require('../services/parcelTrackLinkService');
const storage = require('../services/storageService');

const router = express.Router();

/** Passenger/partner may cancel until the trip is completed (fee rules apply after assign). */
const CANCELLABLE = ['REQUESTED', 'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
const TRANSITIONS = {
  DRIVER_ARRIVING: ['ASSIGNED'],
  ARRIVED: ['ASSIGNED', 'DRIVER_ARRIVING'],
  IN_PROGRESS: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'],
};
/** Only the two parties move a ride along. Admins can watch rides but never change them. */
const ALLOWED_BY_ROLE = {
  customer: ['CANCELLED'],
  driver: ['DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
  /** Parcel receiver (app) — live map only, no status writes */
  receiver: [],
  admin: [],
};
/** "Arrived" must be tapped at the agreed stop — waiting charges start from it */
async function arriveRadiusKm() {
  const cfg = await settingsService.get('rides');
  return Number(cfg.arriveRadiusKm) || Number(process.env.ARRIVE_RADIUS_KM) || 0.3;
}

/** customer | driver | receiver | admin | null — the party roles win; admin = admin panel session with rides.view (read-only) */
function rideRole(ride, user, req) {
  if (user.customer && ride.customerId === user.customer.id) return 'customer';
  if (user.driver && ride.driverId === user.driver.id) return 'driver';
  if (parcelTrackService.isCityParcelReceiver(ride, user)) {
    const s = String(ride.status || '').toUpperCase();
    if (s === 'IN_PROGRESS' || s === 'COMPLETED' || (s === 'CANCELLED' && ride.startedAt)) return 'receiver';
    return null;
  }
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
    const presentedCreated = await presentRide(ride, { hideStartPin: false });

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
        tipAmt: ride.tipAmt || 0,
        distanceKm: ride.distanceKm,
        durationMin: ride.durationMin,
        routePolyline: ride.routePolyline || null,
        paymentMethod: ride.paymentMethod,
        parcelWeightKg: ride.parcelWeightKg,
        fromCity: ride.fromCity,
        toCity: ride.toCity,
        customer: { user: { name: ride.riderName || ride.customer?.user?.name || null } },
        riderName: ride.riderName || null,
      });
    }
    return success(
      res,
      {
        ...presentedCreated,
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

/** Parcels addressed to me as receiver (live map + history) — must be before /:id */
router.get('/incoming-parcels', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    const activeOnly = req.query.active === '1' || req.query.active === 'true';
    const [city, route] = await Promise.all([
      parcelTrackService.listIncomingCityParcels(req.user, { activeOnly }),
      parcelTrackService.listIncomingRouteParcels(req.user, { activeOnly }),
    ]);
    return success(res, { city, route });
  } catch (e) {
    next(e);
  }
});

/** Sender: create / rotate secure HTTPS track link for a city parcel */
router.post('/:id/track-link', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    const out = await parcelTrackLinkService.createForCityRide(req.user, req.params.id);
    return success(res, out, 'Track link ready', 201);
  } catch (e) {
    next(e);
  }
});

router.delete('/:id/track-link', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    return success(res, await parcelTrackLinkService.revokeForCityRide(req.user, req.params.id), 'Track link revoked');
  } catch (e) {
    next(e);
  }
});

/** Sender / receiver: signed view URL for a parcel photo or video on this ride */
router.post('/:id/parcel-media/view', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    const parcelMedia = require('../services/parcelMediaService');
    const out = await parcelMedia.viewCityMedia(req.user, req.params.id, req.body?.fileUrl);
    return success(res, out);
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

    // Optional status filter — history tabs (COMPLETED / CANCELLED / active)
    const statusRaw = String(req.query.status || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (statusRaw.length === 1) where.status = statusRaw[0];
    else if (statusRaw.length > 1) where.status = { in: statusRaw };

    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const range = {};
    if (from && !Number.isNaN(from.getTime())) range.gte = from;
    if (to && !Number.isNaN(to.getTime())) range.lte = to;
    // Next page: ?before=<createdAt of the last ride shown> (index walk, no OFFSET scan)
    if (before && !Number.isNaN(before.getTime())) range.lt = before;

    const hasEventRange = Boolean(range.gte || range.lte);
    const partnerHistory =
      req.user.role === 'DRIVER' &&
      hasEventRange &&
      // Align with earnings summary (completedAt) / cancel time — not booking createdAt
      (!statusRaw.length ||
        statusRaw.every((s) => s === 'COMPLETED' || s === 'CANCELLED'));

    if (partnerHistory) {
      const at = {};
      if (range.gte) at.gte = range.gte;
      if (range.lte) at.lte = range.lte;
      const eventOr = [];
      if (!statusRaw.length || statusRaw.includes('COMPLETED')) {
        eventOr.push({ status: 'COMPLETED', completedAt: at });
      }
      if (!statusRaw.length || statusRaw.includes('CANCELLED')) {
        eventOr.push({ status: 'CANCELLED', cancelledAt: at });
      }
      if (eventOr.length) {
        where.AND = [...(where.AND || []), { OR: eventOr }];
        // status already constrained via OR branches — drop flat status to avoid AND conflict
        delete where.status;
      }
      if (range.lt) where.createdAt = { ...(where.createdAt || {}), lt: range.lt };
    } else if (range.gte || range.lte || range.lt) {
      where.createdAt = range;
    }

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
      // updatedAt first so freshly cancelled rides surface in history immediately
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      take: Math.min(Number(req.query.limit) || 50, 200),
    });
    const hideStartPin = req.user.role !== 'CUSTOMER';
    const presented = await Promise.all(
      rides.map((r) =>
        presentRide(r, { hideStartPin, asReceiver: false, asPartner: hideStartPin })
      )
    );
    return success(res, presented);
  } catch (e) {
    next(e);
  }
});

router.get('/:id/cancel-preview', authenticate, async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      select: { id: true, customerId: true, driverId: true, status: true },
    });
    if (!ride) return fail(res, 'Ride not found', 404, null, 'NOT_FOUND');
    const role = rideRole(ride, req.user, req);
    if (!role || role === 'admin') return fail(res, 'Forbidden', 403, null, 'FORBIDDEN');
    return success(res, await rideService.cancelPreview(req.params.id, { role }));
  } catch (e) {
    next(e);
  }
});

/** Partner: passenger did not come to the agreed stop after wait. */
router.post('/:id/no-show/passenger', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    if (!req.user.driver?.id) return fail(res, 'Forbidden', 403);
    const updated = await rideReliabilityService.partnerReportPassengerNoShow(
      req.params.id,
      req.user.driver.id,
      { io: req.app.get('io') }
    );
    const presented = await presentRide(updated, { hideStartPin: true, asPartner: true });
    return success(res, presented, 'Passenger marked no-show');
  } catch (e) {
    next(e);
  }
});

/** Passenger: at agreed stop, partner never arrived. */
router.post('/:id/no-show/partner', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    if (!req.user.customer?.id) return fail(res, 'Forbidden', 403, null, 'FORBIDDEN');
    const { lat, lng } = req.body || {};
    const updated = await rideReliabilityService.passengerReportPartnerNoShow(
      req.params.id,
      req.user.customer.id,
      { lat, lng, io: req.app.get('io') }
    );
    const presented = updated?.rideNumber
      ? await presentRide(updated, { hideStartPin: false })
      : updated;
    return success(res, presented, 'Partner marked no-show');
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
    const role = rideRole(ride, req.user, req);
    const allowed =
      Boolean(role) ||
      req.can('rides.view', 'safety.view');
    if (!allowed) return fail(res, 'Forbidden', 403);
    const loc = await locationStore.getRideLocation(ride.id);
    return success(res, { rideId: ride.id, status: ride.status, location: loc, parcelRole: role === 'receiver' ? 'receiver' : undefined });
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
    // Only the partner holding the exclusive soft-offer may preview a SEARCHING ride
    const d = req.user.driver;
    let canPreview = false;
    if (req.user.role === 'DRIVER' && ride.status === 'SEARCHING' && d?.kycStatus === 'APPROVED' && d?.isOnline) {
      canPreview = await require('../services/dispatchService').hasExclusiveOffer(ride.id, d.id);
    }
    if (!role && !canPreview) return fail(res, 'Forbidden', 403);
    if (!role) {
      // Offer preview: partners see the passenger's name only until they accept
      return success(res, presentOffer(ride));
    }
    // Selfie images are never returned — only gate flags (no download / view URLs)
    return success(
      res,
      await presentRide(ride, {
        hideStartPin: role === 'driver' || role === 'receiver' || role === 'admin',
        asReceiver: role === 'receiver',
        asPartner: role === 'driver',
      })
    );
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
    const dispatchService = require('../services/dispatchService');
    const existing = await prisma.ride.findUnique({
      where: { id: req.params.id },
      select: { driverId: true, status: true },
    });
    const alreadyMine =
      existing?.driverId === req.user.driver.id &&
      ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'].includes(existing.status);
    // Uber-style: only the partner who holds the exclusive soft-offer may accept
    // (skip when Accept is retried after a successful assign)
    if (!alreadyMine) {
      await dispatchService.assertExclusiveOffer(req.params.id, req.user.driver.id);
    }
    // Atomic CAS inside assignDriver — concurrent accepts share one winner
    const assigned = await rideService.assignDriver(req.params.id, req.user.driver.id);
    await dispatchService.clearOfferLock(req.params.id, req.user.driver.id);
    const forPartner = await presentRide(assigned, { hideStartPin: true, asPartner: true });
    const forPassenger = await presentRide(assigned, { hideStartPin: false });
    const io = req.app.get('io');
    if (io) {
      io.to(`ride:${assigned.id}`).emit('ride:updated', forPartner);
      if (assigned.customer?.userId) {
        io.to(`user:${assigned.customer.userId}`).emit('ride:updated', forPassenger);
      }
      if (assigned.driver?.userId) {
        io.to(`user:${assigned.driver.userId}`).emit('ride:updated', forPartner);
      }
      // Other partners may still be showing the open ride:available card
      io.to('drivers:online').emit('ride:updated', {
        id: assigned.id,
        status: 'ASSIGNED',
        rideNumber: assigned.rideNumber,
      });
    }
    notificationService.notifyRideStatus(assigned, req.user.id);
    return success(res, forPartner, 'Ride accepted');
  } catch (e) {
    next(e);
  }
});

/** Soft decline of an exclusive dispatch offer — frees the ride for rematch. Does not cancel. */
router.post('/:id/decline-offer', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const ok = await require('../services/dispatchService').releaseOffer(
      req.params.id,
      req.user.driver.id
    );
    return success(res, { released: ok }, ok ? 'Offer declined' : 'No exclusive offer to decline');
  } catch (e) {
    next(e);
  }
});

/** Passenger Try again after no accept — clear declines so all partners (incl. rejectors) can be offered. */
router.post('/:id/retry-search', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      select: { id: true, status: true, customerId: true },
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    if (ride.customerId !== req.user.customer?.id) return fail(res, 'Forbidden', 403);
    if (ride.status !== 'SEARCHING') return fail(res, 'Ride is not searching', 409);
    const dispatchService = require('../services/dispatchService');
    const result = await dispatchService.resetSearchOffers(ride.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('ride:search', { rideId: ride.id, state: 'offered' });
    }
    return success(res, result, 'Search restarted');
  } catch (e) {
    next(e);
  }
});

/** Passenger add more for higher acceptance — bump tip into estimatedFare while SEARCHING. */
router.post('/:id/boost', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    if (!req.user.customer) return fail(res, 'Customer profile required', 400);
    const tipAmt = req.body?.tipAmt ?? req.body?.amount ?? 0;
    const ride = await rideService.applySearchBoost(req.user.customer.id, req.params.id, tipAmt);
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
        tipAmt: ride.tipAmt,
        distanceKm: ride.distanceKm,
        durationMin: ride.durationMin,
        routePolyline: ride.routePolyline || null,
        paymentMethod: ride.paymentMethod,
        parcelWeightKg: ride.parcelWeightKg,
        fromCity: ride.fromCity,
        toCity: ride.toCity,
        customer: { user: { name: ride.riderName || ride.customer?.user?.name || null } },
        riderName: ride.riderName || null,
      });
      io.to(`user:${req.user.id}`).emit('ride:search', {
        rideId: ride.id,
        state: 'offered',
        tipAmt: ride.tipAmt,
        estimatedFare: ride.estimatedFare,
      });
    }
    const applied = Math.max(0, Math.round(Number(tipAmt) || 0));
    const presented = await presentRide(ride, {
      hideStartPin: req.user.role !== 'CUSTOMER',
      asPartner: req.user.role !== 'CUSTOMER',
    });
    return success(res, presented, applied > 0 ? 'Boost applied' : 'Boost cleared');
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

/** Car safety selfie — city and other-city rides */
router.post('/:id/selfie', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const updated = await rideSelfieService.submit(req.user, req.params.id, req.body || {});
    const io = req.app.get('io');
    if (io) {
      const forPassenger = await presentRide(updated, { hideStartPin: false });
      const forPartner = await presentRide(updated, { hideStartPin: true, asPartner: true });
      io.to(`ride:${updated.id}`).emit('ride:updated', forPartner);
      if (updated.customer?.userId) io.to(`user:${updated.customer.userId}`).emit('ride:updated', forPassenger);
      if (updated.driver?.userId) io.to(`user:${updated.driver.userId}`).emit('ride:updated', forPartner);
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

/**
 * Ride-party profile photo. DB stores opaque local:// / s3:// refs that Image cannot load.
 * who = customer | driver. Only the two ride parties may view.
 */
router.get('/:id/avatar/:who', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const who = String(req.params.who || '').toLowerCase();
    if (who !== 'customer' && who !== 'driver') return fail(res, 'Not found', 404);
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: RIDE_PUBLIC_INCLUDE,
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    const role = rideRole(ride, req.user, req);
    if (role !== 'customer' && role !== 'driver') return fail(res, 'Forbidden', 403);
    const ref = who === 'customer' ? ride.customer?.user?.avatarUrl : ride.driver?.user?.avatarUrl;
    if (!ref) return fail(res, 'No profile photo', 404);
    const ok = await storage.pipeToResponse(res, ref);
    if (!ok) return fail(res, 'Profile photo missing', 404);
    return undefined;
  } catch (e) {
    next(e);
  }
});

router.post('/:id/status', authenticate, async (req, res, next) => {
  try {
    const { status, cancelReason } = req.body;
    let ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: RIDE_PUBLIC_INCLUDE,
    });
    if (!ride) return fail(res, 'Ride not found', 404, null, 'NOT_FOUND');
    const role = rideRole(ride, req.user, req);
    if (!role) return fail(res, 'Forbidden', 403, null, 'FORBIDDEN');
    if (role === 'admin') return fail(res, 'Rides are run by the passenger and partner. Admins can view them only.', 403, null, 'FORBIDDEN');
    const allowed = ALLOWED_BY_ROLE[role];
    if (!allowed.includes(status)) return fail(res, `You cannot set status ${status}`, 403);

    let arrivedExtra = {};
    if (status === 'ARRIVED') {
      const radius = await arriveRadiusKm();
      const at = await partnerPosition(ride);
      if (at) {
        const km = rideService.haversineKm(at.lat, at.lng, ride.pickupLat, ride.pickupLng);
        if (km > radius) {
          return fail(
            res,
            `You are ${Math.round(km * 1000)} m from the agreed stop. Tap Arrived when you reach it.`,
            409
          );
        }
      } else {
        // No fresh GPS: mark arrived but do not start the waiting clock
        arrivedExtra = { arrivedAt: null };
      }
    }

    if (status === 'IN_PROGRESS') {
      const isParcel = String(ride.type || '').toUpperCase() === 'PARCEL';
      if (isParcel) {
        // Parcel order: OTP verify → collect pay → start (OTP already verified; no re-entry)
        await rideService.assertPickupVerified(ride.id);
        ride = (await rideService.assertParcelPaidToStart(ride)) || ride;
      } else {
        const safety = await rideSelfieService.safetyCfg();
        const selfieRequired = rideSelfieService.isRequired(ride, safety);
        const alreadyVerified = await rideService.isPickupVerified(ride.id);
        if (!alreadyVerified) {
          // City / multi-city: OTP starts non-car trips; car trips verify OTP first, then selfie
          if (!ride.startPin) await rideService.ensureStartPin(ride);
          rideService.assertStartPin(ride, req.body.startPin || req.body.otp);
          if (selfieRequired) {
            await rideService.verifyPickupPin(ride, req.body.startPin || req.body.otp);
          }
        } else if (selfieRequired && (req.body.startPin || req.body.otp)) {
          rideService.assertStartPin(ride, req.body.startPin || req.body.otp);
        }
        await rideSelfieService.assertCanStart(ride);
      }
    }

    let updated;
    if (status === 'COMPLETED') {
      if (String(ride.type || '').toUpperCase() === 'PARCEL') {
        await rideService.ensureReceiverDropPin(ride);
        rideService.assertReceiverDropPin(ride, req.body.receiverDropPin || req.body.receiverCode || req.body.otp);
      }
      updated = await rideService.completeRide(req.params.id);
      await locationStore.clearRideLocation(req.params.id);
      // Trip-scoped only — delete selfie / voice files as soon as the ride ends
      await rideSelfieService.purgeForRide(req.params.id).catch((e) => console.warn('[selfie] purge', e.message));
      await rideVoiceService.purgeForRide(req.params.id).catch((e) => console.warn('[voice] purge', e.message));
      updated = await prisma.ride.findUnique({ where: { id: req.params.id }, include: { ...RIDE_PUBLIC_INCLUDE, rating: true } }) || updated;
    } else if (status === 'CANCELLED') {
      const cancelIo = req.app.get('io');
      if (role === 'customer') {
        updated = await rideReliabilityService.handlePassengerCancel(req.params.id, { io: cancelIo });
      } else if (role === 'driver') {
        updated = await rideReliabilityService.handlePartnerCancel(req.params.id, { io: cancelIo });
      } else {
        updated = await rideReliabilityService.cancelWithFault(req.params.id, {
          fault: 'SYSTEM',
          cancelledBy: 'SYSTEM',
          cancelReason: cancelReason ? String(cancelReason).slice(0, 300) : 'Cancelled',
          fee: 0,
          io: cancelIo,
        });
      }
      await rideSelfieService.purgeForRide(req.params.id).catch((e) => console.warn('[selfie] purge', e.message));
      await rideVoiceService.purgeForRide(req.params.id).catch((e) => console.warn('[voice] purge', e.message));
      updated = await prisma.ride.findUnique({ where: { id: req.params.id }, include: { ...RIDE_PUBLIC_INCLUDE, rating: true } }) || updated;
      const presented = await presentRide(updated, {
        hideStartPin: role === 'driver',
        asPartner: role === 'driver',
      });
      // Fault cancel already socket+notify'd inside cancelWithFault
      return success(res, presented, 'Status updated');
    } else if (status === 'DRIVER_ARRIVING' && role === 'driver') {
      updated = await rideReliabilityService.markEnRoute(req.params.id, req.user.driver.id);
    } else {
      updated = await rideService.updateRideStatus(req.params.id, status, arrivedExtra, { fromStatuses: TRANSITIONS[status] });
    }
    const presented = await presentRide(updated, {
      hideStartPin: role === 'driver',
      asPartner: role === 'driver',
    });
    const io = req.app.get('io');
    if (io) {
      const forPassenger = await presentRide(updated, { hideStartPin: false });
      const forPartner = await presentRide(updated, { hideStartPin: true, asPartner: true });
      io.to(`ride:${updated.id}`).emit('ride:updated', forPartner);
      if (updated.customer?.userId) io.to(`user:${updated.customer.userId}`).emit('ride:updated', forPassenger);
      if (updated.driver?.userId) io.to(`user:${updated.driver.userId}`).emit('ride:updated', forPartner);
      // Parcel receiver (app) — live map only after pickup
      if (
        String(updated.type || '').toUpperCase() === 'PARCEL' &&
        updated.receiverPhone &&
        (updated.status === 'IN_PROGRESS' || updated.status === 'COMPLETED')
      ) {
        const receiverUserId = await parcelTrackService.findReceiverUserIdByPhone(updated.receiverPhone);
        if (receiverUserId && receiverUserId !== updated.customer?.userId) {
          const forReceiver = await presentRide(updated, { hideStartPin: true, asReceiver: true });
          io.to(`user:${receiverUserId}`).emit('ride:updated', forReceiver);
        }
      }
    }
    // Complete is idempotent — a retry must not send Trip completed again
    if (!(status === 'COMPLETED' && ride.status === 'COMPLETED')) {
      notificationService.notifyRideStatus(updated, req.user.id);
    }
    if (String(updated.type || '').toUpperCase() === 'PARCEL' && status === 'IN_PROGRESS') {
      notificationService.notifyParcelReceiver(updated, 'onTheWay').catch(() => {});
    }
    if (String(updated.type || '').toUpperCase() === 'PARCEL' && status === 'COMPLETED') {
      notificationService.notifyParcelReceiver(updated, 'delivered').catch(() => {});
    }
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

/**
 * Pickup OTP: verify passenger code without starting the trip.
 * Parcel: verify → collect payment → start.
 * Car: verify → safety selfie → start.
 * Other vehicles: apps may start in the same step with the OTP.
 */
router.post('/:id/verify-pickup', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: req.params.id },
      include: RIDE_PUBLIC_INCLUDE,
    });
    if (!ride || ride.driverId !== req.user.driver?.id) return fail(res, 'Ride not found', 404);
    const out = await rideService.verifyPickupPin(ride, req.body.startPin || req.body.otp);
    const presented = await presentRide(ride, { hideStartPin: true, asPartner: true });
    const payload = { ...presented, pickupVerified: out.pickupVerified };
    const io = req.app.get('io');
    if (io) {
      const forPassenger = await presentRide(ride, { hideStartPin: false });
      const passengerPayload = { ...forPassenger, pickupVerified: out.pickupVerified };
      io.to(`ride:${ride.id}`).emit('ride:updated', payload);
      if (ride.customer?.userId) io.to(`user:${ride.customer.userId}`).emit('ride:updated', passengerPayload);
      if (ride.driver?.userId) io.to(`user:${ride.driver.userId}`).emit('ride:updated', payload);
    }
    return success(res, payload, 'Pickup verified');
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

router.post('/:id/collect/wallet', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.requestWallet(req.params.id, req.user.driver.id), 'Wallet payment requested');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/collect/wallet/cancel', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.cancelWalletRequest(req.params.id, req.user.driver.id), 'Wallet request cancelled');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/collect/wallet/pay', authenticate, requireRoles('CUSTOMER'), async (req, res, next) => {
  try {
    return success(res, await ridePaymentService.payWallet(req.params.id, req.user.customer.id), 'Wallet payment recorded');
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

/** In-ride passenger ↔ partner chat */
router.get('/:id/messages', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    return success(res, await rideChatService.list(req.user, req.params.id, { after: req.query.after }));
  } catch (e) {
    next(e);
  }
});

router.post('/:id/messages', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    const io = req.app.get('io');
    return success(res, await rideChatService.send(req.user, req.params.id, req.body || {}, io), 'Sent', 201);
  } catch (e) {
    next(e);
  }
});

router.post('/:id/messages/read', authenticate, requireRoles('CUSTOMER', 'DRIVER'), async (req, res, next) => {
  try {
    return success(res, await rideChatService.markRead(req.user, req.params.id));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
