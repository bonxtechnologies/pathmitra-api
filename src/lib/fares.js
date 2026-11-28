/**
 * Fare rules per vehicle category — the single place fares are worked out.
 * City ride & parcel: distance × per-km rate, never below the minimum fare.
 * Other city (MULTI_CITY): the first distance slab that covers the trip.
 * Other-city parcel: same per-km parcel fare, but the category must have outstation
 * slabs that cover the trip (empty slabs = that vehicle is off for other-city work).
 * Waiting at pickup (city ride & parcel): free minutes, then a rate per minute, paid to the partner.
 */

/** Buses keep their own timing and never charge waiting */
const NO_WAITING = new Set(['bus']);
const MAX_SLABS = 20;
/** Same threshold as the passenger app: different cities OR farther than this → outstation */
const OUTSTATION_KM = 50;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Valid, ascending slabs: [{ upToKm, fare }] */
function cleanSlabs(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  return input
    .map((s) => ({ upToKm: Math.round(num(s?.upToKm)), fare: Math.round(num(s?.fare)) }))
    .filter((s) => s.upToKm > 0 && s.fare >= 0 && !seen.has(s.upToKm) && seen.add(s.upToKm))
    .sort((a, b) => a.upToKm - b.upToKm)
    .slice(0, MAX_SLABS);
}

function maxOutstationKm(category) {
  const slabs = cleanSlabs(category.outstationSlabs);
  return slabs.length ? slabs[slabs.length - 1].upToKm : 0;
}

/** True when cities differ or straight-line km is over the outstation threshold */
function isOutstation({ fromCity, toCity, distanceKm } = {}) {
  const km = num(distanceKm);
  if (km > OUTSTATION_KM) return true;
  const a = String(fromCity || '').trim().toLowerCase();
  const b = String(toCity || '').trim().toLowerCase();
  return Boolean(a && b && a !== b);
}

/**
 * Whether this category may take an other-city trip of `distanceKm`.
 * MULTI_CITY and outstation parcels both require a covering outstation slab.
 */
function coversOutstation(category, distanceKm) {
  const slabs = cleanSlabs(category.outstationSlabs);
  if (!slabs.length) return false;
  return slabs.some((s) => num(distanceKm) <= s.upToKm);
}

/** ₹ for the trip, or null when no slab covers an other-city distance */
function fareFor(category, type, distanceKm, opts = {}) {
  const km = Math.max(0, num(distanceKm));
  if (type === 'MULTI_CITY') {
    const slab = cleanSlabs(category.outstationSlabs).find((s) => km <= s.upToKm);
    return slab ? slab.fare : null;
  }
  if (type === 'PARCEL') {
    // Other-city parcels keep parcel rates, but Bike/Auto stay off unless admin set slabs
    if (opts.outstation && !coversOutstation(category, km)) return null;
    return Math.round(Math.max(num(category.parcelMinFare), km * num(category.parcelPerKm)));
  }
  return Math.round(Math.max(num(category.minFare), km * num(category.perKmRate)));
}

/** { freeMin, perMin } or null when this trip never charges waiting */
function waitingRule(category, type) {
  if (type === 'MULTI_CITY' || NO_WAITING.has(category.slug)) return null;
  const perMin = num(category.waitPerMin);
  if (perMin <= 0) return null;
  return { freeMin: Math.max(0, Math.round(num(category.waitFreeMin))), perMin };
}

/** Chargeable minutes between arriving at pickup and starting the trip */
function waitingCharge(rule, arrivedAt, startedAt) {
  if (!rule || !arrivedAt) return { minutes: 0, amount: 0 };
  const waited = Math.ceil((new Date(startedAt || Date.now()) - new Date(arrivedAt)) / 60000);
  const minutes = Math.max(0, waited - rule.freeMin);
  return { minutes, amount: Math.round(minutes * rule.perMin) };
}

module.exports = {
  NO_WAITING,
  OUTSTATION_KM,
  cleanSlabs,
  maxOutstationKm,
  isOutstation,
  coversOutstation,
  fareFor,
  waitingRule,
  waitingCharge,
};
