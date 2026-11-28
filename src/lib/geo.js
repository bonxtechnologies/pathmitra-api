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
    if (speedMps < 1) return 20;
    return 4;
  }
  // Idle online
  if (speedMps < 1) return 25;
  return 12;
}

/** Persist sampled trip points to Postgres at most this often (ms). */
const LOCATION_DB_SAMPLE_MS = 30_000;

/** Min gap between accepted partner location writes to hot store (ms). */
const LOCATION_HOT_MIN_MS = 2_500;

module.exports = {
  AVG_CITY_SPEED_KMH,
  DEFAULT_ROAD_FACTOR,
  haversineKm,
  etaMinutesFromKm,
  adaptivePingSeconds,
  LOCATION_DB_SAMPLE_MS,
  LOCATION_HOT_MIN_MS,
};
