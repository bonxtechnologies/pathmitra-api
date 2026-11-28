/**
 * Batch dispatch — global min-cost matching (not greedy first-book).
 *
 * Every DISPATCH_INTERVAL_MS:
 *  1) Load SEARCHING rides
 *  2) H3 candidates per pickup
 *  3) Cost = road ETA (+ wait priority boost)
 *  4) Greedy edge sort: assign lowest-cost free pairs
 *     (handles "P1 closer to B than A" correctly)
 */

const prisma = require('../config/db');
const locationStore = require('./locationStore');
const routeService = require('./routeService');
const rideService = require('./rideService');
const config = require('../config');

const WAIT_PRIORITY_AFTER_MS = 45_000;
const MAX_PICKUP_ETA_MIN = {
  CITY_RIDE: 15,
  PARCEL: 18,
  MULTI_CITY: 45,
};

/**
 * Build bipartite edges and assign to minimise total pickup ETA.
 */
function matchMinCost(edges) {
  // edges: { rideId, driverId, cost, etaMin, meta }
  const sorted = [...edges].sort((a, b) => a.cost - b.cost);
  const usedRides = new Set();
  const usedDrivers = new Set();
  const assignments = [];

  for (const e of sorted) {
    if (usedRides.has(e.rideId) || usedDrivers.has(e.driverId)) continue;
    usedRides.add(e.rideId);
    usedDrivers.add(e.driverId);
    assignments.push(e);
  }
  return assignments;
}

async function buildEdges(rides, preferGoogleForTop = false) {
  const edges = [];

  for (const ride of rides) {
    const maxEta = MAX_PICKUP_ETA_MIN[ride.type] || 15;
    const waitedMs = Date.now() - new Date(ride.createdAt).getTime();
    const waitBoost = waitedMs > WAIT_PRIORITY_AFTER_MS ? -Math.min(8, waitedMs / 60_000) : 0;

    let candidates = await locationStore.findNearbyPartners({
      lat: ride.pickupLat,
      lng: ride.pickupLng,
      categoryId: ride.categoryId,
      rideType: ride.type,
      anonymize: false,
      maxResults: 12,
      maxEtaMin: maxEta + 5,
    });

    // Fallback: DB online drivers if hot store empty (cold start)
    if (!candidates.length) {
      const coldRadiusKm = ride.type === 'MULTI_CITY' ? 40 : 10;
      const dbNearby = await rideService.findNearbyDrivers(ride.pickupLat, ride.pickupLng, coldRadiusKm);
      candidates = dbNearby
        .filter((d) => d.vehicles.some((v) => v.categoryId === ride.categoryId))
        .map((d) => ({
          driverId: d.id,
          userId: d.userId,
          lat: d.currentLat,
          lng: d.currentLng,
          categoryId: ride.categoryId,
          straightKm: d.distanceKm,
          etaMin: Math.round((d.distanceKm / 22) * 60 * 1.35),
        }));
    }

    // Score top few with road ETA (optional Google only for first 3 if enabled)
    let i = 0;
    for (const c of candidates) {
      const useGoogle = preferGoogleForTop && i < 2 && Boolean(config.googleMapsApiKey);
      i += 1;
      const road = await routeService.roadEtaMinutes({
        fromLat: c.lat,
        fromLng: c.lng,
        toLat: ride.pickupLat,
        toLng: ride.pickupLng,
        rideType: ride.type,
        preferGoogle: useGoogle,
      });
      if (road.etaMin > maxEta && waitedMs < WAIT_PRIORITY_AFTER_MS) continue;

      edges.push({
        rideId: ride.id,
        driverId: c.driverId,
        userId: c.userId,
        etaMin: road.etaMin,
        cost: road.etaMin + waitBoost,
        source: road.source,
        straightKm: road.straightKm,
        rideNumber: ride.rideNumber,
      });
    }
  }

  return edges;
}

/** Zones that have rides waiting for a partner (null = rides booked before zones existed) */
async function searchingZones() {
  const rows = await prisma.ride.groupBy({ by: ['dispatchZone'], where: { status: 'SEARCHING' }, _count: { _all: true } });
  return rows.map((r) => ({ zone: r.dispatchZone, searching: r._count._all }));
}

/** @param {{ zone?: string|null }} [opts]  omit zone to dispatch every searching ride (tests, single node) */
async function runDispatchBatch(io, opts = {}) {
  const rides = await prisma.ride.findMany({
    where: { status: 'SEARCHING', ...('zone' in opts && { dispatchZone: opts.zone }) },
    include: { category: true, customer: { include: { user: true } } },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  if (!rides.length) return { assigned: 0, searching: 0 };

  // Exclude drivers already on active trips
  const busy = await prisma.ride.findMany({
    where: {
      status: { in: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'] },
      driverId: { not: null },
    },
    select: { driverId: true },
  });
  const busyIds = new Set(busy.map((b) => b.driverId));

  const edges = (
    await buildEdges(rides, Boolean(config.dispatchUseGoogleRoutes))
  ).filter((e) => !busyIds.has(e.driverId));
  const assignments = matchMinCost(edges);
  let assigned = 0;

  for (const a of assignments) {
    try {
      // Atomic CAS inside assignDriver — lost races return 409
      const ride = await rideService.assignDriver(a.rideId, a.driverId);
      assigned += 1;

      if (io) {
        io.to(`user:${a.userId}`).emit('ride:request', ride);
        io.to(`ride:${a.rideId}`).emit('ride:updated', ride);
        if (ride.customer?.userId) {
          io.to(`user:${ride.customer.userId}`).emit('ride:updated', ride);
        }
      }
      const notificationService = require('./notificationService');
      notificationService
        .notifyUser(a.userId, 'New ride assigned', `Pickup: ${ride.pickupAddress}`, {
          type: 'RIDE_REQUEST',
          rideId: ride.id,
        }, { channelId: 'rides' })
        .catch(() => {});
      notificationService.notifyRideStatus(ride, a.userId);
    } catch (e) {
      if (e.status !== 409) {
        console.warn('[dispatch] assign failed', a.rideId, e.message);
      }
    }
  }

  return { assigned, searching: rides.length, edges: edges.length };
}

module.exports = {
  matchMinCost,
  buildEdges,
  runDispatchBatch,
  searchingZones,
  WAIT_PRIORITY_AFTER_MS,
  MAX_PICKUP_ETA_MIN,
};
