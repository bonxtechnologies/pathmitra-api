/**
 * Instant-ride reliability — agreed stop + timed response + OTP + fault fees/strikes.
 *
 * Model (Path Mitra, not door-to-door Uber):
 * - Meet at agreed pickup (flexible pin for bike/auto, fixed stop for car/bus).
 * - Partner must respond after accept (Going / Arrived / move toward stop).
 * - ARRIVED only near pickup; start still requires OTP (city/multi) or parcel verify flow.
 * - No-show / cancel after assign → fault fee + strikes.
 */

const prisma = require('../config/db');
const { haversineKm } = require('../lib/geo');
const locationStore = require('./locationStore');
const settingsService = require('./settingsService');
const walletService = require('./walletService');
const notificationService = require('./notificationService');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const { appError } = require('../lib/i18n');

function bad(message, status = 400, code = null, vars = null) {
  if (code) return appError(code, status, vars, message);
  return Object.assign(new Error(message), { status });
}

async function ridesCfg() {
  return settingsService.get('rides');
}

async function feesCfg() {
  return settingsService.get('fees');
}

function searchTimeoutMinFor(type, cfg) {
  const t = String(type || '').toUpperCase();
  if (t === 'CITY_RIDE') return Math.max(3, Number(cfg.searchTimeoutMinCity) || Number(cfg.searchTimeoutMin) || 5);
  if (t === 'MULTI_CITY') return Math.max(4, Number(cfg.searchTimeoutMinMulti) || Number(cfg.searchTimeoutMin) || 8);
  if (t === 'PARCEL') return Math.max(4, Number(cfg.searchTimeoutMinParcel) || Number(cfg.searchTimeoutMin) || 8);
  return Math.max(3, Number(cfg.searchTimeoutMin) || 8);
}

function cancelFeeFor(ride, fees, { noShow = false } = {}) {
  if (noShow) return Math.max(0, Number(fees.passengerNoShowFee ?? fees.cancellationFee) || 0);
  const multi = String(ride.type || '').toUpperCase() === 'MULTI_CITY';
  if (multi) return Math.max(0, Number(fees.multiCityCancellationFee ?? fees.cancellationFee) || 0);
  return Math.max(0, Number(fees.cancellationFee) || 0);
}

async function partnerFreshPosition(ride) {
  const live = await locationStore.getRideLocation(ride.id);
  if (live?.lat != null && Date.now() - Number(live.at || 0) < 3 * 60 * 1000) {
    return { lat: Number(live.lat), lng: Number(live.lng), at: Number(live.at) || Date.now() };
  }
  if (!ride.driverId) return null;
  const d = await prisma.driver.findUnique({
    where: { id: ride.driverId },
    select: { currentLat: true, currentLng: true, lastLocationAt: true },
  });
  if (d?.currentLat == null || !d.lastLocationAt) return null;
  if (Date.now() - d.lastLocationAt.getTime() > 3 * 60 * 1000) return null;
  return { lat: d.currentLat, lng: d.currentLng, at: d.lastLocationAt.getTime() };
}

function movedTowardPickup(pos, ride, assignedAt) {
  if (!pos || ride.pickupLat == null) return false;
  const nowKm = haversineKm(pos.lat, pos.lng, ride.pickupLat, ride.pickupLng);
  // If already within ~1.2 km of stop, treat as responding
  if (nowKm <= 1.2) return true;
  // GPS ping after assign that is closer than a generous start radius
  if (assignedAt && pos.at >= new Date(assignedAt).getTime() - 5000 && nowKm <= 8) {
    return true;
  }
  return false;
}

async function addPartnerStrike(driverId, reason) {
  const cfg = await ridesCfg();
  const after = Math.max(2, Number(cfg.strikeBlockAfter) || 3);
  const hours = Math.max(1, Number(cfg.strikeBlockHours) || 24);
  const driver = await prisma.driver.update({
    where: { id: driverId },
    data: { reliabilityStrikes: { increment: 1 } },
  });
  const strikes = Number(driver.reliabilityStrikes) || 0;
  if (strikes >= after) {
    const until = new Date(Date.now() + hours * 3600 * 1000);
    await prisma.driver.update({
      where: { id: driverId },
      data: { isOnline: false, reliabilityBlockedUntil: until },
    });
    if (driver.userId) {
      notificationService
        .notifyUser(
          driver.userId,
          'Temporarily offline',
          `Too many missed pickups (${reason}). You can go online after the cooldown.`,
          { type: 'RELIABILITY', status: 'BLOCKED' }
        )
        .catch(() => {});
    }
  }
  return { strikes, blocked: strikes >= after };
}

async function addPassengerStrike(customerId) {
  if (!customerId) return { strikes: 0 };
  const row = await prisma.customer.update({
    where: { id: customerId },
    data: { reliabilityStrikes: { increment: 1 } },
  });
  return { strikes: Number(row.reliabilityStrikes) || 0 };
}

async function assertPartnerCanGoOnline(driver) {
  const id = driver?.id;
  if (!id) return;
  const row = await prisma.driver.findUnique({
    where: { id },
    select: { reliabilityBlockedUntil: true },
  });
  if (!row?.reliabilityBlockedUntil) return;
  if (new Date(row.reliabilityBlockedUntil).getTime() > Date.now()) {
    throw bad(
      `Reliability cooldown until ${new Date(row.reliabilityBlockedUntil).toLocaleString()}`,
      403
    );
  }
}

async function chargePassengerCancelFee(ride, amount, notes) {
  if (!(amount > 0) || !ride.customer?.userId) return { charged: 0 };
  try {
    const wallet = await walletService.ensureWallet(ride.customer.userId);
    await walletService.withLockedWallets([wallet.id], async (tx, locked) => {
      await walletService.debitInTx(
        tx,
        wallet.id,
        amount,
        'CANCEL_FEE',
        ride.id,
        notes,
        null,
        {
          reference: `CF:${ride.id}`,
          // Record as dues when wallet is empty — same pattern as cash commission
          allowNegative: true,
          spendRideOnly: true,
          _locked: locked,
        }
      );
    });
    return { charged: amount };
  } catch {
    return { charged: 0, unpaid: true };
  }
}

/**
 * Cancel with fault attribution. Used by passenger/partner cancel and system no-show jobs.
 */
async function cancelWithFault(rideId, {
  fault,
  cancelledBy,
  cancelReason,
  fee = 0,
  strikePartner = false,
  strikePassenger = false,
  io = null,
} = {}) {
  const rideService = require('./rideService');
  const existing = await prisma.ride.findUnique({
    where: { id: rideId },
    include: {
      customer: { include: { user: { include: { wallet: true } } } },
      driver: true,
      category: true,
    },
  });
  if (!existing) throw bad('Ride not found', 404, 'NOT_FOUND');
  if (['COMPLETED', 'CANCELLED'].includes(existing.status)) {
    return existing;
  }

  let charged = 0;
  if (fault === 'PASSENGER' && fee > 0) {
    const out = await chargePassengerCancelFee(existing, fee, cancelReason || 'Cancellation fee');
    charged = out.charged || 0;
  }

  const updated = await rideService.updateRideStatus(
    rideId,
    'CANCELLED',
    {
      cancelledBy: cancelledBy || fault || 'SYSTEM',
      cancelReason: cancelReason ? String(cancelReason).slice(0, 300) : null,
      cancelFault: fault || null,
      cancelFeeAmt: charged || fee || 0,
    },
    { fromStatuses: ['REQUESTED', 'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'] }
  );

  await locationStore.clearRideLocation(rideId).catch(() => {});

  if (strikePartner && existing.driverId) {
    await addPartnerStrike(existing.driverId, cancelReason || 'no-show').catch(() => {});
  }
  if (strikePassenger && existing.customerId) {
    await addPassengerStrike(existing.customerId).catch(() => {});
  }

  // Searching rides have no assigned driver yet — the exclusive-offer holder still
  // has the request popup, and their driver lock would block the next match.
  const wasSearching = ['REQUESTED', 'SEARCHING'].includes(existing.status);
  let offerHolderUserId = null;
  if (wasSearching) {
    try {
      const dispatchService = require('./dispatchService');
      const holderId = await dispatchService.getOfferHolder(rideId);
      if (holderId) {
        const holder = await prisma.driver.findUnique({
          where: { id: holderId },
          select: { userId: true },
        });
        offerHolderUserId = holder?.userId || null;
      }
      await dispatchService.clearOfferLock(rideId, null);
    } catch (e) {
      console.warn('[cancel] offer lock', e.message);
    }
  }

  if (io && updated) {
    const { presentRide, stripSecrets } = require('../lib/ridePresent');
    const forPassenger = await presentRide(updated, { hideStartPin: false });
    const forPartner = stripSecrets(updated);
    io.to(`ride:${updated.id}`).emit('ride:updated', forPartner);
    if (updated.customer?.userId) io.to(`user:${updated.customer.userId}`).emit('ride:updated', forPassenger);
    if (updated.driver?.userId) io.to(`user:${updated.driver.userId}`).emit('ride:updated', forPartner);
    if (offerHolderUserId && offerHolderUserId !== updated.driver?.userId) {
      io.to(`user:${offerHolderUserId}`).emit('ride:updated', forPartner);
    }
    // Any online partner who saw the open ride:available broadcast must drop it too
    if (wasSearching) {
      io.to('drivers:online').emit('ride:updated', {
        id: updated.id,
        status: 'CANCELLED',
        rideNumber: updated.rideNumber,
      });
    }
  }
  notificationService.notifyRideStatus(updated, null);
  return updated;
}

/** Richer cancel preview for passenger / partner apps */
async function cancelPreview(rideId, { role } = {}) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      status: true,
      type: true,
      assignedAt: true,
      arrivedAt: true,
      enRouteAt: true,
    },
  });
  if (!ride) throw bad('Ride not found', 404, 'NOT_FOUND');
  const fees = await feesCfg();
  const status = String(ride.status || '');
  if (['REQUESTED', 'SEARCHING'].includes(status)) {
    return {
      phase: 'searching',
      status,
      free: true,
      fee: 0,
      canCancel: true,
      faultIfCancel: null,
    };
  }
  if (['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'].includes(status)) {
    const fee = cancelFeeFor(ride, fees, { noShow: false });
    return {
      phase: 'assigned',
      status,
      free: false,
      fee: role === 'customer' ? fee : 0,
      canCancel: true,
      faultIfCancel: role === 'customer' ? 'PASSENGER' : 'PARTNER',
      note:
        role === 'customer'
          ? 'Cancel fee applies after a partner accepts (agreed stop already reserved).'
          : 'Cancelling after accept counts as a reliability strike.',
    };
  }
  if (status === 'IN_PROGRESS') {
    const fee = cancelFeeFor(ride, fees, { noShow: false });
    return {
      phase: 'underway',
      status,
      free: false,
      fee: role === 'customer' ? fee : 0,
      canCancel: true,
      faultIfCancel: role === 'customer' ? 'PASSENGER' : 'PARTNER',
    };
  }
  return { phase: 'closed', status, free: true, fee: 0, canCancel: false, faultIfCancel: null };
}

async function handlePassengerCancel(rideId, { io } = {}) {
  const preview = await cancelPreview(rideId, { role: 'customer' });
  if (!preview.canCancel) throw bad('This ride can no longer be cancelled', 409, 'CANCEL_NOT_ALLOWED');
  return cancelWithFault(rideId, {
    fault: preview.faultIfCancel,
    cancelledBy: 'CUSTOMER',
    cancelReason: preview.phase === 'searching' ? 'Passenger cancelled search' : 'Passenger cancelled',
    fee: preview.fee || 0,
    strikePassenger: preview.phase !== 'searching',
    strikePartner: false,
    io,
  });
}

async function handlePartnerCancel(rideId, { io } = {}) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId }, select: { status: true } });
  if (!ride) throw bad('Ride not found', 404);
  if (['REQUESTED', 'SEARCHING'].includes(ride.status)) {
    throw bad('Nothing to cancel', 409);
  }
  const strike = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'].includes(ride.status);
  return cancelWithFault(rideId, {
    fault: 'PARTNER',
    cancelledBy: 'DRIVER',
    cancelReason: 'Partner cancelled',
    fee: 0,
    strikePartner: strike,
    strikePassenger: false,
    io,
  });
}

/**
 * Partner: passenger did not come to the agreed stop after ARRIVED + wait.
 */
async function partnerReportPassengerNoShow(rideId, driverId, { io } = {}) {
  const cfg = await ridesCfg();
  const fees = await feesCfg();
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    include: { category: true, customer: { include: { user: true } }, driver: true },
  });
  if (!ride || ride.driverId !== driverId) throw bad('Ride not found', 404);
  if (ride.status !== 'ARRIVED') throw bad('Mark Arrived at the stop before reporting a no-show', 409);

  const pos = await partnerFreshPosition(ride);
  const radius = Number(cfg.arriveRadiusKm) || 0.3;
  if (!pos) throw bad('Turn on GPS at the agreed stop to report a no-show', 409);
  const km = haversineKm(pos.lat, pos.lng, ride.pickupLat, ride.pickupLng);
  if (km > radius) {
    throw bad(`You must be at the agreed stop (within ${Math.round(radius * 1000)} m)`, 409);
  }

  const arrivedAt = ride.arrivedAt ? new Date(ride.arrivedAt).getTime() : 0;
  if (!arrivedAt) throw bad('Waiting clock has not started — arrive with GPS at the stop first', 409);

  const fares = require('../lib/fares');
  const rule = fares.waitingRule(ride.category, ride.type) || { freeMin: 5 };
  const freeMin = Math.max(0, Number(rule.freeMin) || 5);
  const grace = Math.max(1, Number(cfg.noShowGraceMin) || 3);
  const needMs = (freeMin + grace) * 60_000;
  const waited = Date.now() - arrivedAt;
  if (waited < needMs) {
    const left = Math.ceil((needMs - waited) / 60000);
    throw bad(`Wait ${left} more min at the stop before passenger no-show`, 409);
  }

  const fee = cancelFeeFor(ride, fees, { noShow: true });
  return cancelWithFault(rideId, {
    fault: 'PASSENGER',
    cancelledBy: 'DRIVER',
    cancelReason: 'Passenger no-show at agreed stop',
    fee,
    strikePassenger: true,
    strikePartner: false,
    io,
  });
}

/**
 * Passenger: partner not coming — passenger is at agreed stop, partner not ARRIVED in time.
 */
async function passengerReportPartnerNoShow(rideId, customerId, { lat, lng, io } = {}) {
  const cfg = await ridesCfg();
  const ride = await prisma.ride.findFirst({
    where: { OR: [{ id: rideId }, { rideNumber: String(rideId || '') }] },
    include: { customer: true, driver: true },
  });
  if (!ride) {
    const booking = await prisma.routeBooking.findFirst({
      where: { id: rideId, customerId },
      select: { id: true },
    });
    if (booking) {
      return require('./routeTripService').passengerReportPartnerNoShow(
        { customer: { id: customerId } },
        booking.id,
        { lat, lng }
      );
    }
    throw bad('Ride not found', 404, 'NOT_FOUND');
  }
  if (ride.customerId !== customerId) throw bad('Ride not found', 404, 'NOT_FOUND');
  if (!['ASSIGNED', 'DRIVER_ARRIVING'].includes(ride.status)) {
    throw bad('Partner no-show is only before they arrive at the stop', 409, 'PARTNER_NO_SHOW_TOO_LATE');
  }

  const plat = Number(lat);
  const plng = Number(lng);
  if (!Number.isFinite(plat) || !Number.isFinite(plng)) {
    throw bad('Share your location at the agreed stop', 400, 'PARTNER_NO_SHOW_LOCATION');
  }
  const presentKm = Number(cfg.passengerPresentKm) || 0.25;
  const dist = haversineKm(plat, plng, ride.pickupLat, ride.pickupLng);
  if (dist > presentKm) {
    throw bad(
      `Go to the agreed stop (within ${Math.round(presentKm * 1000)} m) to report partner no-show`,
      409,
      'PARTNER_NO_SHOW_TOO_FAR',
      { meters: Math.round(presentKm * 1000) }
    );
  }

  const assignedAt = ride.assignedAt
    ? new Date(ride.assignedAt).getTime()
    : ride.enRouteAt
      ? new Date(ride.enRouteAt).getTime()
      : ride.createdAt
        ? new Date(ride.createdAt).getTime()
        : 0;
  // Allow claim after acceptResponse + a buffer (partner had time to move / arrive)
  const responseSec = Math.max(60, Number(cfg.acceptResponseSec) || 90);
  const minWaitMs = (responseSec + 180) * 1000;
  if (assignedAt && Date.now() - assignedAt < minWaitMs) {
    const left = Math.ceil((minWaitMs - (Date.now() - assignedAt)) / 60000);
    throw bad(`Wait about ${left} more min for your partner before reporting`, 409, 'PARTNER_NO_SHOW_WAIT', {
      minutes: left,
    });
  }

  return cancelWithFault(rideId, {
    fault: 'PARTNER',
    cancelledBy: 'CUSTOMER',
    cancelReason: 'Partner no-show at agreed stop',
    fee: 0,
    strikePartner: true,
    strikePassenger: false,
    io,
  });
}

/** Auto-cancel SEARCHING by ride-type timeout */
async function expireUnmatchedSearches(io) {
  const cfg = await ridesCfg();
  const types = ['CITY_RIDE', 'MULTI_CITY', 'PARCEL'];
  let scanned = 0;
  let cancelled = 0;
  for (const type of types) {
    const timeoutMin = searchTimeoutMinFor(type, cfg);
    const cutoff = new Date(Date.now() - timeoutMin * 60000);
    const stale = await prisma.ride.findMany({
      where: { status: 'SEARCHING', driverId: null, type, createdAt: { lt: cutoff } },
      select: { id: true },
      take: 40,
      orderBy: { createdAt: 'asc' },
    });
    scanned += stale.length;
    for (const row of stale) {
      const updated = await cancelWithFault(row.id, {
        fault: 'SYSTEM',
        cancelledBy: 'SYSTEM',
        cancelReason: 'No partner available. Please try again.',
        fee: 0,
        io,
      }).catch(() => null);
      if (updated?.status === 'CANCELLED') cancelled += 1;
    }
  }
  return { scanned, cancelled };
}

/**
 * Partners who accepted but never went en-route / toward stop → free cancel + strike.
 */
async function expireSilentPartners(io) {
  const cfg = await ridesCfg();
  const responseSec = Math.max(45, Number(cfg.acceptResponseSec) || 90);
  const cutoff = new Date(Date.now() - responseSec * 1000);
  const stale = await prisma.ride.findMany({
    where: {
      status: 'ASSIGNED',
      driverId: { not: null },
      assignedAt: { lt: cutoff },
      enRouteAt: null,
      arrivedAt: null,
    },
    include: { driver: true, customer: { include: { user: true } } },
    take: 40,
    orderBy: { assignedAt: 'asc' },
  });

  let cancelled = 0;
  for (const ride of stale) {
    const pos = await partnerFreshPosition(ride);
    if (movedTowardPickup(pos, ride, ride.assignedAt)) {
      // Soft credit: mark en-route so we don't cancel movers who skipped the button
      await prisma.ride.updateMany({
        where: { id: ride.id, status: 'ASSIGNED', enRouteAt: null },
        data: { enRouteAt: new Date(), status: 'DRIVER_ARRIVING' },
      });
      continue;
    }
    const updated = await cancelWithFault(ride.id, {
      fault: 'PARTNER',
      cancelledBy: 'SYSTEM',
      cancelReason: 'Partner did not respond after accept',
      fee: 0,
      strikePartner: true,
      io,
    }).catch(() => null);
    if (updated?.status === 'CANCELLED') cancelled += 1;
  }
  return { scanned: stale.length, cancelled };
}

/** Mark Going / DRIVER_ARRIVING — starts timed-response compliance */
async function markEnRoute(rideId, driverId) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId } });
  if (!ride || ride.driverId !== driverId) throw bad('Ride not found', 404);
  if (!['ASSIGNED', 'DRIVER_ARRIVING'].includes(ride.status)) {
    throw bad('Cannot mark en route in this status', 409);
  }
  // Blocked partners cannot continue
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  await assertPartnerCanGoOnline(driver);

  return prisma.ride.update({
    where: { id: rideId },
    data: {
      status: 'DRIVER_ARRIVING',
      enRouteAt: ride.enRouteAt || new Date(),
    },
    include: RIDE_PUBLIC_INCLUDE,
  });
}

module.exports = {
  searchTimeoutMinFor,
  cancelFeeFor,
  cancelPreview,
  cancelWithFault,
  handlePassengerCancel,
  handlePartnerCancel,
  partnerReportPassengerNoShow,
  passengerReportPartnerNoShow,
  expireUnmatchedSearches,
  expireSilentPartners,
  markEnRoute,
  assertPartnerCanGoOnline,
  addPartnerStrike,
  addPassengerStrike,
};
