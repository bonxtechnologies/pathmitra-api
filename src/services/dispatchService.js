/**
 * Batch dispatch — Uber/Ola-style exclusive soft-offers (not open marketplace).
 *
 * Every DISPATCH_INTERVAL_MS (per H3 zone):
 *  1) Load SEARCHING rides without an active exclusive offer
 *  2) H3 candidates with fresh GPS + category match
 *  3) Cost = road ETA + wait priority − freshness + spoof/fairness penalties
 *  4) Global min-cost match → exclusive offer (ride lock + driver lock)
 *  5) Partner must Accept while they hold the offer — others cannot snatch
 */

const prisma = require('../config/db');
const locationStore = require('./locationStore');
const routeService = require('./routeService');
const rideService = require('./rideService');
const config = require('../config');
const redis = require('../config/redis');

const WAIT_PRIORITY_AFTER_MS = 45_000;
/** Soft exclusive offer — partner Accept modal is ~15s */
const OFFER_TTL_SEC = 18;
/** After Reject / timeout / missed offer, skip this partner for this ride until Try again */
const DECLINED_TTL_SEC = 10 * 60;
/** Drop partners whose last GPS is older than this (stale / ghost pins) */
const STALE_LOC_MS = 90_000;
/** If road ETA is much worse than straight-line ETA, treat as bad GPS / unreachable */
const SPOOF_ETA_RATIO = 2.8;
const MAX_PICKUP_ETA_MIN = {
  CITY_RIDE: 15,
  PARCEL: 18,
  MULTI_CITY: 45,
};

function offerRideKey(rideId) {
  return `offer:ride:${rideId}`;
}

function offerDriverKey(driverId) {
  return `offer:driver:${driverId}`;
}

function declinedKey(rideId, driverId) {
  return `offer:declined:${rideId}:${driverId}`;
}

function declinedListKey(rideId) {
  return `offer:declined:list:${rideId}`;
}

/** Tiny stable jitter so the same partner does not always win equal-ETA ties */
function fairnessJitter(rideId, driverId) {
  const s = `${rideId}:${driverId}`;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return (h % 1000) / 1000; // 0–0.999 min
}

/**
 * Build bipartite edges and assign to minimise total pickup cost.
 */
function matchMinCost(edges) {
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

function isFreshPartner(p) {
  const at = Number(p?.at);
  if (!Number.isFinite(at) || at <= 0) return false;
  return Date.now() - at <= STALE_LOC_MS;
}

/** Match Ride preferences: city/parcel → local, MULTI_CITY → intercity. */
function prefsAllowRide(prefs, rideType) {
  if (!prefs) return true;
  const type = String(rideType || '').toUpperCase();
  if (type === 'MULTI_CITY') return prefs.acceptIntercityRides === true;
  return prefs.acceptLocalRides !== false;
}

async function prefsByDriverId(driverIds) {
  const ids = [...new Set((driverIds || []).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await prisma.driver.findMany({
    where: { id: { in: ids } },
    select: { id: true, acceptLocalRides: true, acceptIntercityRides: true },
  });
  return Object.fromEntries(rows.map((row) => [row.id, row]));
}

async function buildEdges(rides, preferGoogleForTop = false) {
  const edges = [];

  for (const ride of rides) {
    const maxEta = MAX_PICKUP_ETA_MIN[ride.type] || 15;
    const waitedMs = Date.now() - new Date(ride.createdAt).getTime();
    // Waiting passengers get a mild priority boost (Uber-style starvation avoid)
    const waitBoost = waitedMs > WAIT_PRIORITY_AFTER_MS ? -Math.min(8, waitedMs / 60_000) : 0;
    // Tip boost encourages higher acceptance for boosted searches
    const tipBoost = -Math.min(3, Math.max(0, Number(ride.tipAmt) || 0) / 50);

    let candidates = await locationStore.findNearbyPartners({
      lat: ride.pickupLat,
      lng: ride.pickupLng,
      categoryId: ride.categoryId,
      rideType: ride.type,
      anonymize: false,
      maxResults: 16,
      maxEtaMin: maxEta + 5,
    });

    // Cold start fallback — still require a GPS sample in DB
    if (!candidates.length) {
      const coldRadiusKm = ride.type === 'MULTI_CITY' ? 40 : 10;
      const dbNearby = await rideService.findNearbyDrivers(ride.pickupLat, ride.pickupLng, coldRadiusKm);
      candidates = dbNearby
        .filter((d) => d.isOnline && d.kycStatus === 'APPROVED')
        .filter((d) => d.vehicles.some((v) => v.categoryId === ride.categoryId))
        .map((d) => ({
          driverId: d.id,
          userId: d.userId,
          lat: d.currentLat,
          lng: d.currentLng,
          categoryId: ride.categoryId,
          straightKm: d.distanceKm,
          etaMin: Math.round((d.distanceKm / 22) * 60 * 1.35),
          at: Date.now() - Math.min(STALE_LOC_MS - 5_000, 30_000),
        }));
    }

    const prefMap = await prefsByDriverId(candidates.map((c) => c.driverId));

    let i = 0;
    for (const c of candidates) {
      if (!c?.driverId || !c.userId) continue;
      if (ride.categoryId && c.categoryId && c.categoryId !== ride.categoryId) continue;
      if (!prefsAllowRide(prefMap[c.driverId], ride.type)) continue;
      // Ghost / stale GPS pins never get offers
      if (c.at != null && !isFreshPartner(c)) continue;

      // Already exclusively offered to another ride?
      const held = await redis.get(offerDriverKey(c.driverId));
      if (held && held !== ride.id) continue;

      const useGoogle = preferGoogleForTop && i < 3 && Boolean(config.googleMapsApiKey);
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

      // Straight-line ETA vs road: large gap → unreachable / spoofed pin
      const straightEta = Math.max(0.5, Number(c.etaMin) || road.etaMin);
      if (road.etaMin > straightEta * SPOOF_ETA_RATIO && waitedMs < WAIT_PRIORITY_AFTER_MS * 2) {
        continue;
      }

      const ageSec = c.at ? Math.max(0, (Date.now() - Number(c.at)) / 1000) : 60;
      const freshnessPenalty = Math.min(2, ageSec / 60); // up to +2 min for older pins
      const cost =
        road.etaMin + waitBoost + tipBoost + freshnessPenalty + fairnessJitter(ride.id, c.driverId);

      edges.push({
        rideId: ride.id,
        driverId: c.driverId,
        userId: c.userId,
        etaMin: road.etaMin,
        cost,
        source: road.source,
        straightKm: road.straightKm ?? c.straightKm,
        rideNumber: ride.rideNumber,
      });
    }
  }

  return edges;
}

/** Zones that have rides waiting for a partner (null = rides booked before zones existed) */
async function searchingZones() {
  const rows = await prisma.ride.groupBy({
    by: ['dispatchZone'],
    where: { status: 'SEARCHING' },
    _count: { _all: true },
  });
  return rows.map((r) => ({ zone: r.dispatchZone, searching: r._count._all }));
}

/**
 * Claim exclusive offer for (ride, driver). Both keys must be free.
 * @returns {Promise<boolean>}
 */
async function claimExclusiveOffer(rideId, driverId) {
  const rideOk = await redis.setNx(offerRideKey(rideId), driverId, OFFER_TTL_SEC);
  if (!rideOk) return false;
  const driverOk = await redis.setNx(offerDriverKey(driverId), rideId, OFFER_TTL_SEC);
  if (!driverOk) {
    await redis.del(offerRideKey(rideId));
    return false;
  }
  return true;
}

/** @param {{ zone?: string|null }} [opts] */
async function runDispatchBatch(io, opts = {}) {
  const rides = await prisma.ride.findMany({
    where: { status: 'SEARCHING', ...('zone' in opts && { dispatchZone: opts.zone }) },
    include: { category: true, customer: { include: { user: true } } },
    orderBy: [{ tipAmt: 'desc' }, { createdAt: 'asc' }],
    take: 100,
  });
  if (!rides.length) return { assigned: 0, searching: 0, offered: 0, edges: 0 };

  const busy = await prisma.ride.findMany({
    where: {
      status: { in: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'] },
      driverId: { not: null },
    },
    select: { driverId: true },
  });
  const busyIds = new Set(busy.map((b) => b.driverId));

  const openRides = [];
  const offeredDriverIds = new Set(busyIds);
  for (const ride of rides) {
    const holder = await redis.get(offerRideKey(ride.id));
    if (holder) {
      offeredDriverIds.add(holder);
      continue;
    }
    openRides.push(ride);
  }

  const rawEdges = await buildEdges(openRides, Boolean(config.dispatchUseGoogleRoutes));
  const edges = [];
  for (const e of rawEdges) {
    if (offeredDriverIds.has(e.driverId)) continue;
    if (await redis.get(offerDriverKey(e.driverId))) continue;
    if (await redis.get(declinedKey(e.rideId, e.driverId))) continue;
    edges.push(e);
  }

  const matches = matchMinCost(edges);
  let offered = 0;
  const offeredRideIds = new Set();

  for (const a of matches) {
    try {
      const locked = await claimExclusiveOffer(a.rideId, a.driverId);
      if (!locked) continue;

      const ride = await prisma.ride.findUnique({
        where: { id: a.rideId },
        include: {
          category: true,
          customer: { include: { user: { select: { id: true, name: true } } } },
        },
      });
      if (!ride || ride.status !== 'SEARCHING') {
        await clearOfferLock(a.rideId, a.driverId);
        continue;
      }

      // Partner still free / online at offer time
      const hot = locationStore.getPartner(a.driverId);
      if (hot && !isFreshPartner(hot)) {
        await clearOfferLock(a.rideId, a.driverId);
        continue;
      }

      offered += 1;
      offeredRideIds.add(a.rideId);
      offeredDriverIds.add(a.driverId);

      if (io) {
        io.to(`user:${a.userId}`).emit(
          'ride:request',
          require('../lib/ridePresent').presentOffer(ride, {
            offerEtaMin: a.etaMin,
            offerExpiresInSec: OFFER_TTL_SEC,
          })
        );
        if (ride.customer?.userId) {
          io.to(`user:${ride.customer.userId}`).emit('ride:search', {
            rideId: ride.id,
            state: 'offered',
            etaMin: a.etaMin,
          });
        }
      }
      const notificationService = require('./notificationService');
      // Push + socket modal only — do not clutter the notification inbox
      notificationService
        .notifyUser(
          a.userId,
          'New ride request',
          `Pickup: ${ride.pickupAddress}`,
          {
            type: 'RIDE_REQUEST',
            rideId: ride.id,
            status: 'SEARCHING',
          },
          { channelId: 'ride_offers', store: false }
        )
        .catch(() => {});
      // After they have the offer: miss / timeout / ignore → next nearby partner, not this one again
      await markOfferSkipped(a.rideId, a.driverId).catch(() => {});
    } catch (e) {
      await clearOfferLock(a.rideId, a.driverId).catch(() => {});
      console.warn('[dispatch] offer failed', a.rideId, e.message);
    }
  }

  if (io) {
    for (const ride of openRides) {
      if (offeredRideIds.has(ride.id)) continue;
      const uid = ride.customer?.userId || ride.customer?.user?.id;
      if (!uid) continue;
      io.to(`user:${uid}`).emit('ride:search', {
        rideId: ride.id,
        state: 'no_partners',
      });
    }
  }

  return { offered, assigned: 0, searching: rides.length, edges: edges.length };
}

/** True when this partner currently holds the exclusive soft-offer for the ride. */
async function hasExclusiveOffer(rideId, driverId) {
  if (!rideId || !driverId) return false;
  const holder = await redis.get(offerRideKey(rideId));
  return holder === driverId;
}

/**
 * Accept gate — Uber-style exclusive soft-offer.
 * If no holder yet (broadcast ride:available before dispatch claimed), this partner may claim it.
 * Throws 409 if someone else holds it.
 */
async function assertExclusiveOffer(rideId, driverId) {
  const holder = await redis.get(offerRideKey(rideId));
  if (holder === driverId) return true;
  if (holder) {
    throw Object.assign(new Error('This ride was offered to another partner'), { status: 409 });
  }
  const claimed = await claimExclusiveOffer(rideId, driverId);
  if (!claimed) {
    const again = await redis.get(offerRideKey(rideId));
    if (again === driverId) return true;
    throw Object.assign(new Error('Offer expired — wait for the next match'), { status: 409 });
  }
  return true;
}

/** Clear exclusive soft-offer locks (after Accept or when ride is gone). */
async function clearOfferLock(rideId, driverId) {
  if (!rideId) return false;
  const key = offerRideKey(rideId);
  const holder = await redis.get(key);
  if (driverId && holder && holder !== driverId) return false;
  if (holder) {
    await redis.del(key);
    await redis.del(offerDriverKey(holder));
  } else if (driverId) {
    const owned = await redis.get(offerDriverKey(driverId));
    if (owned === rideId) await redis.del(offerDriverKey(driverId));
  }
  return true;
}

/** Remember this partner already got the exclusive offer (timeout / ignore / reject). */
async function markOfferSkipped(rideId, driverId) {
  if (!rideId || !driverId) return false;
  await redis.set(declinedKey(rideId, driverId), '1', DECLINED_TTL_SEC);
  const listKey = declinedListKey(rideId);
  const cur = (await redis.getJson(listKey)) || [];
  if (!cur.includes(driverId)) cur.push(driverId);
  await redis.setJson(listKey, cur, DECLINED_TTL_SEC);
  return true;
}

/** Soft decline — free locks and block re-offers of this ride to this partner. */
async function releaseOffer(rideId, driverId) {
  if (!rideId || !driverId) return false;
  const holder = await redis.get(offerRideKey(rideId));
  if (holder && holder !== driverId) return false;
  await clearOfferLock(rideId, driverId);
  await markOfferSkipped(rideId, driverId);
  return true;
}

async function wasDeclined(rideId, driverId) {
  if (!rideId || !driverId) return false;
  return Boolean(await redis.get(declinedKey(rideId, driverId)));
}

/** Passenger Try again — clear declines + offer locks so rematch can include everyone. */
async function resetSearchOffers(rideId) {
  if (!rideId) return { cleared: 0 };
  await clearOfferLock(rideId, null);
  const listKey = declinedListKey(rideId);
  const members = (await redis.getJson(listKey)) || [];
  let cleared = 0;
  for (const driverId of members) {
    await redis.del(declinedKey(rideId, driverId));
    cleared += 1;
  }
  await redis.del(listKey);
  return { cleared };
}

/** Current exclusive offer holder for a ride (if any). */
async function getOfferHolder(rideId) {
  if (!rideId) return null;
  return redis.get(offerRideKey(rideId));
}

module.exports = {
  matchMinCost,
  buildEdges,
  runDispatchBatch,
  searchingZones,
  clearOfferLock,
  releaseOffer,
  markOfferSkipped,
  wasDeclined,
  resetSearchOffers,
  hasExclusiveOffer,
  assertExclusiveOffer,
  getOfferHolder,
  claimExclusiveOffer,
  WAIT_PRIORITY_AFTER_MS,
  MAX_PICKUP_ETA_MIN,
  OFFER_TTL_SEC,
  DECLINED_TTL_SEC,
  prefsAllowRide,
  STALE_LOC_MS,
};
