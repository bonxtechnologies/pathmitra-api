/**
 * Route / road ETA — Google Routes when keyed, else OSRM for road polylines, else haversine.
 */

const config = require('../config');
const breaker = require('../lib/breaker');
const { haversineKm, etaMinutesFromKm, DEFAULT_ROAD_FACTOR } = require('../lib/geo');
const cacheService = require('./cacheService');

function cacheKey(fromLat, fromLng, toLat, toLng, mode = 'DRIVE') {
  // ~11 m — H3 res 8 reused a neighbor’s road path, so partner and passenger maps diverged
  const a = `${Number(fromLat).toFixed(4)},${Number(fromLng).toFixed(4)}`;
  const b = `${Number(toLat).toFixed(4)},${Number(toLng).toFixed(4)}`;
  return `route:${mode}:${a}:${b}`;
}

async function roadEtaMinutes({
  fromLat,
  fromLng,
  toLat,
  toLng,
  rideType = 'CITY_RIDE',
  preferGoogle = false,
  /** Passenger map needs a road polyline — refresh cache when missing */
  needPolyline = false,
}) {
  const straightKm = haversineKm(fromLat, fromLng, toLat, toLng);
  const key = cacheKey(fromLat, fromLng, toLat, toLng);
  const cached = await cacheService.getRoute(key);
  // Re-fetch when we want a map polyline but an older haversine entry has none
  const cacheOk =
    cached?.durationMin != null &&
    !(needPolyline && !cached.polyline) &&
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
      if (google?.polyline) {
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

  // Dev / Render without Google key (or Google failed): still return road-following geometry
  if (needPolyline || !cached?.polyline) {
    try {
      const osrm = await fetchOsrmRoute(fromLat, fromLng, toLat, toLng);
      if (osrm?.polyline) {
        await cacheService.setRoute(key, { ...osrm, source: 'osrm' });
        return {
          etaMin: osrm.durationMin,
          distanceKm: osrm.distanceKm,
          source: 'osrm',
          straightKm,
          polyline: osrm.polyline,
        };
      }
    } catch (e) {
      console.warn('[routeService] OSRM failed:', e.message);
    }
  }

  const etaMin = etaMinutesFromKm(straightKm, rideType, DEFAULT_ROAD_FACTOR);
  const distanceKm = Number((straightKm * DEFAULT_ROAD_FACTOR).toFixed(2));
  const approx = { durationMin: etaMin, distanceKm, polyline: null, source: 'haversine_road_factor' };
  // Don't overwrite a Google/OSRM cache entry that already has a polyline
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

/** Public OSRM — road polyline when GOOGLE_MAPS_API_KEY is unset (e.g. Render demo). */
async function fetchOsrmRoute(fromLat, fromLng, toLat, toLng) {
  const url =
    `https://router.project-osrm.org/route/v1/driving/` +
    `${fromLng},${fromLat};${toLng},${toLat}` +
    `?overview=full&geometries=polyline`;
  const res = await breaker.fetch('osrm', url, { method: 'GET' }, 4000);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OSRM ${res.status}: ${text.slice(0, 160)}`);
  }
  const data = await res.json();
  const route = data?.routes?.[0];
  if (data?.code !== 'Ok' || !route?.geometry) return null;
  return {
    durationMin: Math.max(1, Math.round((route.duration || 0) / 60)),
    distanceKm: Number(((route.distance || 0) / 1000).toFixed(2)),
    polyline: route.geometry,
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
    needPolyline: true,
  });
}

module.exports = {
  cacheKey,
  roadEtaMinutes,
  estimateTripRoute,
};
