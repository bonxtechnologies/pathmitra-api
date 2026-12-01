/**
 * City-scoped available (online + KYC-approved) partner counts for the passenger home chip.
 * City is resolved from the nearest active PickupPoint to the passenger GPS.
 */

const prisma = require('../config/db');
const locationStore = require('./locationStore');
const { haversineKm } = require('../lib/geo');

/** Max km from a pickup point to treat the passenger as "in" that city */
const CITY_RADIUS_KM = 45;
/** Online presence older than this is ignored for DB count */
const ONLINE_FRESH_MS = 15 * 60 * 1000;

function normCity(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Nearest active boarding/pickup point → city label for the passenger location.
 */
async function resolveCityFromLatLng(lat, lng) {
  const points = await prisma.pickupPoint.findMany({
    where: { isActive: true },
    select: { city: true, lat: true, lng: true, name: true },
  });
  if (!points.length) return { city: null, distanceKm: null };

  let best = null;
  let bestKm = Infinity;
  for (const p of points) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    const km = haversineKm(lat, lng, p.lat, p.lng);
    if (km < bestKm) {
      bestKm = km;
      best = p;
    }
  }
  if (!best || bestKm > CITY_RADIUS_KM) {
    return { city: null, distanceKm: Number.isFinite(bestKm) ? Number(bestKm.toFixed(1)) : null };
  }
  return { city: best.city, distanceKm: Number(bestKm.toFixed(1)) };
}

function cityMatch(driverCity, targetCity) {
  const a = normCity(driverCity);
  const b = normCity(targetCity);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * @returns {{ count: number, city: string|null, scope: 'city'|'nearby', distanceKm: number|null }}
 */
async function getAvailablePartnerCount({ lat, lng }) {
  lat = Number(lat);
  lng = Number(lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw Object.assign(new Error('lat and lng required'), { status: 400 });
  }

  const resolved = await resolveCityFromLatLng(lat, lng);
  const city = resolved.city;

  // Hot GPS store (partners who pinged recently while online)
  const hot = locationStore.listOnlinePartners() || [];

  if (city) {
    const freshBefore = new Date(Date.now() - ONLINE_FRESH_MS);
    const ids = new Set();

    const dbRows = await prisma.driver.findMany({
      where: {
        isOnline: true,
        kycStatus: 'APPROVED',
        lastLocationAt: { gte: freshBefore },
        OR: [
          { city: { equals: city, mode: 'insensitive' } },
          { city: { contains: city, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
    });
    for (const row of dbRows) ids.add(row.id);

    for (const p of hot) {
      if (!p?.driverId) continue;
      if (cityMatch(p.city, city)) {
        ids.add(p.driverId);
        continue;
      }
      // Hot pin missing / mismatched city — still count if within city radius of passenger
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
      if (haversineKm(lat, lng, p.lat, p.lng) <= CITY_RADIUS_KM) ids.add(p.driverId);
    }

    return {
      count: ids.size,
      city,
      scope: 'city',
      distanceKm: resolved.distanceKm,
    };
  }

  // Outside known cities — fall back to nearby online pins (~15–20 min ETA ring)
  const pins = await locationStore.findNearbyPartners({
    lat,
    lng,
    anonymize: false,
    maxResults: 80,
    maxEtaMin: 35,
  });
  return {
    count: pins.length,
    city: null,
    scope: 'nearby',
    distanceKm: resolved.distanceKm,
  };
}

module.exports = {
  getAvailablePartnerCount,
  resolveCityFromLatLng,
  CITY_RADIUS_KM,
};
