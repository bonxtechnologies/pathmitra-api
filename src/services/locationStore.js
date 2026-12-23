/**
 * Hot location store — L1 memory + Redis H3/GEO for multi-instance scale.
 * Live GPS never writes every ping to Postgres (presence soft-update is throttled elsewhere).
 */

const redis = require('../config/redis');
const cacheService = require('./cacheService');
const { toCell, neighborhoodCells, expandRingPlan } = require('../lib/h3Cells');
const { haversineKm, etaMinutesFromKm } = require('../lib/geo');

const memory = {
  partners: new Map(),
  cells: new Map(),
  rides: new Map(),
};

async function initLocationStore() {
  console.log(`[locationStore] mode=${redis.getMode()}`);
  return { mode: redis.getMode() };
}

function removeFromCells(driverId, prev) {
  if (!prev?.cells) return;
  for (const c of prev.cells) {
    const set = memory.cells.get(c);
    if (set) {
      set.delete(driverId);
      if (!set.size) memory.cells.delete(c);
    }
  }
}

/**
 * @returns {{ record: object, prev: object|null, cellChanged: boolean, categoryChanged: boolean, isNew: boolean }}
 */
async function upsertPartnerLocation({
  driverId,
  userId,
  lat,
  lng,
  categoryId,
  categoryName,
  heading = null,
  speed = null,
  city = null,
}) {
  const cell = toCell(lat, lng);
  const nextCategoryId = categoryId || null;
  const record = {
    driverId,
    userId,
    lat: Number(lat),
    lng: Number(lng),
    categoryId: nextCategoryId,
    categoryName: categoryName || null,
    heading,
    speed,
    city,
    cell,
    cells: [cell],
    at: Date.now(),
  };

  const prev = memory.partners.get(driverId) || null;
  const isNew = !prev;
  const cellChanged = Boolean(prev && prev.cell !== cell);
  const categoryChanged = Boolean(prev && (prev.categoryId || null) !== nextCategoryId);
  removeFromCells(driverId, prev);

  if (!memory.cells.has(cell)) memory.cells.set(cell, new Set());
  memory.cells.get(cell).add(driverId);
  memory.partners.set(driverId, record);

  if (redis.isReady()) {
    const cat = nextCategoryId || 'ALL';
    if (prev?.categoryId && prev.categoryId !== cat) {
      await redis.geoDel(`geo:partners:${prev.categoryId}`, driverId);
    }
    if (prev?.cell && prev.cell !== cell) {
      await redis.sRem(`h3:${prev.cell}`, driverId);
    }
    await redis.geoAdd(`geo:partners:${cat}`, lng, lat, driverId);
    await redis.geoAdd('geo:partners:ALL', lng, lat, driverId);
    await redis.setJson(`partner:loc:${driverId}`, record, 120);
    await redis.sAdd(`h3:${cell}`, driverId, 120);
  }

  return { record, prev, cellChanged, categoryChanged, isNew };
}

/** @returns {object|null} previous hot-store record (for presence down) */
async function removePartner(driverId) {
  const prev = memory.partners.get(driverId) || null;
  removeFromCells(driverId, prev);
  memory.partners.delete(driverId);
  if (redis.isReady() && prev) {
    await redis.del(`partner:loc:${driverId}`);
    if (prev.categoryId) await redis.geoDel(`geo:partners:${prev.categoryId}`, driverId);
    await redis.geoDel('geo:partners:ALL', driverId);
    if (prev.cell) await redis.sRem(`h3:${prev.cell}`, driverId);
  }
  return prev;
}

async function loadPartner(driverId) {
  const local = memory.partners.get(driverId);
  if (local) return local;
  if (redis.isReady()) {
    const remote = await redis.getJson(`partner:loc:${driverId}`);
    if (remote) {
      memory.partners.set(driverId, remote);
      return remote;
    }
  }
  return null;
}

async function collectIdsFromCells(cells) {
  const ids = new Set();
  for (const cell of cells) {
    const local = memory.cells.get(cell);
    if (local) {
      for (const id of local) ids.add(id);
    }
    if (redis.isReady()) {
      const members = await redis.sMembers(`h3:${cell}`);
      for (const id of members || []) ids.add(id);
    }
  }
  return ids;
}

async function findNearbyPartners({
  lat,
  lng,
  categoryId = null,
  rideType = 'CITY_RIDE',
  maxResults = 20,
  anonymize = true,
  maxEtaMin = 35,
}) {
  const rings = expandRingPlan();
  const seen = new Set();
  const candidates = [];

  for (const kRing of rings) {
    const cells = neighborhoodCells(lat, lng, kRing);
    const ids = await collectIdsFromCells(cells);

    for (const driverId of ids) {
      if (seen.has(driverId)) continue;
      const p = await loadPartner(driverId);
      if (!p) continue;
      seen.add(driverId);
      // Strict category filter — never treat a Bike pin as Auto (or null category as a match)
      if (categoryId && p.categoryId !== categoryId) continue;
      // Drop ghost pins (no GPS refresh in 90s) from match / map nearby
      if (p.at && Date.now() - Number(p.at) > 90_000) continue;
      const straightKm = haversineKm(lat, lng, p.lat, p.lng);
      const etaMin = etaMinutesFromKm(straightKm, rideType);
      if (etaMin > maxEtaMin) continue;
      candidates.push({
        ...p,
        straightKm: Number(straightKm.toFixed(3)),
        etaMin,
        ring: kRing,
      });
    }
    // Do not stop after 4 of any type — that hid Autos when a Bike filled the quota
    if (candidates.length >= maxResults) break;
  }

  // GEO fallback if H3 empty but Redis has geo index (cross-node cold L1)
  if (!candidates.length && redis.isReady()) {
    const geoKey = categoryId ? `geo:partners:${categoryId}` : 'geo:partners:ALL';
    const hits = await redis.geoRadius(geoKey, lng, lat, Math.max(8, maxEtaMin / 2), maxResults);
    for (const row of hits || []) {
      const driverId = Array.isArray(row) ? row[0] : row;
      if (!driverId || seen.has(driverId)) continue;
      const p = await loadPartner(driverId);
      if (!p) continue;
      seen.add(driverId);
      if (categoryId && p.categoryId !== categoryId) continue;
      if (p.at && Date.now() - Number(p.at) > 90_000) continue;
      const straightKm = haversineKm(lat, lng, p.lat, p.lng);
      const etaMin = etaMinutesFromKm(straightKm, rideType);
      if (etaMin > maxEtaMin) continue;
      candidates.push({
        ...p,
        straightKm: Number(straightKm.toFixed(3)),
        etaMin,
        ring: -1,
      });
    }
  }

  candidates.sort((a, b) => a.etaMin - b.etaMin);
  const sliced = candidates.slice(0, maxResults);

  if (!anonymize) return sliced;

  return sliced.map((p) => ({
    id: `n-${String(p.driverId).slice(0, 8)}`,
    lat: p.lat,
    lng: p.lng,
    etaMin: p.etaMin,
    // Passenger list needs real distance — "Nearby" only when ≤2 km
    straightKm: p.straightKm,
    categoryId: p.categoryId,
    categoryName: p.categoryName,
    ring: p.ring,
  }));
}

async function setRideLocation(rideId, payload) {
  const record = { ...payload, at: Date.now() };
  memory.rides.set(rideId, record);
  if (redis.isReady()) {
    await redis.setJson(`ride:loc:${rideId}`, record, 7200);
  }
  return record;
}

async function getRideLocation(rideId) {
  if (memory.rides.has(rideId)) return memory.rides.get(rideId);
  if (redis.isReady()) {
    return redis.getJson(`ride:loc:${rideId}`);
  }
  return null;
}

async function clearRideLocation(rideId) {
  memory.rides.delete(rideId);
  if (redis.isReady()) await redis.del(`ride:loc:${rideId}`);
}

function getPartner(driverId) {
  return memory.partners.get(driverId) || null;
}

function listOnlinePartners() {
  return [...memory.partners.values()];
}

async function routeCacheGet(key) {
  return cacheService.getRoute(key);
}

async function routeCacheSet(key, value) {
  return cacheService.setRoute(key, value);
}

function stats() {
  return {
    mode: redis.getMode(),
    partners: memory.partners.size,
    cells: memory.cells.size,
    activeRidePins: memory.rides.size,
    redis: redis.stats(),
  };
}

module.exports = {
  initLocationStore,
  upsertPartnerLocation,
  removePartner,
  findNearbyPartners,
  setRideLocation,
  getRideLocation,
  clearRideLocation,
  getPartner,
  listOnlinePartners,
  routeCacheGet,
  routeCacheSet,
  stats,
};
