/**
 * Route / road ETA — sparse Google Routes + Redis cache.
 */

const config = require('../config');
const breaker = require('../lib/breaker');
const { haversineKm, etaMinutesFromKm, DEFAULT_ROAD_FACTOR } = require('../lib/geo');
const { toCell } = require('../lib/h3Cells');
const cacheService = require('./cacheService');

function cacheKey(fromLat, fromLng, toLat, toLng, mode = 'DRIVE') {
  const a = toCell(fromLat, fromLng, 8);
  const b = toCell(toLat, toLng, 8);
  return `route:${mode}:${a}:${b}`;
}

async function roadEtaMinutes({
  fromLat,
  fromLng,
  toLat,
  toLng,
  rideType = 'CITY_RIDE',
  preferGoogle = false,
}) {
  const straightKm = haversineKm(fromLat, fromLng, toLat, toLng);
  const key = cacheKey(fromLat, fromLng, toLat, toLng);
  const cached = await cacheService.getRoute(key);
  // Re-fetch when we want a map polyline but an older haversine entry has none
  const cacheOk =
    cached?.durationMin != null &&
    !(preferGoogle && config.googleMapsApiKey && !cached.polyline);
  if (cacheOk) {
    return {
      etaMin: cached.durationMin,
      distanceKm: cached.distanceKm,
      source: cached.source || 'redis-cache',
      straightKm,
      polyline: cached.polyline || null,
    };
  }

  if (preferGoogle && config.googleMapsApiKey) {
    try {
      const google = await fetchGoogleRoute(fromLat, fromLng, toLat, toLng);
      if (google) {
        await cacheService.setRoute(key, { ...google, source: 'google' });
        return {
          etaMin: google.durationMin,
          distanceKm: google.distanceKm,
          source: 'google',
          straightKm,
          polyline: google.polyline,
        };
      }
    } catch (e) {
      console.warn('[routeService] Google Routes failed:', e.message);
    }
  }

  const etaMin = etaMinutesFromKm(straightKm, rideType, DEFAULT_ROAD_FACTOR);
  const distanceKm = Number((straightKm * DEFAULT_ROAD_FACTOR).toFixed(2));
  const approx = { durationMin: etaMin, distanceKm, polyline: null, source: 'haversine_road_factor' };
  // Don't overwrite a Google cache entry that already has a polyline
  if (!cached?.polyline) await cacheService.setRoute(key, approx);
  return { etaMin, distanceKm, source: 'haversine_road_factor', straightKm, polyline: null };
}

async function fetchGoogleRoute(fromLat, fromLng, toLat, toLng) {
  const url = 'https://routes.googleapis.com/directions/v2:computeRoutes';
  // Open breaker or timeout → caller falls back to straight-line distance × road factor
  const res = await breaker.fetch('google', url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': config.googleMapsApiKey,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: fromLat, longitude: fromLng } } },
      destination: { location: { latLng: { latitude: toLat, longitude: toLng } } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
      languageCode: 'en-IN',
      regionCode: 'IN',
      units: 'METRIC',
    }),
  }, 3500);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Routes API ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  const route = data.routes?.[0];
  if (!route) return null;
  const seconds = Number(String(route.duration || '0s').replace('s', '')) || 0;
  return {
    durationMin: Math.max(1, Math.round(seconds / 60)),
    distanceKm: Number(((route.distanceMeters || 0) / 1000).toFixed(2)),
    polyline: route.polyline?.encodedPolyline || null,
  };
}

async function estimateTripRoute(pickup, drop, rideType = 'CITY_RIDE') {
  return roadEtaMinutes({
    fromLat: pickup.lat,
    fromLng: pickup.lng,
    toLat: drop.lat,
    toLng: drop.lng,
    rideType,
    preferGoogle: Boolean(config.googleMapsApiKey),
  });
}

module.exports = {
  cacheKey,
  roadEtaMinutes,
  estimateTripRoute,
};
