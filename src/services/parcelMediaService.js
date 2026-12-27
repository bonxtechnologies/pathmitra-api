/**
 * Parcel photos (1–4) + one short video. Stored as opaque refs on Ride / RouteBooking.
 * Partner payloads must strip these — sender, receiver, and admin may view.
 */
const prisma = require('../config/db');
const storage = require('./storageService');
const parcelTrackService = require('./parcelTrackService');
const { appError } = require('../lib/i18n');

const PHOTO_MIN = 1;
const PHOTO_MAX = 4;

function photoList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((u) => String(u || '').trim()).filter(Boolean).slice(0, PHOTO_MAX);
}

function assertOwnedMedia(userId, photos, videoUrl) {
  if (!userId) throw appError('UNAUTHORIZED', 401, null, 'Sign in to upload');
  if (photos.length < PHOTO_MIN) {
    throw appError('PARCEL_PHOTO_REQUIRED', 400, null, 'Add at least one parcel photo');
  }
  if (photos.length > PHOTO_MAX) {
    throw appError('PARCEL_PHOTO_LIMIT', 400, { max: PHOTO_MAX }, 'You can add up to 4 parcel photos');
  }
  const video = String(videoUrl || '').trim();
  if (!video) {
    throw appError('PARCEL_VIDEO_REQUIRED', 400, null, 'Add a parcel video of up to 15 seconds');
  }
  for (const url of [...photos, video]) {
    if (!storage.isOwnedReference(url, { purpose: 'PARCEL_MEDIA', ownerId: userId })) {
      throw appError('PARCEL_MEDIA_INVALID', 400, null, 'Upload the parcel photos and video again');
    }
  }
  return { photos, videoUrl: video };
}

function parseIncomingMedia(payload, userId) {
  const photos = photoList(payload?.parcelPhotoUrls);
  const videoUrl = String(payload?.parcelVideoUrl || '').trim();
  return assertOwnedMedia(userId, photos, videoUrl);
}

function mediaOnRecord(row) {
  return {
    photos: photoList(row?.parcelPhotoUrls),
    videoUrl: String(row?.parcelVideoUrl || '').trim() || null,
  };
}

function fileBelongs(row, fileUrl) {
  const want = String(fileUrl || '').trim();
  if (!want) return false;
  const { photos, videoUrl } = mediaOnRecord(row);
  return photos.includes(want) || videoUrl === want;
}

async function signIfAllowed(fileUrl) {
  return storage.signViewUrl(fileUrl);
}

async function viewCityMedia(user, rideId, fileUrl) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      type: true,
      customerId: true,
      receiverPhone: true,
      parcelPhotoUrls: true,
      parcelVideoUrl: true,
      status: true,
      startedAt: true,
      customer: { select: { userId: true } },
    },
  });
  if (!ride || String(ride.type).toUpperCase() !== 'PARCEL') {
    throw appError('NOT_FOUND', 404, null, 'Parcel not found');
  }
  const isSender = user?.customer?.id && ride.customerId === user.customer.id;
  const isReceiver = parcelTrackService.isCityParcelReceiver(ride, user);
  if (!isSender && !isReceiver) throw appError('FORBIDDEN', 403, null, 'Forbidden');
  if (isReceiver && !isSender) {
    const s = String(ride.status || '').toUpperCase();
    if (s !== 'IN_PROGRESS' && s !== 'COMPLETED' && !(s === 'CANCELLED' && ride.startedAt)) {
      throw appError('FORBIDDEN', 403, null, 'Forbidden');
    }
  }
  if (!fileBelongs(ride, fileUrl)) throw appError('FORBIDDEN', 403, null, 'Forbidden');
  return { url: await signIfAllowed(fileUrl), expiresIn: 300 };
}

async function viewRouteMedia(user, bookingId, fileUrl) {
  const booking = await prisma.routeBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      kind: true,
      customerId: true,
      receiverPhone: true,
      parcelPhotoUrls: true,
      parcelVideoUrl: true,
      status: true,
      boardedAt: true,
    },
  });
  if (!booking || String(booking.kind).toUpperCase() !== 'PARCEL') {
    throw appError('NOT_FOUND', 404, null, 'Parcel not found');
  }
  const isSender = user?.customer?.id && booking.customerId === user.customer.id;
  const isReceiver = parcelTrackService.isRouteParcelReceiver(booking, user);
  if (!isSender && !isReceiver) throw appError('FORBIDDEN', 403, null, 'Forbidden');
  if (isReceiver && !isSender) {
    const s = String(booking.status || '').toUpperCase();
    if (s !== 'BOARDED' && s !== 'COMPLETED' && !(s === 'CANCELLED' && booking.boardedAt)) {
      throw appError('FORBIDDEN', 403, null, 'Forbidden');
    }
  }
  if (!fileBelongs(booking, fileUrl)) throw appError('FORBIDDEN', 403, null, 'Forbidden');
  return { url: await signIfAllowed(fileUrl), expiresIn: 300 };
}

function stripPartnerParcel(ride) {
  if (!ride || typeof ride !== 'object') return ride;
  if (String(ride.type || '').toUpperCase() !== 'PARCEL') return ride;
  const {
    parcelDesc,
    parcelPhotoUrls,
    parcelVideoUrl,
    receiverName,
    dropLandmark,
    receiverDropPin,
    ...rest
  } = ride;
  return {
    ...rest,
    parcelDesc: undefined,
    parcelPhotoUrls: undefined,
    parcelVideoUrl: undefined,
    receiverName: undefined,
    dropLandmark: undefined,
    receiverDropPin: undefined,
  };
}

function stripOfferParcel(ride) {
  if (!ride || typeof ride !== 'object') return ride;
  if (String(ride.type || '').toUpperCase() !== 'PARCEL') return ride;
  return {
    ...stripPartnerParcel(ride),
    receiverPhone: undefined,
  };
}

async function mediaStillUsed(fileUrl, { rideId, bookingId } = {}) {
  const url = String(fileUrl || '').trim();
  if (!url) return false;
  const ride = await prisma.ride.findFirst({
    where: {
      type: 'PARCEL',
      status: { not: 'CANCELLED' },
      ...(rideId ? { id: { not: rideId } } : {}),
      OR: [{ parcelPhotoUrls: { has: url } }, { parcelVideoUrl: url }],
    },
    select: { id: true },
  });
  if (ride) return true;
  const booking = await prisma.routeBooking.findFirst({
    where: {
      kind: 'PARCEL',
      status: { notIn: ['CANCELLED', 'NO_SHOW'] },
      ...(bookingId ? { id: { not: bookingId } } : {}),
      OR: [{ parcelPhotoUrls: { has: url } }, { parcelVideoUrl: url }],
    },
    select: { id: true },
  });
  return Boolean(booking);
}

async function deleteUnused(urls, ids) {
  for (const url of urls) {
    if (await mediaStillUsed(url, ids)) continue;
    await storage.deleteFile(url);
  }
}

/** Drop photos/video when a door parcel is cancelled or no-show before pickup. */
async function purgeUnpickedCityRide(rideId) {
  if (!rideId) return;
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      type: true,
      status: true,
      startedAt: true,
      cancelReason: true,
      parcelPhotoUrls: true,
      parcelVideoUrl: true,
    },
  });
  if (!ride || String(ride.type).toUpperCase() !== 'PARCEL') return;
  if (ride.startedAt) return;
  if (String(ride.cancelReason || '') === 'Rebook with higher fare') return;
  if (!['CANCELLED', 'NO_SHOW'].includes(String(ride.status || '').toUpperCase())) return;
  const { photos, videoUrl } = mediaOnRecord(ride);
  const urls = [...photos, videoUrl].filter(Boolean);
  if (!urls.length) return;
  await deleteUnused(urls, { rideId: ride.id });
  await prisma.ride.update({
    where: { id: ride.id },
    data: { parcelPhotoUrls: [], parcelVideoUrl: null },
  });
}

/** Drop photos/video when a bus parcel is cancelled or no-show before pickup. */
async function purgeUnpickedRouteBooking(bookingId) {
  if (!bookingId) return;
  const booking = await prisma.routeBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      kind: true,
      status: true,
      boardedAt: true,
      parcelPhotoUrls: true,
      parcelVideoUrl: true,
    },
  });
  if (!booking || String(booking.kind).toUpperCase() !== 'PARCEL') return;
  if (booking.boardedAt) return;
  if (!['CANCELLED', 'NO_SHOW'].includes(String(booking.status || '').toUpperCase())) return;
  const { photos, videoUrl } = mediaOnRecord(booking);
  const urls = [...photos, videoUrl].filter(Boolean);
  if (!urls.length) return;
  await deleteUnused(urls, { bookingId: booking.id });
  await prisma.routeBooking.update({
    where: { id: booking.id },
    data: { parcelPhotoUrls: [], parcelVideoUrl: null },
  });
}

module.exports = {
  PHOTO_MIN,
  PHOTO_MAX,
  photoList,
  parseIncomingMedia,
  mediaOnRecord,
  viewCityMedia,
  viewRouteMedia,
  stripPartnerParcel,
  stripOfferParcel,
  purgeUnpickedCityRide,
  purgeUnpickedRouteBooking,
};
