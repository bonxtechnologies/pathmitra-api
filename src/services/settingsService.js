/**
 * Typed SystemSetting reads with defaults. Admin → Settings saves the same keys.
 */
const prisma = require('../config/db');
const config = require('../config');
const cache = require('../lib/cache');
const siteContentDefaults = require('../lib/siteContentDefaults');

const DEFAULTS = {
  /** Landing + apps marketing copy (legal / static chrome stays in clients) */
  content: { ...siteContentDefaults },
  /** Scheduled route trips (junction to junction) */
  routeTrips: {
    seatRatePerKm: 1.6,
    minSeatFare: 30,
    /** Partner may move each stretch fare within suggested × [minFactor, maxFactor] */
    minFactor: 0.8,
    maxFactor: 1.3,
    roadFactor: 1.25,
    commissionPct: 8,
    parcelBase: 40,
    parcelPerKg: 10,
    parcelPerKm: 0.6,
    maxSeats: 12,
    maxStops: 10,
    publishDaysAhead: 14,
    recurringDaysAhead: 7,
    boardRadiusKm: 8,
    /**
     * When a RUNNING scheduled trip’s vehicle comes within this distance of a
     * passenger’s pickup (bus stop, or flexible pin for bike/auto/e-rick),
     * push-notify that passenger once on their phone.
     */
    approachNotifyKm: 3,
    /**
     * Bus “board soon” / near-now: only show live or imminent buses whose
     * boarding-stop ETA is ≤ this many minutes (client: Ola-like city bus).
     */
    nearNowMaxMin: 30,
    /** Standing (without seat) fare as a fraction of seated stretch fare — bus only */
    standingFareFactor: 0.7,
    /** Default max standing spots when partner publishes a bus (0 = off until set) */
    maxStanding: 20,
    allowPrivateVehicles: true,
    /** Corridor match: partner ask fare ≤ system stretch × (1 + this) */
    maxAskMarkupPct: 0.1,
    /** Bike / Auto / E-Rick may use a map pin within this radius of a stop */
    flexiblePinRadiusKm: 3,
    /** Category slugs allowed to use flexible pins (Car/Bus stay on fixed points) */
    flexiblePinCategories: ['bike', 'auto', 'e-rick', 'erick', 'erickshaw'],
    /** How long a corridor request stays pending before expiry (minutes) */
    requestTtlMin: 30,
    /** Passenger refund: first matching rule by hours before boarding */
    refundRules: [
      { minHours: 12, refundPct: 100, fee: 10 },
      { minHours: 2, refundPct: 50, fee: 0 },
    ],
    /** Debited from the partner when they cancel a trip with bookings this close to departure */
    partnerCancelPenalty: 50,
    partnerCancelPenaltyHours: 12,
  },
  approvals: {
    payoutThreshold: 5000,
  },
  safety: {
    /** Phones that get an SMS for every SOS */
    onCallPhones: [],
    sosPingSeconds: 5,
    /**
     * Other-city safety selfies (instant MULTI_CITY + scheduled corridor / route trips).
     * City rides never. Only car / auto (allow-list). Bike, e-rick, bus never.
     */
    multiCitySelfieRequired: true,
    /** Preferred: only these slugs require selfies */
    multiCitySelfieAllowSlugs: ['car', 'auto', 'taxi', 'cab'],
    /** Legacy exclude list — still applied after allow-list when present */
    multiCitySelfieExcludeSlugs: ['bus', 'bike', 'e-rick', 'erick', 'erickshaw'],
    /**
     * In-trip voice recording (passenger + partner), car / auto only while IN_PROGRESS.
     */
    voiceRecordingEnabled: true,
    voiceRecordingAllowSlugs: ['car', 'auto', 'taxi', 'cab'],
  },
  /**
   * Partner KYC identity path (Aadhaar / DL).
   * MANUAL — camera / gallery photos; admin reviews (24h message).
   * DIGILOCKER — DigiLocker consent for Aadhaar / DL; UI follows DigiLocker response.
   * RC, insurance, vehicle photo and selfie stay photo upload in both modes.
   */
  kyc: {
    verificationMode: 'MANUAL',
  },
  /** Instant city / multi-city / parcel ride behaviour */
  rides: {
    /** Auto-cancel SEARCHING with no partner after this many minutes; passenger is notified */
    searchTimeoutMin: 15,
    /**
     * Once per ride: push passenger when assigned partner is within this km of pickup
     * (ASSIGNED / DRIVER_ARRIVING). Default 3 km per client safety requirement.
     */
    approachNotifyKm: 3,
  },
  retention: {
    rideLocationDays: 180,
    adminSessionIdleHours: 12,
    /** Read inbox notifications older than this are removed (unread ones stay) */
    notificationDays: 120,
  },
};

const settingKey = (key) => `cfg:setting:${key}`;

/** Read on almost every request (auth idle time, fees, route rules) — cached in Redis plus a 10 s copy per process */
async function get(key) {
  const saved = await cache.wrap(
    settingKey(key),
    config.cache.settingsTtlSec,
    async () => {
      const row = await prisma.systemSetting.findUnique({ where: { key } });
      return row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? row.value : {};
    },
    { l1Sec: config.cache.settingsTtlSec ? 10 : 0 }
  );
  return { ...(DEFAULTS[key] || {}), ...(saved || {}) };
}

/** After a setting is saved: drop it and the public app config that is built from it */
async function invalidate(key) {
  await cache.forget(settingKey(key), 'cfg:app-config');
}

module.exports = { DEFAULTS, get, invalidate };
