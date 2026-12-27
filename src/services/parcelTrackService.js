/**
 * Parcel live tracking for sender + receiver (app users matched by phone).
 * Reuses Ride / RouteBooking — receivers get read-only ActiveRide-style access.
 */
const prisma = require('../config/db');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');

const ACTIVE_RIDE = ['IN_PROGRESS'];
const ACTIVE_BOOKING = ['BOARDED'];

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

function userPhone(user) {
  return normalizePhone(user?.phone);
}

/** True when this customer is the parcel receiver (not the booking sender). */
function isCityParcelReceiver(ride, user) {
  if (!ride || String(ride.type || '').toUpperCase() !== 'PARCEL') return false;
  if (user?.customer?.id && ride.customerId === user.customer.id) return false;
  const phone = userPhone(user);
  if (!phone) return false;
  return normalizePhone(ride.receiverPhone) === phone;
}

function isRouteParcelReceiver(booking, user) {
  if (!booking || String(booking.kind || '').toUpperCase() !== 'PARCEL') return false;
  if (user?.customer?.id && booking.customerId === user.customer.id) return false;
  const phone = userPhone(user);
  if (!phone) return false;
  return normalizePhone(booking.receiverPhone) === phone;
}

/** Strip sender OTP / payment internals for the receiver view. */
function presentCityForReceiver(ride) {
  if (!ride) return ride;
  const {
    startPin,
    otp,
    pin,
    customer,
    ...rest
  } = ride;
  return {
    ...rest,
    startPin: null,
    otp: null,
    receiverDropPin: ride.receiverDropPin || null,
    parcelPhotoUrls: ride.parcelPhotoUrls || [],
    parcelVideoUrl: ride.parcelVideoUrl || null,
    parcelRole: 'receiver',
    // Soft-hide sender identity — keep first name only if present
    senderName: customer?.user?.name || null,
    customer: customer?.user?.name
      ? { user: { name: customer.user.name } }
      : undefined,
  };
}

async function findReceiverUserIdByPhone(phoneRaw) {
  const phone = normalizePhone(phoneRaw);
  if (!phone) return null;
  const user = await prisma.user.findFirst({
    where: {
      role: 'CUSTOMER',
      OR: [
        { phone },
        { phone: { endsWith: phone } },
      ],
    },
    select: { id: true },
  });
  return user?.id || null;
}

/**
 * Active + recent city parcels addressed to this user as receiver.
 */
async function listIncomingCityParcels(user, { activeOnly = false } = {}) {
  const phone = userPhone(user);
  if (!phone || !user?.customer) return [];

  const rows = await prisma.ride.findMany({
    where: {
      type: 'PARCEL',
      receiverPhone: phone,
      // Receiver sees the parcel only after the partner picks it up.
      ...(activeOnly
        ? { status: { in: ACTIVE_RIDE } }
        : {
            OR: [
              { status: { in: ['IN_PROGRESS', 'COMPLETED'] } },
              { status: 'CANCELLED', startedAt: { not: null } },
            ],
          }),
      // Exclude own sends (sender already sees via /mine)
      NOT: { customerId: user.customer.id },
    },
    include: {
      ...RIDE_PUBLIC_INCLUDE,
      rating: true,
      locations: { orderBy: { recordedAt: 'desc' }, take: 1 },
    },
    orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    take: activeOnly ? 5 : 40,
  });
  const rideService = require('./rideService');
  return Promise.all(
    rows.map(async (r) => {
      if (ACTIVE_RIDE.includes(r.status)) {
        r.receiverDropPin = await rideService.ensureReceiverDropPin(r);
      }
      return presentCityForReceiver(r);
    })
  );
}

/**
 * Active + recent route / shared-seat parcels for this receiver phone.
 */
async function listIncomingRouteParcels(user, { activeOnly = false } = {}) {
  const phone = userPhone(user);
  if (!phone || !user?.customer) return [];

  const rows = await prisma.routeBooking.findMany({
    where: {
      kind: 'PARCEL',
      receiverPhone: phone,
      ...(activeOnly
        ? { status: { in: ACTIVE_BOOKING } }
        : {
            OR: [
              { status: { in: ['BOARDED', 'COMPLETED'] } },
              { status: { in: ['CANCELLED', 'NO_SHOW'] }, boardedAt: { not: null } },
            ],
          }),
      NOT: { customerId: user.customer.id },
      source: { in: ['APP', 'CORRIDOR'] },
    },
    orderBy: { createdAt: 'desc' },
    take: activeOnly ? 5 : 40,
    include: {
      trip: {
        include: {
          stops: { orderBy: { seq: 'asc' } },
          vehicle: { include: { category: true } },
          driver: { include: { user: { select: { name: true, phone: true } } } },
        },
      },
    },
  });

  return rows.map((b) => {
    const from = b.trip.stops[b.fromSeq];
    const to = b.trip.stops[b.toSeq];
    const tripStatus = String(b.trip.status || '').toUpperCase();
    const bookStatus = String(b.status || '').toUpperCase();
    let status = 'ASSIGNED';
    if (bookStatus === 'COMPLETED' || tripStatus === 'COMPLETED') status = 'COMPLETED';
    else if (bookStatus === 'CANCELLED') status = 'CANCELLED';
    else if (bookStatus === 'BOARDED') status = 'IN_PROGRESS';
    else if (tripStatus === 'RUNNING') status = 'DRIVER_ARRIVING';

    return {
      id: b.id,
      bookingId: b.id,
      liveKind: 'routeBooking',
      parcelRole: 'receiver',
      kind: 'PARCEL',
      type: 'PARCEL',
      status: bookStatus === 'COMPLETED' || bookStatus === 'CANCELLED' ? bookStatus : status,
      bookingStatus: bookStatus,
      rideNumber: b.code,
      code: b.code,
      fare: b.fare,
      estimatedFare: b.fare,
      finalFare: bookStatus === 'COMPLETED' ? b.fare : null,
      paymentMethod: b.paymentMethod,
      paymentStatus: b.paymentStatus,
      parcelDesc: b.parcelDesc,
      parcelWeightKg: b.parcelWeightKg,
      parcelPhotoUrls: b.parcelPhotoUrls || [],
      parcelVideoUrl: b.parcelVideoUrl || null,
      receiverName: b.receiverName,
      receiverPhone: b.receiverPhone,
      receiverCode: ['CONFIRMED', 'BOARDED'].includes(bookStatus) ? b.receiverCode : null,
      pickupAddress: from?.name || from?.city || '',
      dropAddress: to?.name || to?.city || '',
      pickupLat: from?.lat,
      pickupLng: from?.lng,
      dropLat: to?.lat,
      dropLng: to?.lng,
      from,
      to,
      category: b.trip.vehicle?.category?.name || 'Parcel',
      categorySlug: b.trip.vehicle?.category?.slug || null,
      tripNumber: b.trip.tripNumber,
      tripStatus,
      routeTripId: b.tripId,
      driver: b.trip.driver?.user
        ? {
            name: b.trip.driver.user.name,
            phone: bookStatus === 'BOARDED' || tripStatus === 'RUNNING' ? b.trip.driver.user.phone : null,
            rating: 4.8,
          }
        : null,
      vehicle: {
        model: [b.trip.vehicle?.make, b.trip.vehicle?.model].filter(Boolean).join(' ') || b.trip.vehicle?.category?.name,
        plateNumber: bookStatus === 'BOARDED' || tripStatus === 'RUNNING' ? b.trip.vehicle?.plateNumber : null,
        category: b.trip.vehicle?.category?.name,
        categorySlug: b.trip.vehicle?.category?.slug,
      },
      partnerLat: b.trip.currentLat,
      partnerLng: b.trip.currentLng,
      locations:
        b.trip.currentLat != null
          ? [{ lat: b.trip.currentLat, lng: b.trip.currentLng }]
          : [],
      createdAt: b.createdAt,
      boardedAt: b.boardedAt,
      completedAt: b.completedAt,
      cancelledAt: b.cancelledAt,
    };
  });
}

async function listIncomingActive(user) {
  const [city, route] = await Promise.all([
    listIncomingCityParcels(user, { activeOnly: true }),
    listIncomingRouteParcels(user, { activeOnly: true }),
  ]);
  return { city, route };
}

module.exports = {
  normalizePhone,
  userPhone,
  isCityParcelReceiver,
  isRouteParcelReceiver,
  presentCityForReceiver,
  findReceiverUserIdByPhone,
  listIncomingCityParcels,
  listIncomingRouteParcels,
  listIncomingActive,
  ACTIVE_RIDE,
  ACTIVE_BOOKING,
};
