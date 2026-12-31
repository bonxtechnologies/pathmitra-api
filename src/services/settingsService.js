/**
 * Typed SystemSetting reads with defaults. Admin → Settings saves the same keys.
 */
const prisma = require('../config/db');
const config = require('../config');
const cache = require('../lib/cache');
const siteContentDefaults = require('../lib/siteContentDefaults');
const { partnerRewardsDefaults } = require('../lib/partnerRewardsDefaults');
const { incentiveDefaults } = require('../lib/incentiveDefaults');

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
    /** Bike/Auto/E-Rick: first this many km from the stop/route are included in the parcel fare */
    parcelFreeDetourKm: 0.5,
    /** Bike/Auto/E-Rick: still offered up to this km from the stop; extra km beyond parcelFreeDetourKm is charged */
    parcelDetourMaxKm: 3,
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
    /** Corridor match: ask fare ≥ system stretch × this (blocks ₹1 underpay) */
    minAskFloorPct: 1,
    /** Hitch radius to trip road polyline (Home Where-to / Instant live) — km */
    hitchRadiusKm: 1,
    /**
     * Minutes before departAt when Start is allowed (0 = only at/after departAt).
     * Reminder popup/push always fire at/after depart — not early.
     */
    startWindowMin: 0,
    /** Car: extra fee when pickup is off stop but within hitchRadiusKm of polyline */
    carPickupSurcharge: 20,
    /** When bus seatsLeft=0, allow standing even if standingTotal was 0 */
    standingWhenSeatsEmpty: true,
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
    partnerCancelPenalty: 100,
    partnerCancelPenaltyHours: 12,
    /** After due departAt, still send the once-off start push for this many minutes (housekeeping) */
    partnerStartRemindMin: 180,
    /** Push passengers once when still SCHEDULED this many minutes past departAt */
    lateStartNotifyMin: 15,
    /** Auto SCHEDULED→RUNNING when GPS leaves origin within the start window */
    softStartEnabled: true,
    /** Metres from origin stop before soft-start may fire */
    softStartLeaveRadiusM: 300,
  },
  approvals: {
    payoutThreshold: 5000,
  },
  safety: {
    /** Phones that get an SMS for every SOS */
    onCallPhones: [],
    sosPingSeconds: 5,
    /**
     * Car safety selfies (city + other-city instant rides, and scheduled car trips).
     * Bike, scooter, auto, e-rick, bus never.
     */
    multiCitySelfieRequired: true,
    /** Preferred: only these slugs require selfies */
    multiCitySelfieAllowSlugs: ['car', 'taxi', 'cab'],
    /** Legacy exclude list — still applied after allow-list when present */
    multiCitySelfieExcludeSlugs: ['bus', 'bike', 'scooter', 'auto', 'e-rick', 'erick', 'erickshaw'],
    /**
     * In-trip voice recording (passenger + partner), car only while IN_PROGRESS.
     */
    voiceRecordingEnabled: true,
    voiceRecordingAllowSlugs: ['car', 'taxi', 'cab'],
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
    /** Fallback SEARCHING timeout (minutes) when type-specific unset */
    searchTimeoutMin: 8,
    searchTimeoutMinCity: 1,
    searchTimeoutMinMulti: 8,
    searchTimeoutMinParcel: 1,
    /**
     * Once per ride: push passenger when assigned partner is within this km of pickup
     * (ASSIGNED / DRIVER_ARRIVING). Default 3 km per client safety requirement.
     */
    approachNotifyKm: 3,
    /** Partner must leave ASSIGNED (Going / Arrived) or move toward stop within this many seconds */
    acceptResponseSec: 90,
    /** After ARRIVED: free wait uses category waiting rule; then this grace (min) before passenger no-show */
    noShowGraceMin: 3,
    /** Passenger near agreed stop (km) counts as present for partner-no-show claims */
    passengerPresentKm: 0.25,
    /** Partner ARRIVED must be within this km of agreed pickup/stop */
    arriveRadiusKm: 0.3,
    /** Strikes before partner is forced offline */
    strikeBlockAfter: 3,
    /** Hours partner stays blocked after hitting strike threshold */
    strikeBlockHours: 24,
  },
  /** Cancel / no-show fees (charged on fault) */
  fees: {
    cancellationFee: 20,
    multiCityCancellationFee: 50,
    passengerNoShowFee: 20,
    /** Free wait before passenger cancel fee applies (mins after partner arrived) */
    cancelGraceMin: 3,
    waitingChargeEnabled: true,
    gstPct: 0,
    driverWithdrawalMin: 1000,
  },
  /**
   * Partner Rate Card “Extra Earnings” display (not yet applied in fare math).
   * Admin can tune copy/numbers; apps read via /api/app-config and /api/drivers/rate-card.
   */
  rateCard: {
    peakSurgeMax: 1.5,
    peakWindows: '7 AM - 11 AM, 5 PM - 9 PM',
    nightPct: 20,
    nightWindow: '11 PM - 5 AM',
    longPickupKm: 2,
    longPickupPerKm: 5,
    /** Included km shown as “Base Fare / First X km” when > 0 (city hail display only) */
    baseIncludedKm: 2,
  },
  retention: {
    rideLocationDays: 180,
    adminSessionIdleHours: 12,
    /** Inbox notifications older than this are removed for passengers, partners, and admin sends */
    notificationDays: 30,
  },
  /**
   * Partner app Rewards cards + detail pages (health / accident / medicine).
   * Editable from Admin → Settings → Partner rewards.
   */
  partnerRewards: { ...partnerRewardsDefaults },
  /**
   * Partner ride-milestone incentives (daily / weekly / bonus) credited to wallet.
   * Editable from Admin → Settings → Incentives.
   */
  incentives: { ...incentiveDefaults },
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
