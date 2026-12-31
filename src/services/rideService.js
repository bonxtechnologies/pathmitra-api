const crypto = require('crypto');
const prisma = require('../config/db');
const fares = require('../lib/fares');
const routeService = require('./routeService');
const { PASSENGER_PUBLIC, RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const { parseGuestRider } = require('../lib/guestRider');

const ACTIVE_STATUSES = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];

/** Short public ride code for receipts / support — never a UUID (e.g. PM-7K2M9Q). */
function generateRideNumber() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i += 1) code += alphabet[bytes[i] % alphabet.length];
  return `PM-${code}`;
}

/** 4-digit start OTP (1000–9999) — shown to passenger, entered by partner */
function generateStartPin() {
  return String(1000 + Math.floor(Math.random() * 9000));
}

async function ensureReceiverDropPin(ride) {
  const existing = storedStartPin({ startPin: ride?.receiverDropPin });
  if (existing) return existing;
  if (!ride?.id) return generateStartPin();
  const pin = generateStartPin();
  await prisma.ride.update({ where: { id: ride.id }, data: { receiverDropPin: pin } });
  ride.receiverDropPin = pin;
  return pin;
}

function assertReceiverDropPin(ride, submitted) {
  const got = String(submitted || '').replace(/\D/g, '');
  const want = storedStartPin({ startPin: ride?.receiverDropPin });
  if (!want || got.length !== 4 || got !== want) {
    const { appError } = require('../lib/i18n');
    throw appError(
      'RECEIVER_CODE_INVALID',
      400,
      null,
      'Enter the 4-digit receiver code to complete delivery'
    );
  }
}

function storedStartPin(ride) {
  const raw = ride?.startPin;
  if (raw == null || !String(raw).trim()) return null;
  return String(raw).replace(/\D/g, '').padStart(4, '0').slice(-4);
}

/** Persist a random PIN when a legacy ride has none. Never derive it from the ride id. */
async function ensureStartPin(ride) {
  const existing = storedStartPin(ride);
  if (existing) return existing;
  if (!ride?.id) return generateStartPin();
  const pin = generateStartPin();
  await prisma.ride.update({ where: { id: ride.id }, data: { startPin: pin } });
  ride.startPin = pin;
  return pin;
}

function startPinOf(ride) {
  return storedStartPin(ride);
}

function assertStartPin(ride, submitted) {
  const got = String(submitted || '').replace(/\D/g, '');
  const want = storedStartPin(ride);
  if (!want || got.length !== 4 || got !== want) {
    const { appError } = require('../lib/i18n');
    throw appError(
      'PICKUP_OTP_INVALID',
      400,
      null,
      'Enter the 4-digit OTP shown on the passenger app to start the trip'
    );
  }
}

const PICKUP_VERIFY_TTL_SEC = 3 * 3600;
function pickupVerifiedKey(rideId) {
  return `ride:pickupVerified:${rideId}`;
}

async function isPickupVerified(rideId) {
  const redis = require('../config/redis');
  const v = await redis.get(pickupVerifiedKey(rideId));
  return Boolean(v);
}

/** Parcel pickup: OTP verify first (does not start the trip). */
async function verifyPickupPin(ride, submitted) {
  if (!['ARRIVED', 'DRIVER_ARRIVING'].includes(ride.status)) {
    const { appError } = require('../lib/i18n');
    throw appError('VERIFY_AFTER_ARRIVE', 409, null, 'Verify OTP after you arrive at pickup');
  }
  if (!storedStartPin(ride)) await ensureStartPin(ride);
  assertStartPin(ride, submitted);
  const redis = require('../config/redis');
  await redis.set(pickupVerifiedKey(ride.id), '1', PICKUP_VERIFY_TTL_SEC);
  return { verified: true, pickupVerified: true };
}

async function assertPickupVerified(rideId) {
  if (!(await isPickupVerified(rideId))) {
    const { appError } = require('../lib/i18n');
    throw appError('VERIFY_PICKUP_FIRST', 409, null, 'Verify the sender OTP at pickup first');
  }
}

/**
 * Parcel must be paid by the sender at pickup before start.
 * Order: OTP verify → collect (cash/QR) or wallet charge → start.
 */
async function assertParcelPaidToStart(ride) {
  if (String(ride?.type || '').toUpperCase() !== 'PARCEL') return ride;
  if (String(ride.paymentStatus || '').toUpperCase() === 'PAID') return ride;

  if (isPostpaid(ride.paymentMethod)) {
    const { appError } = require('../lib/i18n');
    throw appError(
      'COLLECT_PARCEL_PAYMENT',
      409,
      null,
      'Collect parcel payment at pickup (cash or UPI QR) before starting'
    );
  }

  // WALLET — charge sender now
  const walletService = require('./walletService');
  const full = await prisma.ride.findUnique({
    where: { id: ride.id },
    include: {
      customer: { include: { user: { include: { wallet: true } } } },
    },
  });
  if (!full) throw bad('Ride not found', 404);
  if (String(full.paymentStatus || '').toUpperCase() === 'PAID') return full;

  const payable = Number(
    Math.max(0, (full.estimatedFare || 0) - Number(full.discountAmt || 0)).toFixed(2)
  );
  const passengerWalletId =
    full.customer?.user?.wallet?.id ||
    (full.customer?.userId ? (await walletService.ensureWallet(full.customer.userId)).id : null);

  if (payable > 0 && passengerWalletId) {
    await walletService.withLockedWallets([passengerWalletId], async (tx, locked) => {
      await walletService.debitInTx(
        tx,
        passengerWalletId,
        payable,
        'RIDE_DEBIT',
        full.id,
        `Parcel ${full.rideNumber} · paid at pickup`,
        null,
        { _locked: locked, allowNegative: false }
      );
    });
  }

  return prisma.ride.update({
    where: { id: full.id },
    data: { paymentStatus: 'PAID', paidVia: 'WALLET' },
    include: rideInclude,
  });
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** City rides that are actually outstation become MULTI_CITY; short MULTI_CITY becomes CITY_RIDE. Parcel stays PARCEL. */
function normalizeRideType(payload, distanceKm) {
  const requested = payload.type;
  if (requested === 'PARCEL') return 'PARCEL';
  const outstation = fares.isOutstation({
    fromCity: payload.fromCity,
    toCity: payload.toCity,
    distanceKm,
  });
  if (outstation) return 'MULTI_CITY';
  return 'CITY_RIDE';
}

function unavailableOutstation(category, type) {
  const max = fares.maxOutstationKm(category);
  const kind = type === 'PARCEL' ? 'other-city parcels' : 'other-city trips';
  return bad(
    max
      ? `${category.name} ${kind} go up to ${max} km. Please contact support for longer trips.`
      : `${category.name} is not available for ${kind} yet`
  );
}

/** Personal Ride: any destination (same/other city, any distance). Normal fare; partner may accept/decline. */
function isPersonalPayload(p) {
  return p?.isPersonal === true || String(p?.rideMode || '').toUpperCase() === 'PERSONAL';
}

async function estimateFare(payload) {
  const { categoryId, pickupLat, pickupLng, dropLat, dropLng } = payload;
  const category = await prisma.vehicleCategory.findUnique({ where: { id: categoryId } });
  if (!category || !category.isActive) {
    const err = new Error('Invalid vehicle category');
    err.status = 400;
    throw err;
  }
  if (String(category.slug || '').toLowerCase().includes('truck')) {
    const err = new Error('Trucks are booked as whole-vehicle transport');
    err.status = 400;
    err.code = 'TRUCK_CHARTER_ONLY';
    throw err;
  }

  const personal = isPersonalPayload(payload);
  const straightKm = haversineKm(pickupLat, pickupLng, dropLat, dropLng);
  let distanceKm = straightKm;
  let durationMin = null;
  let routeSource = 'haversine';
  let roadEtaMin = null;
  let roadDistanceKm = null;
  let polyline = null;

  try {
    const road = await routeService.estimateTripRoute(
      { lat: pickupLat, lng: pickupLng },
      { lat: dropLat, lng: dropLng },
      payload.type || 'CITY_RIDE'
    );
    if (road?.distanceKm > 0) {
      distanceKm = road.distanceKm;
      durationMin = road.etaMin;
      routeSource = road.source;
      roadEtaMin = road.etaMin;
      roadDistanceKm = road.distanceKm;
      polyline = road.polyline || null;
    }
  } catch (e) {
    console.warn('[estimateFare] route failed', e.message);
  }

  const type = normalizeRideType(payload, distanceKm);
  const outstation = type === 'MULTI_CITY' || (type === 'PARCEL' && fares.isOutstation({
    fromCity: payload.fromCity,
    toCity: payload.toCity,
    distanceKm,
  }));
  if (durationMin == null) {
    const speedKmh = type === 'MULTI_CITY' ? 45 : 25;
    durationMin = Math.max(5, Math.round((distanceKm / speedKmh) * 60));
  }

  // Personal: open destination — use slabs when they cover, else distance × per-km (never block)
  const fare = fares.fareFor(category, type, distanceKm, {
    outstation,
    openDestination: personal,
  });
  if (fare == null) throw unavailableOutstation(category, type);

  return {
    categoryId,
    categoryName: category.name,
    category,
    type,
    distanceKm: Number(Number(distanceKm).toFixed(2)),
    straightKm: Number(straightKm.toFixed(2)),
    durationMin,
    estimatedFare: fare,
    waiting: fares.waitingRule(category, type),
    commissionPct: category.commissionPct,
    roadEtaMin,
    roadDistanceKm,
    routeSource,
    polyline,
    isPersonal: personal,
  };
}

const PAYMENT_METHODS = ['WALLET', 'CASH', 'UPI'];
/** Cash / UPI QR collected by partner (city: at drop · parcel: at pickup). Wallet is prepaid. */
const isPostpaid = (method) => {
  const m = String(method || '').toUpperCase();
  return m === 'CASH' || m === 'UPI';
};

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const PHONE_RE = /^[6-9]\d{9}$/;

function validateRidePayload(p) {
  if (!['CITY_RIDE', 'MULTI_CITY', 'PARCEL'].includes(p.type)) throw bad('Invalid ride type');
  for (const k of ['pickupLat', 'pickupLng', 'dropLat', 'dropLng']) {
    if (!Number.isFinite(Number(p[k]))) throw bad(`${k} is required`);
  }
  if (!p.pickupAddress || !p.dropAddress) throw bad('Pickup and drop addresses are required');
  if (!p.categoryId) throw bad('categoryId is required');
  if (p.type === 'PARCEL') {
    if (!String(p.parcelDesc || '').trim()) throw bad('Describe the parcel contents');
    if (p.dropLandmark != null) p.dropLandmark = String(p.dropLandmark).trim().slice(0, 80) || null;
    p.parcelPhotoUrls = Array.isArray(p.parcelPhotoUrls) ? p.parcelPhotoUrls : [];
    p.parcelVideoUrl = p.parcelVideoUrl || null;
    if (String(p.receiverName || '').trim()) {
      p.receiverName = String(p.receiverName).trim().slice(0, 60);
    }
    if (p.receiverPhone != null && String(p.receiverPhone).trim()) {
      const phone = String(p.receiverPhone || '').replace(/\D/g, '').slice(-10);
      if (!PHONE_RE.test(phone)) throw bad('Enter a valid 10-digit receiver phone');
      p.receiverPhone = phone;
    }
  } else {
    const rider = parseGuestRider(p);
    p.riderName = rider.riderName;
    p.riderPhone = rider.riderPhone;
  }
}

/** Returns { discountAmt, coupon } or throws for an invalid code. One use per passenger per code. */
async function resolveCoupon(code, fare, customerId = null) {
  if (!code) return { discountAmt: 0, coupon: null };
  const now = new Date();
  const coupon = await prisma.coupon.findUnique({ where: { code: String(code).toUpperCase() } });
  if (!coupon || !coupon.isActive || coupon.validFrom > now || coupon.validTo < now) {
    throw bad('Coupon is invalid or expired');
  }
  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) throw bad('Coupon usage limit reached');
  if (customerId) {
    const [usedRides, usedBookings] = await Promise.all([
      prisma.ride.count({
        where: { customerId, couponCode: coupon.code, status: { not: 'CANCELLED' } },
      }),
      prisma.routeBooking.count({
        where: { customerId, couponCode: coupon.code, status: { not: 'CANCELLED' } },
      }),
    ]);
    if (usedRides + usedBookings > 0) throw bad('You have already used this coupon');
  }
  if (fare < coupon.minFare) throw bad(`Coupon needs a minimum fare of ₹${coupon.minFare}`);
  let discount = coupon.discountType === 'PERCENT' ? (fare * coupon.discountValue) / 100 : coupon.discountValue;
  if (coupon.maxDiscount != null) discount = Math.min(discount, coupon.maxDiscount);
  return { discountAmt: Number(Math.min(discount, fare).toFixed(2)), coupon };
}

async function createRide(customerId, payload) {
  validateRidePayload(payload);
  const paymentMethod = payload.paymentMethod || 'WALLET';
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw bad('Payment method must be WALLET, CASH or UPI');

  const active = await prisma.ride.count({
    where: { customerId, status: { in: ['REQUESTED', 'SEARCHING', ...ACTIVE_STATUSES] } },
  });
  if (active > 0) throw bad('You already have an active ride', 409);

  const estimate = await estimateFare(payload);
  const personal = isPersonalPayload(payload);
  // Server owns the type (outstation detection). Cities required once it is MULTI_CITY —
  // Personal Ride may omit cities (any destination); fill placeholders so dispatch still works.
  if (estimate.type === 'MULTI_CITY') {
    if (!String(payload.fromCity || '').trim()) {
      if (personal) payload.fromCity = 'Pickup';
      else throw bad('From city and to city are required for a multi-city ride');
    }
    if (!String(payload.toCity || '').trim()) {
      if (personal) payload.toCity = 'Drop';
      else throw bad('From city and to city are required for a multi-city ride');
    }
  }
  payload = { ...payload, type: estimate.type };

  if (payload.type === 'PARCEL') {
    const weight = Number(payload.parcelWeightKg);
    const maxKg = Number(estimate.category?.parcelMaxKg);
    if (Number.isFinite(weight) && weight > 0 && Number.isFinite(maxKg) && maxKg > 0 && weight > maxKg) {
      throw bad(`This vehicle accepts up to ${maxKg} kg`);
    }
  }

  const tipAmt = normalizeTipAmt(payload.tipAmt);
  const { discountAmt, coupon } = await resolveCoupon(payload.couponCode, estimate.estimatedFare, customerId);
  const estimatedFare = Number((estimate.estimatedFare + tipAmt).toFixed(2));
  const payable = Number((estimatedFare - discountAmt).toFixed(2));

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    include: { user: { include: { wallet: true } } },
  });
  if (!customer?.userId) throw bad('Customer not found', 404);
  if (payload.type === 'PARCEL') {
    const parcelMedia = require('./parcelMediaService');
    const media = parcelMedia.parseIncomingMedia(payload, customer.userId);
    payload.parcelPhotoUrls = media.photos;
    payload.parcelVideoUrl = media.videoUrl;
  }
  const duesService = require('./duesService');
  const dues = await duesService.assertPassengerClear(customer.userId);
  const balance = dues.balance;
  if (paymentMethod === 'WALLET' && balance < payable) {
    throw bad(`Wallet balance ₹${balance} is low for this ride (₹${payable}). Top up or pay by cash.`, 402);
  }

  if (payload.type === 'PARCEL') {
    if (!payload.receiverName) {
      payload.receiverName = String(customer?.user?.name || '').trim().slice(0, 60) || null;
    }
    if (!payload.receiverPhone) {
      const phone = String(customer?.user?.phone || '').replace(/\D/g, '').slice(-10);
      payload.receiverPhone = PHONE_RE.test(phone) ? phone : null;
    }
  }

  if (coupon) {
    const claimed = await prisma.coupon.updateMany({
      where: {
        id: coupon.id,
        ...(coupon.usageLimit != null && { usedCount: { lt: coupon.usageLimit } }),
      },
      data: { usedCount: { increment: 1 } },
    });
    if (claimed.count === 0) throw bad('Coupon usage limit reached');
    require('./cacheService').invalidateActiveCoupons().catch(() => {});
  }

  const rideNumber = generateRideNumber();

  const ride = await prisma.ride.create({
    data: {
      rideNumber,
      type: estimate.type,
      status: 'SEARCHING',
      customerId,
      categoryId: payload.categoryId,
      pickupAddress: payload.pickupAddress,
      pickupLat: Number(payload.pickupLat),
      pickupLng: Number(payload.pickupLng),
      dispatchZone: dispatchZoneOf(payload.pickupLat, payload.pickupLng),
      dropAddress: payload.dropAddress,
      dropLat: Number(payload.dropLat),
      dropLng: Number(payload.dropLng),
      fromCity: payload.fromCity,
      toCity: payload.toCity,
      parcelDesc: payload.parcelDesc,
      parcelWeightKg: payload.parcelWeightKg != null ? Number(payload.parcelWeightKg) : null,
      receiverName: payload.type === 'PARCEL' ? payload.receiverName : null,
      receiverPhone: payload.type === 'PARCEL' ? payload.receiverPhone : null,
      riderName: payload.type === 'PARCEL' ? null : payload.riderName || null,
      riderPhone: payload.type === 'PARCEL' ? null : payload.riderPhone || null,
      dropLandmark: payload.type === 'PARCEL' ? payload.dropLandmark || null : null,
      parcelPhotoUrls: payload.type === 'PARCEL' ? payload.parcelPhotoUrls : [],
      parcelVideoUrl: payload.type === 'PARCEL' ? payload.parcelVideoUrl : null,
      receiverDropPin: payload.type === 'PARCEL' ? generateStartPin() : null,
      estimatedFare,
      tipAmt,
      distanceKm: estimate.distanceKm,
      durationMin: estimate.durationMin,
      routePolyline: estimate.polyline || null,
      commissionPct: estimate.commissionPct,
      paymentMethod,
      couponCode: coupon?.code || null,
      discountAmt,
      startPin: generateStartPin(),
    },
    include: {
      category: true,
      customer: PASSENGER_PUBLIC,
    },
  });

  return ride;
}

const TIP_MAX = 2000;

function normalizeTipAmt(raw) {
  const n = Math.round(Number(raw) || 0);
  if (!Number.isFinite(n) || n < 0) throw bad('Boost amount must be zero or more');
  if (n > TIP_MAX) throw bad(`Boost cannot exceed ₹${TIP_MAX}`);
  return n;
}

/**
 * Passenger “add more for higher acceptance” while SEARCHING.
 * tipAmt replaces any previous tip; estimatedFare = base fare + tip.
 * Clears declines so partners see the new fare.
 */
async function applySearchBoost(customerId, rideId, tipAmtRaw) {
  const tipAmt = normalizeTipAmt(tipAmtRaw);
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    include: {
      category: true,
      customer: {
        include: { user: { include: { wallet: true } } },
      },
    },
  });
  if (!ride) throw bad('Ride not found', 404);
  if (ride.customerId !== customerId) throw bad('Forbidden', 403);
  if (ride.status !== 'SEARCHING') throw bad('Can only boost while searching for a partner', 409);

  const oldTip = Math.max(0, Number(ride.tipAmt) || 0);
  const baseFare = Math.max(0, Number(ride.estimatedFare || 0) - oldTip);
  const estimatedFare = Number((baseFare + tipAmt).toFixed(2));
  const payable = Number((estimatedFare - (ride.discountAmt || 0)).toFixed(2));

  if (ride.paymentMethod === 'WALLET') {
    const balance = ride.customer?.user?.wallet?.balance ?? 0;
    if (balance < payable) {
      throw bad(`Wallet balance ₹${balance} is low for this fare (₹${payable}). Top up or pay by cash.`, 402);
    }
  }

  const updated = await prisma.ride.update({
    where: { id: rideId },
    data: { tipAmt, estimatedFare },
    include: {
      category: true,
      customer: PASSENGER_PUBLIC,
    },
  });

  await require('./dispatchService').resetSearchOffers(rideId);
  return updated;
}

/** Bounding-box prefilter then haversine — uses Driver indexes */
async function findNearbyDrivers(lat, lng, radiusKm = 8) {
  const delta = radiusKm / 111;
  const drivers = await prisma.driver.findMany({
    where: {
      isOnline: true,
      kycStatus: 'APPROVED',
      currentLat: { gte: lat - delta, lte: lat + delta },
      currentLng: { gte: lng - delta, lte: lng + delta },
    },
    include: {
      user: true,
      vehicles: { where: { isActive: true }, include: { category: true } },
    },
    take: 80,
  });

  return drivers
    .map((d) => ({
      ...d,
      distanceKm: haversineKm(lat, lng, d.currentLat, d.currentLng),
    }))
    .filter((d) => d.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

/** Returned to both apps and broadcast over sockets — safe fields only */
const rideInclude = RIDE_PUBLIC_INCLUDE;

/**
 * Atomic assign — only one winner when many partners / dispatch race.
 * CAS: status must still be SEARCHING; driver must not be on another active trip.
 */
/** H3 resolution 4 (~1,800 km² hexagons, about one metro): each zone is dispatched by one loop at a time */
const DISPATCH_RES = 4;
function dispatchZoneOf(lat, lng) {
  try {
    return require('../lib/h3Cells').toCell(lat, lng, DISPATCH_RES);
  } catch {
    return null;
  }
}

/**
 * Zones dispatch in parallel, and partners near a zone edge are candidates in both, so the
 * "already on a trip" check and the assignment run under a short per-partner lock.
 */
async function assignDriver(rideId, driverId) {
  const redis = require('../config/redis');
  const lockKey = `lock:assign:driver:${driverId}`;
  const token = await redis.acquireLock(lockKey, 10);
  if (!token) throw bad('Partner is being matched to another ride', 409);
  try {
    return await assignDriverLocked(rideId, driverId);
  } finally {
    await redis.releaseLock(lockKey, token);
  }
}

async function assignDriverLocked(rideId, driverId) {
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    include: { vehicles: { where: { isActive: true }, take: 1 } },
  });
  if (!driver) {
    const err = new Error('Driver not found');
    err.status = 404;
    throw err;
  }
  if (driver.kycStatus !== 'APPROVED' || !driver.isOnline) {
    const err = new Error('Driver not available');
    err.status = 409;
    throw err;
  }

  const vehicle = driver.vehicles[0];
  if (!vehicle) throw bad('Register your vehicle before accepting jobs', 409);

  // Dispatch may have already assigned this partner — Accept must be idempotent
  const current = await prisma.ride.findUnique({
    where: { id: rideId },
    include: rideInclude,
  });
  if (!current) {
    const err = new Error('Ride not found');
    err.status = 404;
    throw err;
  }
  if (current.driverId === driverId && ACTIVE_STATUSES.includes(current.status)) {
    return current;
  }
  if (current.driverId && current.driverId !== driverId) {
    throw bad('Ride no longer available', 409);
  }
  if (!['SEARCHING', 'REQUESTED'].includes(current.status)) {
    throw bad('Ride no longer available', 409);
  }
  if (current.categoryId && vehicle.categoryId !== current.categoryId) {
    throw bad('This job needs a different vehicle type', 409);
  }
  const { prefsAllowRide } = require('./dispatchService');
  if (!prefsAllowRide(driver, current.type)) {
    const { appError } = require('../lib/i18n');
    throw appError('RIDE_PREF_OFF', 409);
  }

  // Other active trips only — ignore this rideId (idempotent / race with dispatch)
  const busy = await prisma.ride.count({
    where: { driverId, status: { in: ACTIVE_STATUSES }, id: { not: rideId } },
  });
  if (busy > 0) {
    const err = new Error('Driver already on a trip');
    err.status = 409;
    throw err;
  }

  const result = await prisma.ride.updateMany({
    where: { id: rideId, status: { in: ['SEARCHING', 'REQUESTED'] }, driverId: null },
    data: {
      driverId,
      vehicleId: vehicle.id,
      status: 'ASSIGNED',
      assignedAt: new Date(),
    },
  });

  if (result.count === 0) {
    // Lost race to dispatch (or another accept) — if we won this ride, succeed
    const again = await prisma.ride.findUnique({ where: { id: rideId }, include: rideInclude });
    if (again?.driverId === driverId && ACTIVE_STATUSES.includes(again.status)) {
      return again;
    }
    const err = new Error('Ride no longer available');
    err.status = 409;
    throw err;
  }

  return prisma.ride.findUnique({
    where: { id: rideId },
    include: rideInclude,
  });
}

/** CAS status transition — fromStatuses must match */
async function updateRideStatus(rideId, status, extra = {}, { fromStatuses } = {}) {
  const data = { status, ...extra };
  // extra.arrivedAt = null records "arrived" without starting the waiting clock (partner location unknown)
  if (status === 'ARRIVED' && extra.arrivedAt === undefined) data.arrivedAt = new Date();
  if (status === 'DRIVER_ARRIVING' && extra.enRouteAt === undefined) {
    data.enRouteAt = new Date();
  }
  if (status === 'IN_PROGRESS') data.startedAt = new Date();
  if (status === 'COMPLETED') data.completedAt = new Date();
  if (status === 'CANCELLED') data.cancelledAt = new Date();

  if (fromStatuses?.length) {
    const result = await prisma.ride.updateMany({
      where: { id: rideId, status: { in: fromStatuses } },
      data,
    });
    if (result.count === 0) {
      const current = await prisma.ride.findUnique({ where: { id: rideId } });
      if (current?.status === status) {
        return prisma.ride.findUnique({ where: { id: rideId }, include: { ...rideInclude, rating: true } });
      }
      const err = new Error(`Invalid status transition to ${status}`);
      err.status = 409;
      throw err;
    }
    const updated = await prisma.ride.findUnique({
      where: { id: rideId },
      include: { ...rideInclude, rating: true },
    });
    if (status === 'CANCELLED') await releaseCoupon(updated);
    if (status === 'COMPLETED' || status === 'CANCELLED') {
      require('./parcelTrackLinkService')
        .onCityRideEnded(rideId, { status, completedAt: updated?.completedAt })
        .catch(() => {});
      require('./rideChatService')
        .clearForRide(rideId)
        .catch(() => {});
    }
    return updated;
  }

  const updated = await prisma.ride.update({
    where: { id: rideId },
    data,
    include: { ...rideInclude, rating: true },
  });
  if (status === 'CANCELLED') await releaseCoupon(updated);
  if (status === 'COMPLETED' || status === 'CANCELLED') {
    require('./parcelTrackLinkService')
      .onCityRideEnded(rideId, { status, completedAt: updated?.completedAt })
      .catch(() => {});
    require('./rideChatService')
      .clearForRide(rideId)
      .catch(() => {});
  }
  return updated;
}

/** A cancelled ride gives its coupon use back (runs once: only after a real transition to CANCELLED) */
async function releaseCoupon(ride) {
  if (!ride?.couponCode) return;
  await prisma.coupon
    .updateMany({ where: { code: ride.couponCode, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } })
    .catch(() => {});
  require('./cacheService').invalidateActiveCoupons().catch(() => {});
}

/**
 * Idempotent complete — safe under retries / double-tap.
 * Wallet settle uses rideId+type uniqueness in walletService.
 */
async function completeRide(rideId) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    include: {
      category: true,
      customer: { include: { user: { include: { wallet: true } } } },
      driver: { include: { user: { include: { wallet: true } } } },
    },
  });
  if (!ride) {
    const err = new Error('Ride not found');
    err.status = 404;
    throw err;
  }

  let updated;
  let finalFare;
  let commissionPct;
  let commissionAmt;
  let driverEarning;

  if (ride.status === 'COMPLETED') {
    // Retry / double-tap: re-run settlement (each step is idempotent) in case a previous attempt failed midway
    ({ finalFare, commissionPct, commissionAmt, driverEarning } = ride);
    updated = await prisma.ride.findUnique({ where: { id: rideId }, include: { ...rideInclude, rating: true } });
  } else {
    const tripFare = ride.estimatedFare || 0;
    const waiting = fares.waitingCharge(fares.waitingRule(ride.category, ride.type), ride.arrivedAt, ride.startedAt);
    finalFare = tripFare + waiting.amount;
    commissionPct = ride.commissionPct ?? ride.category.commissionPct;
    // Waiting is the partner's time — commission is taken on the trip fare only
    commissionAmt = Number(((tripFare * commissionPct) / 100).toFixed(2));
    driverEarning = Number((finalFare - commissionAmt).toFixed(2));
    const postpaid = isPostpaid(ride.paymentMethod);
    const alreadyPaid = String(ride.paymentStatus || '').toUpperCase() === 'PAID';
    // Parcel often paid at pickup — keep PAID; city postpaid stays PENDING until collect at drop
    updated = await updateRideStatus(
      rideId,
      'COMPLETED',
      {
        finalFare,
        waitingMin: waiting.minutes,
        waitingCharge: waiting.amount,
        commissionPct,
        commissionAmt,
        driverEarning,
        paymentStatus: alreadyPaid ? 'PAID' : postpaid ? 'PENDING' : 'PAID',
        paidVia: alreadyPaid
          ? ride.paidVia || (postpaid ? null : 'WALLET')
          : postpaid
            ? null
            : 'WALLET',
      },
      // Only a started trip can be completed — no charging for rides that never began
      { fromStatuses: ['IN_PROGRESS'] }
    );
  }

  await settleRide(ride, { finalFare, commissionPct, commissionAmt, driverEarning });

  const retry = async (label, fn) => {
    let last;
    for (let i = 0; i < 3; i += 1) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        await new Promise((resolve) => setTimeout(resolve, 200 * (i + 1)));
      }
    }
    console.warn(`[${label}] complete after ride failed:`, last?.message);
    return null;
  };

  // Referral: first completed trip completes PENDING invite (passenger and/or partner)
  await retry('referral', async () => {
    const referralService = require('./referralService');
    const customerUserId = ride.customer?.userId || updated?.customer?.userId;
    if (customerUserId) {
      await referralService.tryCompleteForReferee(customerUserId, 'first ride');
    }
    const driverUserId = ride.driver?.userId || updated?.driver?.userId;
    if (driverUserId) {
      await referralService.tryCompleteForReferee(driverUserId, 'first partner trip');
    }
  });

  // Partner incentives: credit daily / weekly / bonus tiers when ride milestones are hit
  await retry('incentive', async () => {
    const incentiveService = require('./incentiveService');
    await incentiveService.onRideCompleted({
      driverId: ride.driverId || updated?.driverId,
      completedAt: updated?.completedAt || ride.completedAt || new Date(),
      driver: ride.driver || updated?.driver,
    });
  });

  return updated;
}

async function settleRide(ride, { finalFare, commissionPct, commissionAmt, driverEarning }) {
  const walletService = require('./walletService');
  const discountAmt = Number(ride.discountAmt || 0);
  const payable = Number(Math.max(0, finalFare - discountAmt).toFixed(2));

  const driverWalletId = ride.driver?.user?.wallet?.id
    || (ride.driver ? (await walletService.ensureWallet(ride.driver.userId)).id : null);
  const passengerWalletId = ride.customer?.user?.wallet?.id
    || (ride.customer?.userId ? (await walletService.ensureWallet(ride.customer.userId)).id : null);

  // One DB transaction: lock wallets → all wallet moves + ride ledger settle (retry-safe)
  await walletService.withLockedWallets([passengerWalletId, driverWalletId], async (tx, locked) => {
    const opts = { _locked: locked };

    if (isPostpaid(ride.paymentMethod)) {
      // Partner collects the fare (cash or UPI QR); platform recovers its commission from the partner wallet.
      // A QR payment lands with the platform and is credited back to the partner in full (ridePaymentService).
      if (driverWalletId) {
        await walletService.creditInTx(
          tx,
          driverWalletId,
          0,
          'CASH_COLLECTED',
          ride.id,
          `Fare ₹${payable} to collect for ${ride.rideNumber} (${ride.paymentMethod === 'UPI' ? 'UPI' : 'cash'})`,
          ride.driverId,
          null,
          opts
        );
        if (commissionAmt > 0) {
          await walletService.debitInTx(
            tx,
            driverWalletId,
            commissionAmt,
            'COMMISSION',
            ride.id,
            `Platform commission ${commissionPct}% on ${ride.rideNumber}`,
            null,
            { ...opts, allowNegative: true, driverId: ride.driverId }
          );
        }
        // PROMO_CREDIT is paid only when cash/UPI is actually collected (ridePaymentService)
      }
      return;
    }

    if (passengerWalletId && payable > 0) {
      // Balance was checked at booking; allow dues if it dropped meanwhile
      await walletService.debitInTx(
        tx,
        passengerWalletId,
        payable,
        'RIDE_DEBIT',
        ride.id,
        `Ride ${ride.rideNumber}`,
        null,
        { ...opts, allowNegative: true }
      );
    }
    if (driverWalletId && driverEarning > 0) {
      // Net earning only — do not also post a ₹0 COMMISSION row (one trip = one wallet line)
      await walletService.creditInTx(
        tx,
        driverWalletId,
        driverEarning,
        'EARNING',
        ride.id,
        `Earning for ${ride.rideNumber} · after ${commissionPct}% fee ₹${commissionAmt}`,
        ride.driverId,
        null,
        opts
      );
    }
    // Ledger: what stayed in RIDE_CLEARING is our commission, minus the coupon we paid for
    if (passengerWalletId && driverWalletId) {
      await require('./ledgerService').postRideSettlement(tx, {
        rideId: ride.id,
        rideNumber: ride.rideNumber,
        commissionAmt,
        discountAmt: Math.min(discountAmt, finalFare),
      });
    }
  });
}

const SEARCH_TIMEOUT_REASON = 'No partner available. Please try again.';

/**
 * Auto-cancel SEARCHING rides with no partner (type-specific timeouts via reliability service).
 */
async function expireUnmatchedSearches(io) {
  return require('./rideReliabilityService').expireUnmatchedSearches(io);
}

/**
 * Passenger cancel policy preview — searching is free; after assign / underway a fee may apply.
 */
async function cancelPreview(rideId, opts = {}) {
  return require('./rideReliabilityService').cancelPreview(rideId, opts);
}

module.exports = {
  haversineKm,
  estimateFare,
  resolveCoupon,
  createRide,
  applySearchBoost,
  findNearbyDrivers,
  assignDriver,
  updateRideStatus,
  completeRide,
  expireUnmatchedSearches,
  cancelPreview,
  isPostpaid,
  dispatchZoneOf,
  generateStartPin,
  startPinOf,
  ensureReceiverDropPin,
  assertReceiverDropPin,
  ensureStartPin,
  assertStartPin,
  assertParcelPaidToStart,
  verifyPickupPin,
  isPickupVerified,
  assertPickupVerified,
  ACTIVE_STATUSES,
};
