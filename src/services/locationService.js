/**
 * Partner location ingest — adaptive throttle + hot store + sampled DB.
 * Postgres Driver presence is soft-updated at most every DRIVER_PRESENCE_MS (multi-instance via Redis NX).
 */

const prisma = require('../config/db');
const redis = require('../config/redis');
const locationStore = require('./locationStore');
const config = require('../config');
const settingsService = require('./settingsService');
const notificationService = require('./notificationService');
const {
  adaptivePingSeconds,
  haversineKm,
  LOCATION_DB_SAMPLE_MS,
  LOCATION_HOT_MIN_MS,
} = require('../lib/geo');

const lastHotWrite = new Map();
const lastDbSample = new Map();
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
  const record = driver.isOnline && driver.kycStatus === 'APPROVED'
    ? await locationStore.upsertPartnerLocation({
        driverId: driver.id,
        userId: driver.userId,
        lat,
        lng,
        categoryId: vehicle.categoryId,
        categoryName: vehicle.categoryName,
        heading,
        speed,
        city: driver.city,
      })
    : null;

  // Presence in Postgres at most ~30s — hot path stays Redis/memory
  await softUpdatePresence(driver.id, lat, lng);

  if (rideId) {
    await locationStore.setRideLocation(rideId, {
      rideId,
      driverId: driver.id,
      lat,
      lng,
      heading,
      speed,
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
      io.to(`ride:${rideId}`).emit('ride:location', {
        rideId,
        lat,
        lng,
        heading,
        speed,
        at: new Date().toISOString(),
      });
    }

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

/**
 * Once per ride: push the passenger when the assigned partner is within
 * rides.approachNotifyKm (default 3) of the pickup.
 */
async function notifyPartnerNearPickup(rideId, lat, lng) {
  const ridesCfg = await settingsService.get('rides');
  const radiusKm = Math.max(0.5, Number(ridesCfg.approachNotifyKm) || 3);
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      status: true,
      pickupLat: true,
      pickupLng: true,
      pickupAddress: true,
      partnerNearNotifiedAt: true,
      customer: { select: { userId: true } },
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

  const kmLabel = radiusKm === 1 ? '1 km' : `${radiusKm} km`;
  await notificationService.notifyUser(
    ride.customer.userId,
    'Partner is nearby',
    `Your partner is within ${kmLabel} of ${ride.pickupAddress || 'pickup'}. Get ready.`,
    { type: 'RIDE', rideId, status: ride.status, event: 'PARTNER_NEAR' },
    { channelId: 'rides' }
  );
}

module.exports = {
  ingestPartnerLocation,
  adaptivePingSeconds,
  notifyPartnerNearPickup,
};
