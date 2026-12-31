/**
 * Car safety selfies.
 *
 * Instant city + other-city rides: both passenger + partner after OTP, before Start.
 * Scheduled corridor / route trips: partner selfie before Start; each passenger
 * selfie before their board.
 *
 * Required only for car / taxi / cab. Bike, scooter, auto, e-rickshaw, bus never.
 *
 * Privacy: images never returned as shareable URLs; purged when the trip ends.
 */
const prisma = require('../config/db');
const settingsService = require('./settingsService');
const storage = require('./storageService');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const { appError } = require('../lib/i18n');

const bad = (message, status = 400, code = null) => {
  if (code) return appError(code, status, null, message);
  return Object.assign(new Error(message), { status });
};
const OPEN_FOR_SELFIE = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'];
const DEFAULT_EXCLUDE = ['bus', 'bike', 'scooter', 'auto', 'e-rick', 'erick', 'erickshaw', 'rickshaw'];
const CAR_SLUGS = new Set(['car', 'taxi', 'cab']);

function categorySlugOf(entity) {
  return String(
    entity?.category?.slug
      || entity?.vehicle?.category?.slug
      || entity?.slug
      || ''
  ).toLowerCase();
}

async function safetyCfg() {
  return settingsService.get('safety');
}

function excludedSlugs(safety) {
  return (safety?.multiCitySelfieExcludeSlugs || DEFAULT_EXCLUDE).map((s) => String(s).toLowerCase());
}

function categoryAllowsSelfie(entity, safety) {
  const slug = categorySlugOf(entity);
  if (!slug) return false;
  if (DEFAULT_EXCLUDE.includes(slug) || excludedSlugs(safety).includes(slug)) return false;
  return CAR_SLUGS.has(slug);
}

/** Setting still named multiCity* for backwards compat — means car safety selfie on/off */
function otherCitySelfieEnabled(safety) {
  return safety?.multiCitySelfieRequired !== false;
}

/** Instant city / multi-city car ride (not PARCEL) */
function isRequired(ride, safety) {
  if (!ride) return false;
  const type = String(ride.type || '').toUpperCase();
  if (type === 'PARCEL') return false;
  if (!['CITY_RIDE', 'MULTI_CITY'].includes(type)) return false;
  if (!otherCitySelfieEnabled(safety)) return false;
  return categoryAllowsSelfie(ride, safety);
}

/** Scheduled route trip — car only */
function isRouteTripRequired(trip, safety) {
  if (!trip) return false;
  if (!otherCitySelfieEnabled(safety)) return false;
  return categoryAllowsSelfie(trip, safety);
}

function gate(ride, safety) {
  const required = isRequired(ride, safety);
  // Booker is not in the car, so their selfie would not identify the rider.
  const bookedForOther = Boolean(ride?.riderPhone);
  const passengerReady = bookedForOther ? true : Boolean(ride.passengerSelfieUrl);
  const partnerReady = Boolean(ride.partnerSelfieUrl);
  return {
    required,
    passengerReady,
    partnerReady,
    ready: !required || (passengerReady && partnerReady),
    passengerAt: ride.passengerSelfieAt || null,
    partnerAt: ride.partnerSelfieAt || null,
  };
}

/** Scheduled trip gate: partner once; passenger per booking */
function routeGate(trip, booking, safety) {
  const required = isRouteTripRequired(trip, safety);
  const partnerReady = Boolean(trip?.partnerSelfieUrl);
  const isSeat = !booking || booking.kind === 'SEAT';
  const hasPassenger = Boolean(booking?.customerId);
  const passengerNeeded =
    required && isSeat && hasPassenger && booking.source !== 'OFFLINE' && !booking.riderPhone;
  const passengerReady = passengerNeeded ? Boolean(booking.passengerSelfieUrl) : true;
  return {
    required,
    passengerNeeded,
    passengerReady: passengerNeeded ? Boolean(booking?.passengerSelfieUrl) : true,
    partnerReady,
    /** Partner may start when their selfie is done (passengers selfie at board) */
    partnerCanStart: !required || partnerReady,
    /** This passenger may board when both sides done for their seat */
    ready: !required || (partnerReady && passengerReady),
    passengerAt: booking?.passengerSelfieAt || null,
    partnerAt: trip?.partnerSelfieAt || null,
  };
}

/** Strip storage refs from client payloads; expose gate flags only */
function withGate(ride, safety) {
  if (!ride) return ride;
  const { passengerSelfieUrl, partnerSelfieUrl, ...rest } = ride;
  return {
    ...rest,
    selfie: gate(ride, safety),
  };
}

async function assertCanStart(ride) {
  const safety = await safetyCfg();
  const g = gate(ride, safety);
  if (!g.required) return g;
  if (!g.passengerReady && !g.partnerReady) {
    throw bad(
      'Car trips need a safety selfie from both of you before starting',
      409,
      'BOTH_SELFIES_REQUIRED'
    );
  }
  if (!g.passengerReady) {
    throw bad(
      'Waiting for the passenger’s safety selfie before the trip can start',
      409,
      'PASSENGER_SELFIE_REQUIRED'
    );
  }
  if (!g.partnerReady) {
    throw bad('Take your safety selfie before starting the trip', 409, 'PARTNER_SELFIE_REQUIRED');
  }
  return g;
}

async function assertRouteTripCanStart(trip) {
  const safety = await safetyCfg();
  const g = routeGate(trip, null, safety);
  if (!g.required) return g;
  if (!g.partnerReady) {
    throw bad(
      'Take your safety selfie before starting this car trip',
      409,
      'PARTNER_SELFIE_REQUIRED'
    );
  }
  return g;
}

async function assertRouteBookingCanBoard(trip, booking) {
  const safety = await safetyCfg();
  const g = routeGate(trip, booking, safety);
  if (!g.required || !g.passengerNeeded) return g;
  if (!g.partnerReady) {
    throw bad(
      'Partner must complete their safety selfie before boarding',
      409,
      'PARTNER_SELFIE_REQUIRED'
    );
  }
  if (!g.passengerReady) {
    throw bad(
      'Passenger must take a safety selfie before boarding',
      409,
      'PASSENGER_SELFIE_REQUIRED'
    );
  }
  return g;
}

async function submit(user, rideId, { fileUrl } = {}) {
  if (!fileUrl || typeof fileUrl !== 'string') throw bad('Selfie upload is required');
  if (!storage.isOwnedReference(fileUrl, { purpose: 'RIDE_SELFIE', ownerId: user.id })) {
    throw bad('Upload a fresh selfie from this account first', 403);
  }

  const ride = await prisma.ride.findUnique({
    where: { id: String(rideId) },
    include: { ...RIDE_PUBLIC_INCLUDE },
  });
  if (!ride) throw bad('Ride not found', 404);

  const isPassenger = user.customer && ride.customerId === user.customer.id;
  const isPartner = user.driver && ride.driverId === user.driver.id;
  if (!isPassenger && !isPartner) throw bad('Forbidden', 403);
  if (!OPEN_FOR_SELFIE.includes(ride.status)) {
    throw bad('Selfies can only be added after the ride is accepted and before it starts', 409);
  }

  const safety = await safetyCfg();
  if (!isRequired(ride, safety)) {
    throw bad('Safety selfies are not required for this trip', 409);
  }

  const now = new Date();
  const previous = isPartner ? ride.partnerSelfieUrl : ride.passengerSelfieUrl;
  const data = isPartner
    ? { partnerSelfieUrl: fileUrl, partnerSelfieAt: now }
    : { passengerSelfieUrl: fileUrl, passengerSelfieAt: now };

  const updated = await prisma.ride.update({
    where: { id: ride.id },
    data,
    include: RIDE_PUBLIC_INCLUDE,
  });
  if (previous && previous !== fileUrl) {
    storage.deleteFile(previous).catch(() => {});
  }
  return withGate(updated, safety);
}

/** Partner selfie on a scheduled other-city trip */
async function submitRouteTripPartner(user, tripId, { fileUrl } = {}) {
  if (!fileUrl || typeof fileUrl !== 'string') throw bad('Selfie upload is required');
  if (!storage.isOwnedReference(fileUrl, { purpose: 'RIDE_SELFIE', ownerId: user.id })) {
    throw bad('Upload a fresh selfie from this account first', 403);
  }
  if (!user.driver) throw bad('Partner profile required', 403);

  const trip = await prisma.routeTrip.findFirst({
    where: { id: String(tripId), driverId: user.driver.id },
    include: { vehicle: { include: { category: true } } },
  });
  if (!trip) throw bad('Trip not found', 404);
  if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) {
    throw bad('Selfies can only be added while the trip is open', 409);
  }

  const safety = await safetyCfg();
  if (!isRouteTripRequired(trip, safety)) {
    throw bad('Safety selfies are not required for this trip (only car trips need them)', 409);
  }

  const previous = trip.partnerSelfieUrl;
  const updated = await prisma.routeTrip.update({
    where: { id: trip.id },
    data: { partnerSelfieUrl: fileUrl, partnerSelfieAt: new Date() },
    include: { vehicle: { include: { category: true } } },
  });
  if (previous && previous !== fileUrl) storage.deleteFile(previous).catch(() => {});
  return { tripId: updated.id, selfie: routeGate(updated, null, safety) };
}

/** Passenger selfie on their scheduled booking */
async function submitRouteBookingPassenger(user, bookingId, { fileUrl } = {}) {
  if (!fileUrl || typeof fileUrl !== 'string') throw bad('Selfie upload is required');
  if (!storage.isOwnedReference(fileUrl, { purpose: 'RIDE_SELFIE', ownerId: user.id })) {
    throw bad('Upload a fresh selfie from this account first', 403);
  }
  if (!user.customer) throw bad('Passenger profile required', 403);

  const booking = await prisma.routeBooking.findFirst({
    where: { id: String(bookingId), customerId: user.customer.id },
    include: {
      trip: { include: { vehicle: { include: { category: true } } } },
    },
  });
  if (!booking) throw bad('Booking not found', 404);
  if (!['CONFIRMED', 'BOARDED'].includes(booking.status)) {
    throw bad('Selfies can only be added on a confirmed booking', 409);
  }
  if (!['SCHEDULED', 'RUNNING'].includes(booking.trip.status)) {
    throw bad('Selfies can only be added while the trip is open', 409);
  }
  if (booking.kind !== 'SEAT') throw bad('Safety selfies are for seat bookings', 409);

  const safety = await safetyCfg();
  if (!isRouteTripRequired(booking.trip, safety)) {
    throw bad('Safety selfies are not required for this trip (only car trips need them)', 409);
  }

  const previous = booking.passengerSelfieUrl;
  const updated = await prisma.routeBooking.update({
    where: { id: booking.id },
    data: { passengerSelfieUrl: fileUrl, passengerSelfieAt: new Date() },
  });
  if (previous && previous !== fileUrl) storage.deleteFile(previous).catch(() => {});
  return {
    bookingId: updated.id,
    tripId: booking.tripId,
    selfie: routeGate(booking.trip, { ...booking, ...updated }, safety),
  };
}

async function purgeForRide(rideId) {
  const ride = await prisma.ride.findUnique({
    where: { id: String(rideId) },
    select: { id: true, passengerSelfieUrl: true, partnerSelfieUrl: true },
  });
  if (!ride) return { purged: false };
  const urls = [ride.passengerSelfieUrl, ride.partnerSelfieUrl].filter(Boolean);
  if (!urls.length) return { purged: false, files: 0 };

  await Promise.all(urls.map((u) => storage.deleteFile(u)));
  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      passengerSelfieUrl: null,
      partnerSelfieUrl: null,
    },
  });
  return { purged: true, files: urls.length };
}

async function purgeForRouteTrip(tripId) {
  const trip = await prisma.routeTrip.findUnique({
    where: { id: String(tripId) },
    select: {
      id: true,
      partnerSelfieUrl: true,
      bookings: { select: { id: true, passengerSelfieUrl: true } },
    },
  });
  if (!trip) return { purged: false, files: 0 };
  const urls = [
    trip.partnerSelfieUrl,
    ...trip.bookings.map((b) => b.passengerSelfieUrl),
  ].filter(Boolean);
  if (urls.length) await Promise.all(urls.map((u) => storage.deleteFile(u)));
  await prisma.$transaction([
    prisma.routeTrip.update({
      where: { id: trip.id },
      data: { partnerSelfieUrl: null },
    }),
    prisma.routeBooking.updateMany({
      where: { tripId: trip.id, passengerSelfieUrl: { not: null } },
      data: { passengerSelfieUrl: null },
    }),
  ]);
  return { purged: true, files: urls.length };
}

async function purgeEnded(limit = 100) {
  const rows = await prisma.ride.findMany({
    where: {
      status: { in: ['COMPLETED', 'CANCELLED'] },
      OR: [{ passengerSelfieUrl: { not: null } }, { partnerSelfieUrl: { not: null } }],
    },
    select: { id: true },
    take: Math.min(500, Number(limit) || 100),
  });
  let files = 0;
  for (const r of rows) {
    const out = await purgeForRide(r.id);
    files += out.files || 0;
  }

  const trips = await prisma.routeTrip.findMany({
    where: {
      status: { in: ['COMPLETED', 'CANCELLED'] },
      OR: [
        { partnerSelfieUrl: { not: null } },
        { bookings: { some: { passengerSelfieUrl: { not: null } } } },
      ],
    },
    select: { id: true },
    take: Math.min(200, Number(limit) || 100),
  });
  for (const t of trips) {
    const out = await purgeForRouteTrip(t.id);
    files += out.files || 0;
  }
  return { rides: rows.length, routeTrips: trips.length, files };
}

const VIEWABLE = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];

async function assertCanView(user, ride, { admin = false } = {}) {
  if (!ride) throw bad('Ride not found', 404);
  if (admin) return true;
  const isPassenger = user.customer && ride.customerId === user.customer.id;
  const isPartner = user.driver && ride.driverId === user.driver.id;
  if (!isPassenger && !isPartner) throw bad('Forbidden', 403);
  if (!VIEWABLE.includes(ride.status)) throw bad('Selfies are only available during the trip', 409);
  return true;
}

async function streamToResponse(res, rideId, side, { user, admin = false } = {}) {
  const ride = await prisma.ride.findUnique({ where: { id: String(rideId) } });
  await assertCanView(user, ride, { admin });
  const which = String(side || '').toLowerCase();
  if (!['passenger', 'partner'].includes(which)) throw bad('side must be passenger or partner');
  const fileUrl = which === 'passenger' ? ride.passengerSelfieUrl : ride.partnerSelfieUrl;
  if (!fileUrl) throw bad('Selfie not available', 404);
  return pipeSelfie(res, fileUrl);
}

async function streamRouteTripSelfie(res, tripId, side, { user, bookingId } = {}) {
  const which = String(side || '').toLowerCase();
  if (!['passenger', 'partner'].includes(which)) throw bad('side must be passenger or partner');

  const trip = await prisma.routeTrip.findUnique({
    where: { id: String(tripId) },
    include: {
      bookings: bookingId
        ? { where: { id: String(bookingId) } }
        : user.customer
          ? { where: { customerId: user.customer.id }, take: 1 }
          : false,
    },
  });
  if (!trip) throw bad('Trip not found', 404);
  if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) {
    throw bad('Selfies are only available while the trip is open', 409);
  }

  const isPartner = user.driver && trip.driverId === user.driver.id;
  const booking = Array.isArray(trip.bookings) ? trip.bookings[0] : null;
  const isPassenger = user.customer && booking?.customerId === user.customer.id;
  if (!isPartner && !isPassenger) throw bad('Forbidden', 403);

  let fileUrl = null;
  if (which === 'partner') {
    fileUrl = trip.partnerSelfieUrl;
  } else {
    if (!booking) throw bad('Booking not found', 404);
    // Partner may view the boarding passenger’s selfie; passenger views own
    if (!isPartner && !isPassenger) throw bad('Forbidden', 403);
    fileUrl = booking.passengerSelfieUrl;
  }
  if (!fileUrl) throw bad('Selfie not available', 404);
  return pipeSelfie(res, fileUrl);
}

async function pipeSelfie(res, fileUrl) {
  const opened = await storage.openReadStream(fileUrl);
  if (!opened?.stream) throw bad('Selfie not available', 404);

  res.status(200);
  res.setHeader('Content-Type', opened.contentType || 'image/jpeg');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noimageindex');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');

  if (typeof opened.stream.pipe === 'function') {
    opened.stream.pipe(res);
    return;
  }
  const chunks = [];
  for await (const chunk of opened.stream) chunks.push(chunk);
  res.end(Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))));
}

module.exports = {
  isRequired,
  isRouteTripRequired,
  gate,
  routeGate,
  withGate,
  assertCanStart,
  assertRouteTripCanStart,
  assertRouteBookingCanBoard,
  submit,
  submitRouteTripPartner,
  submitRouteBookingPassenger,
  purgeForRide,
  purgeForRouteTrip,
  purgeEnded,
  streamToResponse,
  streamRouteTripSelfie,
  safetyCfg,
};
