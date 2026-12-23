/**
 * Fare rules per vehicle category — the single place fares are worked out.
 * City ride & parcel: distance × per-km rate, never below the minimum fare.
 * Other city (MULTI_CITY): the first distance slab that covers the trip.
 * Parcel (city or other-city): always parcelMinFare / parcelPerKm — capacity is
 * gated by parcelMaxKg, not by outstation slabs.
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

/**
 * True when the trip is outstation.
 * Distance always wins over OUTSTATION_KM; city labels only count on longer hops
 * (same rule as the passenger app) so a short same-metro trip is never billed
 * as MULTI_CITY just because geocoder cities differ or draft defaults leak in.
 */
function isOutstation({ fromCity, toCity, distanceKm } = {}) {
  const km = num(distanceKm);
  if (km > OUTSTATION_KM) return true;
  const a = String(fromCity || '').trim().toLowerCase();
  const b = String(toCity || '').trim().toLowerCase();
  return Boolean(a && b && a !== b && km > 30);
}

/**
 * Whether this category may take an other-city MULTI_CITY trip of `distanceKm`.
 * Parcels do not use this — they use parcelMaxKg + parcel rates.
 */
function coversOutstation(category, distanceKm) {
  const slabs = cleanSlabs(category.outstationSlabs);
  if (!slabs.length) return false;
  return slabs.some((s) => num(distanceKm) <= s.upToKm);
}

/**
 * ₹ for the trip, or null when no slab covers an other-city MULTI_CITY distance.
 * openDestination (Personal Ride): never block — beyond slabs extrapolate with perKmRate,
 * or use city distance pricing if the category has no slabs.
 */
function fareFor(category, type, distanceKm, opts = {}) {
  const km = Math.max(0, num(distanceKm));
  if (type === 'MULTI_CITY') {
    const slabs = cleanSlabs(category.outstationSlabs);
    const slab = slabs.find((s) => km <= s.upToKm);
    if (slab) return slab.fare;
    if (opts.openDestination) {
      if (slabs.length) {
        const last = slabs[slabs.length - 1];
        const extraKm = Math.max(0, km - last.upToKm);
        return Math.round(last.fare + extraKm * num(category.perKmRate));
      }
      return Math.round(Math.max(num(category.minFare), km * num(category.perKmRate)));
    }
    return null;
  }
  if (type === 'PARCEL') {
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
