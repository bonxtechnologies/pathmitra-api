/**
 * Partner location ingest — adaptive throttle + hot store + sampled DB.
 * Postgres Driver presence is soft-updated at most every DRIVER_PRESENCE_MS (multi-instance via Redis NX).
 */

const prisma = require('../config/db');
const redis = require('../config/redis');
const locationStore = require('./locationStore');
const partnerPresence = require('./partnerPresence');
const config = require('../config');
const notificationService = require('./notificationService');
const routeService = require('./routeService');
const {
  adaptivePingSeconds,
  haversineKm,
  LOCATION_DB_SAMPLE_MS,
  LOCATION_HOT_MIN_MS,
} = require('../lib/geo');

const lastHotWrite = new Map();
const lastDbSample = new Map();
const lastLegOrigin = new Map(); // rideId -> { lat, lng, polyline }
const LEG_POLY_REFRESH_M = 40;
const vehicleCache = new Map(); // driverId -> { categoryId, categoryName, at }

const VEHICLE_CACHE_MS = 5 * 60_000;
const DRIVER_PRESENCE_MS = config.driverPresenceMs || 30_000;

async function resolveVehicle(driverId) {
  const cached = vehicleCache.get(driverId);
  if (cached && Date.now() - cached.at < VEHICLE_CACHE_MS) {
    return cached;
  }
  const vehicle = await prisma.vehicle.findFirst({
    where: { driverId, isActive: true },
    include: { category: true },
  });
  const row = {
    categoryId: vehicle?.categoryId || null,
    categoryName: vehicle?.category?.name || null,
    at: Date.now(),
  };
  vehicleCache.set(driverId, row);
  return row;
}

async function softUpdatePresence(driverId, lat, lng) {
  const key = `presence:${driverId}`;
  const acquired = await redis.setNx(key, '1', Math.ceil(DRIVER_PRESENCE_MS / 1000));
  if (!acquired) return false;

  await prisma.driver.update({
    where: { id: driverId },
    data: { currentLat: lat, currentLng: lng, lastLocationAt: new Date() },
  });
  return true;
}

const TRACKED_STATUSES = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
const rideOwnerCache = new Map(); // `${rideId}:${driverId}` -> { ok, at }

/** A partner may only publish to a ride they are assigned to and that is still live */
async function ownsActiveRide(driverId, rideId) {
  const key = `${rideId}:${driverId}`;
  const hit = rideOwnerCache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.ok;
  const ride = await prisma.ride.findUnique({ where: { id: String(rideId) }, select: { driverId: true, status: true } });
  const ok = Boolean(ride && ride.driverId === driverId && TRACKED_STATUSES.includes(ride.status));
  rideOwnerCache.set(key, { ok, at: Date.now() });
  if (rideOwnerCache.size > 5000) rideOwnerCache.clear();
  return ok;
}

async function ingestPartnerLocation(driver, { lat, lng, heading, speed, rideId: claimedRideId }, io) {
  lat = Number(lat);
  lng = Number(lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw Object.assign(new Error('Valid lat and lng are required'), { status: 400 });
  }
  const rideId = claimedRideId && (await ownsActiveRide(driver.id, claimedRideId)) ? claimedRideId : null;
  const now = Date.now();
  const last = lastHotWrite.get(driver.id) || 0;
  if (now - last < LOCATION_HOT_MIN_MS) {
    return {
      skipped: true,
      reason: 'throttled',
      nextPingSec: adaptivePingSeconds({
        isOnline: driver.isOnline,
        onTrip: Boolean(rideId),
        speedMps: speed || 0,
      }),
    };
  }
  lastHotWrite.set(driver.id, now);

  const vehicle = await resolveVehicle(driver.id);

  // Only online, approved partners appear on the passenger "nearby" map
  let record = null;
  if (driver.isOnline && driver.kycStatus === 'APPROVED') {
    const upserted = await locationStore.upsertPartnerLocation({
      driverId: driver.id,
      userId: driver.userId,
      lat,
      lng,
      categoryId: vehicle.categoryId,
      categoryName: vehicle.categoryName,
      heading,
      speed,
      city: driver.city,
    });
    record = upserted.record;
    // Presence fan-out only on enter / cell change / category change — not every GPS tick
    partnerPresence.broadcastAfterUpsert(upserted, io);
  }

  // Presence in Postgres at most ~30s — hot path stays Redis/memory
  await softUpdatePresence(driver.id, lat, lng);

  if (rideId) {
    const prevLive = await locationStore.getRideLocation(rideId);
    await locationStore.setRideLocation(rideId, {
      rideId,
      driverId: driver.id,
      lat,
      lng,
      heading,
      speed,
      legPolyline: prevLive?.legPolyline || null,
      legTo: prevLive?.legTo || null,
      legFromLat: prevLive?.legFromLat,
      legFromLng: prevLive?.legFromLng,
    });

    const sampleKey = `${rideId}:${driver.id}`;
    const lastSample = lastDbSample.get(sampleKey) || 0;
    if (now - lastSample >= LOCATION_DB_SAMPLE_MS) {
      lastDbSample.set(sampleKey, now);
      await prisma.rideLocation.create({
        data: { rideId, lat, lng, heading, speed },
      });
    }

    if (io) {
      const locPayload = {
        rideId,
        lat,
        lng,
        heading,
        speed,
        polyline: prevLive?.legPolyline || null,
        at: new Date().toISOString(),
      };
      io.to(`ride:${rideId}`).emit('ride:location', locPayload);
      io.to(`ride:${rideId}:loc`).emit('ride:location', locPayload);
    }

    refreshRideLegPolyline(rideId, lat, lng, io).catch((e) =>
      console.warn('[location] leg polyline', rideId, e.message)
    );

    // Fire-and-forget: passenger push once when partner is within N km of pickup
    notifyPartnerNearPickup(rideId, lat, lng).catch((e) =>
      console.warn('[location] approach notify', rideId, e.message)
    );
  }

  return {
    skipped: false,
    record,
    nextPingSec: adaptivePingSeconds({
      isOnline: true,
      onTrip: Boolean(rideId),
      speedMps: speed || 0,
    }),
  };
}

const NEAR_NOTIFY_STATUSES = ['ASSIGNED', 'DRIVER_ARRIVING'];
/** Client demand: always notify at 3 km (not mid-trip step spam — one shot per ride). */
const NEAR_NOTIFY_KM = 3;

/**
 * Once per ride: push + inbox when the assigned partner enters 3 km of pickup.
 */
async function notifyPartnerNearPickup(rideId, lat, lng) {
  const radiusKm = NEAR_NOTIFY_KM;
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      status: true,
      pickupLat: true,
      pickupLng: true,
      partnerNearNotifiedAt: true,
      customer: { select: { userId: true } },
      category: { select: { slug: true, name: true } },
    },
  });
  if (!ride || ride.partnerNearNotifiedAt) return;
  if (!NEAR_NOTIFY_STATUSES.includes(ride.status)) return;
  if (!Number.isFinite(ride.pickupLat) || !Number.isFinite(ride.pickupLng)) return;
  if (haversineKm(lat, lng, ride.pickupLat, ride.pickupLng) > radiusKm) return;

  const claimed = await prisma.ride.updateMany({
    where: { id: rideId, partnerNearNotifiedAt: null, status: { in: NEAR_NOTIFY_STATUSES } },
    data: { partnerNearNotifiedAt: new Date() },
  });
  if (!claimed.count || !ride.customer?.userId) return;

  // Passenger-only — never the assigned partner (even if both apps share a phone).
  const { t, getUserLocale } = require('../lib/notifyI18n');
  const locale = await getUserLocale(ride.customer.userId);
  await notificationService.notifyUser(
    ride.customer.userId,
    t(locale, 'ride.nearby.title'),
    t(locale, 'ride.nearby.body'),
    {
      type: 'RIDE',
      rideId,
      status: ride.status,
      event: 'PARTNER_NEAR',
      audience: 'PASSENGER',
      ...(ride.category?.slug ? { categorySlug: ride.category.slug } : {}),
      ...(ride.category?.name || ride.category?.slug
        ? { vehicleCategory: ride.category.name || ride.category.slug }
        : {}),
      i18nTitleKey: 'notify.ride.nearby.title',
      i18nBodyKey: 'notify.ride.nearby.body',
      i18nVars: {},
    },
    { channelId: 'rides', audience: 'PASSENGER' }
  );
}

async function refreshRideLegPolyline(rideId, lat, lng, io) {
  const ride = await prisma.ride.findUnique({
    where: { id: String(rideId) },
    select: {
      status: true,
      type: true,
      pickupLat: true,
      pickupLng: true,
      dropLat: true,
      dropLng: true,
      routePolyline: true,
    },
  });
  if (!ride) return;

  const goingToPickup = ['ASSIGNED', 'DRIVER_ARRIVING'].includes(ride.status);
  let polyline = null;
  let legTo = null;

  if (ride.status === 'IN_PROGRESS' && ride.routePolyline) {
    polyline = ride.routePolyline;
    legTo = 'drop';
  } else if (goingToPickup && Number.isFinite(ride.pickupLat) && Number.isFinite(ride.pickupLng)) {
    const prev = lastLegOrigin.get(rideId);
    const movedM = prev ? haversineKm(prev.lat, prev.lng, lat, lng) * 1000 : Infinity;
    if (prev?.polyline && movedM < LEG_POLY_REFRESH_M) {
      polyline = prev.polyline;
    } else {
      const road = await routeService.estimateTripRoute(
        { lat, lng },
        { lat: ride.pickupLat, lng: ride.pickupLng },
        ride.type
      );
      polyline = road?.polyline || prev?.polyline || null;
      if (polyline) lastLegOrigin.set(rideId, { lat, lng, polyline });
    }
    legTo = 'pickup';
  }

  const live = (await locationStore.getRideLocation(rideId)) || { rideId, lat, lng };
  await locationStore.setRideLocation(rideId, {
    ...live,
    rideId,
    lat,
    lng,
    legPolyline: polyline,
    legTo,
    legFromLat: lat,
    legFromLng: lng,
  });

  if (io && polyline) {
    const locPayload = {
      rideId,
      lat,
      lng,
      heading: live.heading,
      speed: live.speed,
      polyline,
      legTo,
      at: new Date().toISOString(),
    };
    io.to(`ride:${rideId}`).emit('ride:location', locPayload);
    io.to(`ride:${rideId}:loc`).emit('ride:location', locPayload);
  }
}

module.exports = {
  ingestPartnerLocation,
  adaptivePingSeconds,
  notifyPartnerNearPickup,
};
