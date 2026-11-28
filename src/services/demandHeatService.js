/**
 * Partner demand heatmap — privacy-safe aggregation only.
 *
 * Rules:
 * - Never expose ride ids, customer identity, or exact pickup coordinates
 * - Bucket pickups into coarse H3 cells (res 7 ≈ neighbourhood), return cell centres only
 * - Quantise intensity to a few levels (not raw counts)
 * - Scope to the partner's vehicle category + a short time window near their location
 * - Short Redis cache + per-driver rate limit to reduce scraping / reconstruction
 */
const prisma = require('../config/db');
const redis = require('../config/redis');
const { toCell, cellCenter, h3 } = require('../lib/h3Cells');
const { haversineKm } = require('../lib/geo');

/** Coarser than dispatch (~res 9) so a single request cannot pinpoint a passenger */
const HEAT_RES = 7;
const WINDOW_MS = 45 * 60 * 1000;
const RADIUS_KM = 14;
const CACHE_TTL_SEC = 35;
const RATE_TTL_SEC = 12;
const MAX_CELLS = 36;
/** Intensity steps only — never exact request counts */
const LEVELS = [0.28, 0.55, 0.82, 1];

function quantize(raw, maxRaw) {
  if (maxRaw <= 0 || raw <= 0) return 0;
  const t = raw / maxRaw;
  for (const level of LEVELS) {
    if (t <= level + 0.001) return level;
  }
  return 1;
}

function approxBounds(lat, lng, km) {
  const dLat = km / 111;
  const dLng = km / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return {
    minLat: lat - dLat,
    maxLat: lat + dLat,
    minLng: lng - dLng,
    maxLng: lng + dLng,
  };
}

function weightOf(ride, now) {
  const age = now - new Date(ride.createdAt).getTime();
  if (ride.status === 'SEARCHING') return 3.2;
  if (age <= 15 * 60 * 1000) return 2;
  if (age <= 30 * 60 * 1000) return 1.2;
  return 0.7;
}

/**
 * @returns {{ cells: Array<{ lat: number, lng: number, intensity: number }>, updatedAt: string, windowMin: number }}
 */
async function heatmapForPartner({ categoryId, lat, lng, driverId }) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!categoryId || !Number.isFinite(la) || !Number.isFinite(ln)) {
    return { cells: [], updatedAt: new Date().toISOString(), windowMin: WINDOW_MS / 60000 };
  }

  // Per-driver throttle (shared cache still serves after first wait)
  const rateKey = `heat:rl:${driverId}`;
  const hits = await redis.incr(rateKey, RATE_TTL_SEC);
  if (hits > 8) {
    const cachedBusy = await redis.getJson(`heat:last:${driverId}`);
    if (cachedBusy) return cachedBusy;
  }

  const zone = toCell(la, ln, 4);
  const cacheKey = `heat:v1:${categoryId}:${zone}`;
  const cached = await redis.getJson(cacheKey);
  if (cached?.cells) {
    await redis.setJson(`heat:last:${driverId}`, cached, CACHE_TTL_SEC).catch(() => {});
    return cached;
  }

  const since = new Date(Date.now() - WINDOW_MS);
  const box = approxBounds(la, ln, RADIUS_KM + 2);

  // Pickup coords only — never select customer / drop / ids into the response path
  const rides = await prisma.ride.findMany({
    where: {
      categoryId,
      createdAt: { gte: since },
      pickupLat: { gte: box.minLat, lte: box.maxLat },
      pickupLng: { gte: box.minLng, lte: box.maxLng },
      OR: [
        { status: 'SEARCHING' },
        { status: { in: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] } },
      ],
    },
    select: {
      status: true,
      createdAt: true,
      pickupLat: true,
      pickupLng: true,
    },
    take: 400,
  });

  const now = Date.now();
  const buckets = new Map();

  for (const ride of rides) {
    const plat = Number(ride.pickupLat);
    const plng = Number(ride.pickupLng);
    if (!Number.isFinite(plat) || !Number.isFinite(plng)) continue;
    if (haversineKm(la, ln, plat, plng) > RADIUS_KM) continue;

    const cell = toCell(plat, plng, HEAT_RES);
    const prev = buckets.get(cell) || 0;
    buckets.set(cell, prev + weightOf(ride, now));
  }

  // Optional soft prior: empty nearby cells get nothing (no synthetic fake demand)

  let maxRaw = 0;
  for (const w of buckets.values()) maxRaw = Math.max(maxRaw, w);

  const cells = [...buckets.entries()]
    .map(([cell, raw]) => {
      const { lat: clat, lng: clng } = cellCenter(cell);
      return {
        lat: Number(clat.toFixed(5)),
        lng: Number(clng.toFixed(5)),
        intensity: quantize(raw, maxRaw),
      };
    })
    .filter((c) => c.intensity > 0)
    .sort((a, b) => b.intensity - a.intensity)
    .slice(0, MAX_CELLS);

  const payload = {
    cells,
    updatedAt: new Date().toISOString(),
    windowMin: Math.round(WINDOW_MS / 60000),
    // Hint for clients — never a secret, just UX
    privacy: 'aggregated',
  };

  await redis.setJson(cacheKey, payload, CACHE_TTL_SEC);
  await redis.setJson(`heat:last:${driverId}`, payload, CACHE_TTL_SEC).catch(() => {});
  return payload;
}

module.exports = {
  heatmapForPartner,
  HEAT_RES,
  RADIUS_KM,
  // exported for tests
  quantize,
  h3,
};
