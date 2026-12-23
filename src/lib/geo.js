/**
 * Geo helpers — haversine, ETA, adaptive ping policy.
 * Road ETA prefers cached Routes; falls back to haversine × road factor.
 */

const AVG_CITY_SPEED_KMH = {
  CITY_RIDE: 22,
  MULTI_CITY: 45,
  PARCEL: 20,
  DEFAULT: 22,
};

/** Typical road is longer than straight line (bridges, one-ways). */
const DEFAULT_ROAD_FACTOR = 1.35;

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Decode Google encoded polyline → [{ lat, lng }, ...]
 * @see https://developers.google.com/maps/documentation/utilities/polylinealgorithm
 */
function decodePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    coords.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return coords;
}

/**
 * Closest point on segment A→B to P (planar approx OK at city scale).
 * Returns { lat, lng, t } where t∈[0,1] is progress along the segment.
 */
function closestPointOnSegment(p, a, b) {
  const ax = a.lng;
  const ay = a.lat;
  const bx = b.lng;
  const by = b.lat;
  const px = p.lng;
  const py = p.lat;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 < 1e-18 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return { lat: ay + t * dy, lng: ax + t * dx, t };
}

/**
 * Distance (km) from a point to a polyline, plus progress 0..1 along the path.
 * @param {{lat:number,lng:number}} point
 * @param {Array<{lat:number,lng:number}>} path
 */
function distanceToPolylineKm(point, path) {
  if (!point || !Array.isArray(path) || path.length < 2) {
    return { distanceKm: Infinity, progress: 0, closest: null };
  }
  let bestDist = Infinity;
  let bestClosest = null;
  let bestProgress = 0;
  let cum = 0;
  const segLens = [];
  for (let i = 0; i < path.length - 1; i += 1) {
    const len = haversineKm(path[i].lat, path[i].lng, path[i + 1].lat, path[i + 1].lng);
    segLens.push(len);
    cum += len;
  }
  const total = cum || 1;
  let traveled = 0;
  for (let i = 0; i < path.length - 1; i += 1) {
    const a = path[i];
    const b = path[i + 1];
    const closest = closestPointOnSegment(point, a, b);
    const d = haversineKm(point.lat, point.lng, closest.lat, closest.lng);
    const progress = (traveled + closest.t * segLens[i]) / total;
    if (d < bestDist) {
      bestDist = d;
      bestClosest = closest;
      bestProgress = progress;
    }
    traveled += segLens[i];
  }
  return { distanceKm: bestDist, progress: bestProgress, closest: bestClosest };
}

function etaMinutesFromKm(distanceKm, rideType = 'CITY_RIDE', roadFactor = DEFAULT_ROAD_FACTOR) {
  const speed = AVG_CITY_SPEED_KMH[rideType] || AVG_CITY_SPEED_KMH.DEFAULT;
  const roadKm = Number(distanceKm) * roadFactor;
  return Math.max(1, Math.round((roadKm / speed) * 60));
}

/**
 * Adaptive location ping interval (seconds) — partner app should follow this.
 * Cuts GPS + server load vs fixed 1s pings.
 */
function adaptivePingSeconds({ isOnline, onTrip, speedMps = 0, status } = {}) {
  if (!isOnline) return 60;
  if (onTrip || ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'].includes(status)) {
    return 2;
  }
  // Idle online
  if (speedMps < 1) return 25;
  return 12;
}

/** Persist sampled trip points to Postgres at most this often (ms). */
const LOCATION_DB_SAMPLE_MS = 30_000;

/** Min gap between accepted partner location writes to hot store (ms). */
const LOCATION_HOT_MIN_MS = 1_500;

module.exports = {
  AVG_CITY_SPEED_KMH,
  DEFAULT_ROAD_FACTOR,
  haversineKm,
  decodePolyline,
  closestPointOnSegment,
  distanceToPolylineKm,
  etaMinutesFromKm,
  adaptivePingSeconds,
  LOCATION_DB_SAMPLE_MS,
  LOCATION_HOT_MIN_MS,
};
