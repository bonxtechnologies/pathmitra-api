/**
 * Secure parcel track share links.
 * - Opaque token (32 bytes base64url); only SHA-256 stored
 * - Read-only public snapshot; coarse partner location
 * - Auto-expire + revoke; no OTP / payment / chat
 */
const crypto = require('crypto');
const prisma = require('../config/db');
const config = require('../config');
const locationStore = require('./locationStore');
const parcelTrackService = require('./parcelTrackService');
const storage = require('./storageService');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

const ACTIVE_CITY = new Set(['IN_PROGRESS']);
const ACTIVE_BOOK = new Set(['BOARDED']);

function shareBase() {
  return String(config.parcelTrack?.shareBaseUrl || 'https://pathmitraindia.com/p')
    .replace(/^https:\/\/(?:www\.)?pathmitra\.in/i, 'https://pathmitraindia.com')
    .replace(/\/$/, '');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function mintToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function coarseCoord(lat, lng) {
  const d = Math.max(2, Math.min(5, Number(config.parcelTrack?.coarseDecimals) || 3));
  const f = 10 ** d;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    lat: Math.round(lat * f) / f,
    lng: Math.round(lng * f) / f,
  };
}

function placeHint(address, parts = 2) {
  const s = String(address || '').trim();
  if (!s) return null;
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, parts)
    .join(', ');
}

function maskPlate(plate) {
  const p = String(plate || '').replace(/\s/g, '');
  if (p.length < 4) return null;
  return `••••${p.slice(-4)}`;
}

function maxAgeMs() {
  return Math.max(1, Number(config.parcelTrack?.maxAgeHours) || 48) * 3600 * 1000;
}

function afterCompleteMs() {
  return Math.max(0, Number(config.parcelTrack?.afterCompleteHours) || 2) * 3600 * 1000;
}

function publicUrls(token) {
  const path = `${shareBase()}/${encodeURIComponent(token)}`;
  return {
    url: path,
    deepLink: `pathmitra://p/${encodeURIComponent(token)}`,
  };
}

async function assertSenderOwnsCityRide(user, rideId) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      type: true,
      status: true,
      customerId: true,
      receiverPhone: true,
      completedAt: true,
      cancelledAt: true,
    },
  });
  if (!ride || String(ride.type).toUpperCase() !== 'PARCEL') throw bad('Parcel not found', 404);
  if (!user?.customer?.id || ride.customerId !== user.customer.id) throw bad('Forbidden', 403);
  if (ride.status === 'CANCELLED') throw bad('This parcel was cancelled', 409);
  return ride;
}

async function assertSenderOwnsRouteBooking(user, bookingId) {
  const booking = await prisma.routeBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      kind: true,
      status: true,
      customerId: true,
      receiverPhone: true,
      completedAt: true,
      cancelledAt: true,
    },
  });
  if (!booking || String(booking.kind).toUpperCase() !== 'PARCEL') throw bad('Parcel not found', 404);
  if (!user?.customer?.id || booking.customerId !== user.customer.id) throw bad('Forbidden', 403);
  if (booking.status === 'CANCELLED') throw bad('This parcel was cancelled', 409);
  return booking;
}

function expiresFor(status, completedAt) {
  const fromNow = new Date(Date.now() + maxAgeMs());
  if (String(status).toUpperCase() === 'COMPLETED' && completedAt) {
    const grace = new Date(new Date(completedAt).getTime() + afterCompleteMs());
    return grace < fromNow ? grace : fromNow;
  }
  return fromNow;
}

/**
 * Create (or rotate) a track link for a city parcel. Returns raw token once.
 */
async function createForCityRide(user, rideId) {
  const ride = await assertSenderOwnsCityRide(user, rideId);
  const s = String(ride.status || '').toUpperCase();
  if (s !== 'IN_PROGRESS' && s !== 'COMPLETED') {
    throw Object.assign(new Error('Pick up the parcel first'), { status: 409, code: 'PARCEL_NOT_BOARDED' });
  }
  const token = mintToken();
  const tokenHash = hashToken(token);
  const expiresAt = expiresFor(ride.status, ride.completedAt);

  await prisma.parcelTrackLink.updateMany({
    where: { rideId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  const row = await prisma.parcelTrackLink.create({
    data: {
      tokenHash,
      tokenPrefix: token.slice(0, 8),
      rideId: ride.id,
      createdById: user.id,
      receiverPhone: parcelTrackService.normalizePhone(ride.receiverPhone),
      expiresAt,
    },
  });

  return {
    id: row.id,
    token,
    expiresAt: row.expiresAt,
    ...publicUrls(token),
  };
}

async function createForRouteBooking(user, bookingId) {
  const booking = await assertSenderOwnsRouteBooking(user, bookingId);
  const s = String(booking.status || '').toUpperCase();
  if (s !== 'BOARDED' && s !== 'COMPLETED') {
    throw Object.assign(new Error('Pick up the parcel first'), { status: 409, code: 'PARCEL_NOT_BOARDED' });
  }
  const token = mintToken();
  const tokenHash = hashToken(token);
  const expiresAt = expiresFor(booking.status, booking.completedAt);

  await prisma.parcelTrackLink.updateMany({
    where: { routeBookingId: booking.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  const row = await prisma.parcelTrackLink.create({
    data: {
      tokenHash,
      tokenPrefix: token.slice(0, 8),
      routeBookingId: booking.id,
      createdById: user.id,
      receiverPhone: parcelTrackService.normalizePhone(booking.receiverPhone),
      expiresAt,
    },
  });

  return {
    id: row.id,
    token,
    expiresAt: row.expiresAt,
    ...publicUrls(token),
  };
}

async function revokeForCityRide(user, rideId) {
  await assertSenderOwnsCityRide(user, rideId);
  await prisma.parcelTrackLink.updateMany({
    where: { rideId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return { revoked: true };
}

async function revokeForRouteBooking(user, bookingId) {
  await assertSenderOwnsRouteBooking(user, bookingId);
  await prisma.parcelTrackLink.updateMany({
    where: { routeBookingId: bookingId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return { revoked: true };
}

/** Cancelled → immediate revoke. Completed → shorten TTL to afterCompleteHours. */
async function onCityRideEnded(rideId, { status, completedAt } = {}) {
  if (!rideId) return;
  const s = String(status || '').toUpperCase();
  if (s === 'CANCELLED') {
    await prisma.parcelTrackLink.updateMany({
      where: { rideId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    require('./parcelMediaService')
      .purgeUnpickedCityRide(rideId)
      .catch((e) => console.warn('[parcel-media] city purge', e.message));
    return;
  }
  if (s === 'COMPLETED') {
    const until = new Date((completedAt ? new Date(completedAt).getTime() : Date.now()) + afterCompleteMs());
    await prisma.parcelTrackLink.updateMany({
      where: { rideId, revokedAt: null },
      data: { expiresAt: until },
    });
  }
}

async function onRouteBookingEnded(routeBookingId, { status, completedAt } = {}) {
  if (!routeBookingId) return;
  const s = String(status || '').toUpperCase();
  if (s === 'CANCELLED' || s === 'NO_SHOW') {
    await prisma.parcelTrackLink.updateMany({
      where: { routeBookingId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    require('./parcelMediaService')
      .purgeUnpickedRouteBooking(routeBookingId)
      .catch((e) => console.warn('[parcel-media] route purge', e.message));
    return;
  }
  if (s === 'COMPLETED') {
    const until = new Date((completedAt ? new Date(completedAt).getTime() : Date.now()) + afterCompleteMs());
    await prisma.parcelTrackLink.updateMany({
      where: { routeBookingId, revokedAt: null },
      data: { expiresAt: until },
    });
  }
}

async function loadValidLink(token) {
  const raw = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(raw)) throw bad('Invalid link', 404);
  const row = await prisma.parcelTrackLink.findUnique({
    where: { tokenHash: hashToken(raw) },
  });
  if (!row || row.revokedAt) throw bad('Link expired or revoked', 404);
  if (row.expiresAt.getTime() < Date.now()) throw bad('Link expired', 404);

  // Touch access (best-effort, don't block response)
  prisma.parcelTrackLink
    .update({
      where: { id: row.id },
      data: { lastAccessAt: new Date(), accessCount: { increment: 1 } },
    })
    .catch(() => {});

  return row;
}

function statusLabel(status, kind) {
  const s = String(status || '').toUpperCase();
  if (s === 'COMPLETED') return 'Delivered';
  if (s === 'CANCELLED') return 'Cancelled';
  if (s === 'IN_PROGRESS' || s === 'BOARDED') return 'On the way';
  if (s === 'ARRIVED') return 'Partner at pickup';
  if (s === 'DRIVER_ARRIVING' || s === 'ASSIGNED' || s === 'CONFIRMED') {
    return kind === 'ROUTE' ? 'Booked — waiting for pickup' : 'Partner assigned';
  }
  if (s === 'SEARCHING' || s === 'REQUESTED') return 'Finding a partner';
  return 'In progress';
}

/** Normalize category → bike | scooter | auto | erick | car | bus | parcel */
function vehicleKindFromCategory(category) {
  const raw = String(category?.slug || category?.name || category || '')
    .toLowerCase()
    .trim();
  if (!raw) return 'parcel';
  if (raw === 'bike' || raw.includes('bike') || raw.includes('moto')) return 'bike';
  if (raw === 'scooter' || raw.includes('scooter') || raw.includes('activa')) return 'scooter';
  if (raw === 'auto' || raw.includes('auto') || raw.includes('3-wheel')) return 'auto';
  if (raw.includes('erick') || raw.includes('e-rick') || raw.includes('e rick')) return 'erick';
  if (raw === 'bus' || /(^|[^a-z])bus([^a-z]|$)/.test(raw)) return 'bus';
  if (raw.includes('taxi') || raw.includes('cab') || raw.includes('car') || raw.includes('sedan') || raw.includes('suv')) {
    return 'car';
  }
  if (raw.includes('parcel') || raw.includes('delivery')) return 'parcel';
  return 'parcel';
}

async function signedParcelMedia(row) {
  const photos = Array.isArray(row?.parcelPhotoUrls) ? row.parcelPhotoUrls.filter(Boolean) : [];
  const videoRef = String(row?.parcelVideoUrl || '').trim();
  const photoUrls = [];
  for (const ref of photos.slice(0, 4)) {
    try {
      const url = await storage.signViewUrl(ref);
      if (url) photoUrls.push(url);
    } catch {
      /* skip a broken ref */
    }
  }
  let videoUrl = null;
  if (videoRef) {
    try {
      videoUrl = await storage.signViewUrl(videoRef);
    } catch {
      videoUrl = null;
    }
  }
  return { photoUrls, videoUrl };
}

async function snapshotFromLink(row) {
  if (row.rideId) {
    const ride = await prisma.ride.findUnique({
      where: { id: row.rideId },
      include: {
        category: true,
        vehicle: true,
        driver: { include: { user: { select: { name: true } } } },
      },
    });
    if (!ride) throw bad('Parcel not found', 404);
    if (ride.status === 'CANCELLED') throw bad('This parcel was cancelled', 404);
    if (!['IN_PROGRESS', 'COMPLETED'].includes(String(ride.status || '').toUpperCase())) {
      throw bad('Pick up the parcel first', 409);
    }

    // Auto-soft-expire completed past grace
    if (ride.status === 'COMPLETED' && ride.completedAt) {
      const until = new Date(ride.completedAt.getTime() + afterCompleteMs());
      if (until.getTime() < Date.now()) throw bad('Link expired', 404);
    }

    let partner = null;
    if (ACTIVE_CITY.has(ride.status)) {
      const live = await locationStore.getRideLocation(ride.id);
      if (live?.lat != null && live?.lng != null) {
        partner = coarseCoord(Number(live.lat), Number(live.lng));
      } else if (ride.driverId) {
        const d = await prisma.driver.findUnique({
          where: { id: ride.driverId },
          select: { currentLat: true, currentLng: true },
        });
        if (d?.currentLat != null) partner = coarseCoord(Number(d.currentLat), Number(d.currentLng));
      }
    }

    const media = await signedParcelMedia(ride);
    const rideService = require('./rideService');
    const dropPin =
      ride.status === 'COMPLETED'
        ? null
        : await rideService.ensureReceiverDropPin(ride);

    return {
      kind: 'CITY',
      rideId: ride.id,
      routeBookingId: null,
      status: ride.status,
      statusLabel: statusLabel(ride.status, 'CITY'),
      rideNumber: ride.rideNumber,
      etaMin: Number.isFinite(Number(ride.durationMin)) && ride.status === 'IN_PROGRESS'
        ? Math.max(1, Math.round(Number(ride.durationMin) * 0.5))
        : null,
      pickupHint: placeHint(ride.pickupAddress, 1),
      dropHint: placeHint(ride.dropAddress, 1),
      dropLandmark: ride.dropLandmark ? String(ride.dropLandmark).slice(0, 48) : null,
      parcelDesc: ride.parcelDesc ? String(ride.parcelDesc).slice(0, 80) : null,
      parcelWeightKg: ride.parcelWeightKg != null ? Number(ride.parcelWeightKg) : null,
      receiverName: ride.receiverName ? String(ride.receiverName).slice(0, 60) : null,
      handoverCode: dropPin,
      photoUrls: media.photoUrls,
      videoUrl: media.videoUrl,
      vehicleHint: ride.category?.name || ride.vehicle?.category?.name || 'Parcel',
      vehicleKind: vehicleKindFromCategory(ride.category || ride.vehicle?.category),
      vehicleModel: ride.vehicle?.model ? String(ride.vehicle.model).slice(0, 40) : null,
      plateHint: maskPlate(ride.vehicle?.plateNumber),
      partnerName: ride.driver?.user?.name
        ? String(ride.driver.user.name).split(/\s+/)[0]
        : null,
      partner,
      live: ACTIVE_CITY.has(ride.status),
      delivered: ride.status === 'COMPLETED',
      expiresAt: row.expiresAt,
      verifyHint: row.receiverPhone
        ? `Last 4 of receiver mobile: ••••${row.receiverPhone.slice(-4)}`
        : null,
    };
  }

  if (row.routeBookingId) {
    const booking = await prisma.routeBooking.findUnique({
      where: { id: row.routeBookingId },
      include: {
        trip: {
          include: {
            stops: { orderBy: { seq: 'asc' } },
            vehicle: { include: { category: true } },
            driver: { include: { user: { select: { name: true } } } },
          },
        },
      },
    });
    if (!booking) throw bad('Parcel not found', 404);
    if (booking.status === 'CANCELLED') throw bad('This parcel was cancelled', 404);
    if (!['BOARDED', 'COMPLETED'].includes(String(booking.status || '').toUpperCase())) {
      throw bad('Pick up the parcel first', 409);
    }
    if (booking.status === 'COMPLETED' && booking.completedAt) {
      const until = new Date(booking.completedAt.getTime() + afterCompleteMs());
      if (until.getTime() < Date.now()) throw bad('Link expired', 404);
    }

    const from = booking.trip.stops[booking.fromSeq];
    const to = booking.trip.stops[booking.toSeq];
    let mappedStatus = booking.status;
    if (booking.status === 'BOARDED') mappedStatus = 'IN_PROGRESS';
    else if (booking.status === 'CONFIRMED' && booking.trip.status === 'RUNNING') mappedStatus = 'DRIVER_ARRIVING';

    let partner = null;
    if (ACTIVE_BOOK.has(booking.status) && booking.trip.status === 'RUNNING') {
      partner = coarseCoord(Number(booking.trip.currentLat), Number(booking.trip.currentLng));
    }

    const media = await signedParcelMedia(booking);

    return {
      kind: 'ROUTE',
      rideId: null,
      routeBookingId: booking.id,
      status: mappedStatus,
      bookingStatus: booking.status,
      statusLabel: statusLabel(mappedStatus, 'ROUTE'),
      rideNumber: booking.code,
      etaMin: null,
      pickupHint: from?.name || from?.city || null,
      dropHint: to?.name || to?.city || null,
      dropLandmark: null,
      parcelDesc: booking.parcelDesc ? String(booking.parcelDesc).slice(0, 80) : null,
      parcelWeightKg: booking.parcelWeightKg != null ? Number(booking.parcelWeightKg) : null,
      receiverName: booking.receiverName ? String(booking.receiverName).slice(0, 60) : null,
      handoverCode:
        booking.status === 'COMPLETED' ? null : booking.receiverCode || null,
      photoUrls: media.photoUrls,
      videoUrl: media.videoUrl,
      vehicleHint: booking.trip.vehicle?.category?.name || 'Parcel',
      vehicleKind: vehicleKindFromCategory(booking.trip.vehicle?.category),
      vehicleModel: booking.trip.vehicle?.model
        ? String(booking.trip.vehicle.model).slice(0, 40)
        : null,
      plateHint: maskPlate(booking.trip.vehicle?.plateNumber),
      partnerName: booking.trip.driver?.user?.name
        ? String(booking.trip.driver.user.name).split(/\s+/)[0]
        : null,
      partner,
      live: ACTIVE_BOOK.has(booking.status) && booking.trip.status === 'RUNNING',
      delivered: booking.status === 'COMPLETED',
      expiresAt: row.expiresAt,
      verifyHint: row.receiverPhone
        ? `Last 4 of receiver mobile: ••••${row.receiverPhone.slice(-4)}`
        : null,
    };
  }

  throw bad('Link invalid', 404);
}

/**
 * Optional step-up: last 4 of receiver phone unlocks slightly fresher coords (still coarse).
 * Wrong code → still return snapshot, but partner pin omitted (or keep coarse).
 * We require match to return partner at all when `requireVerify` is true.
 */
function verifyReceiver(row, last4) {
  if (!row.receiverPhone) return true;
  const want = String(row.receiverPhone).slice(-4);
  const got = String(last4 || '').replace(/\D/g, '').slice(-4);
  return got.length === 4 && got === want;
}

async function publicSnapshot(token, { last4 } = {}) {
  const row = await loadValidLink(token);
  const snap = await snapshotFromLink(row);
  const verified = verifyReceiver(row, last4);
  // Without verify, still show coarse pin (link is the secret). Verify reserved for future tighter modes.
  return {
    ...snap,
    verified,
    // Never leak phones / OTP / fare / sender
  };
}

async function publicLive(token, { last4 } = {}) {
  const row = await loadValidLink(token);
  const snap = await snapshotFromLink(row);
  if (!snap.live) {
    return { live: false, partner: null, status: snap.status, statusLabel: snap.statusLabel, delivered: snap.delivered };
  }
  // last4 optional; if provided and wrong, withhold pin
  if (last4 != null && last4 !== '' && !verifyReceiver(row, last4)) {
    throw bad('Receiver mobile check failed', 403);
  }
  return {
    live: true,
    partner: snap.partner,
    status: snap.status,
    statusLabel: snap.statusLabel,
    delivered: snap.delivered,
    etaMin: snap.etaMin,
  };
}

module.exports = {
  createForCityRide,
  createForRouteBooking,
  revokeForCityRide,
  revokeForRouteBooking,
  onCityRideEnded,
  onRouteBookingEnded,
  publicSnapshot,
  publicLive,
  shareBase,
  publicUrls,
};
