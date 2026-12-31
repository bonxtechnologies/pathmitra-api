const express = require('express');
const prisma = require('../config/db');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');
const cacheService = require('../services/cacheService');
const redis = require('../config/redis');
const config = require('../config');
const { DEFAULTS: settingsDefaults } = require('../services/settingsService');
const siteContentDefaults = require('../lib/siteContentDefaults');
const fares = require('../lib/fares');
const cache = require('../lib/cache');
const { isHttpsUrl, isSafeLink } = require('../lib/settingsValidation');
const { normalizePartnerRewards } = require('../lib/partnerRewardsDefaults');
const { normalizeIncentives } = require('../lib/incentiveDefaults');

const router = express.Router();

router.get('/categories', async (req, res, next) => {
  try {
    const cached = await cacheService.getCategories();
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return success(res, cached);
    }
    const categories = await prisma.vehicleCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    await cacheService.setCategories(categories);
    res.setHeader('X-Cache', 'MISS');
    return success(res, categories);
  } catch (e) {
    next(e);
  }
});

/** Legacy alias used by older clients */
router.get('/', async (req, res, next) => {
  try {
    const cached = await cacheService.getCategories();
    if (cached) return success(res, cached);
    const categories = await prisma.vehicleCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    await cacheService.setCategories(categories);
    return success(res, categories);
  } catch (e) {
    next(e);
  }
});

const DEFAULT_BRAND = {
  company: 'Path Mitra India',
  passengerApp: 'Path Mitra Passenger',
  partnerApp: 'Path Mitra Partner',
  supportPhone: '',
  supportEmail: '',
  whatsappNumber: '',
  emergencyNumber: '112',
  address: '',
  workingHours: '',
  websiteUrl: 'https://pathmitraindia.com',
  termsUrl: 'https://pathmitraindia.com/terms',
  privacyUrl: 'https://pathmitraindia.com/privacy',
  playStorePassenger: '',
  appStorePassenger: '',
  playStorePartner: '',
  appStorePartner: '',
  facebookUrl: '',
  instagramUrl: '',
  xUrl: '',
  linkedinUrl: '',
  youtubeUrl: '',
  /** Comma-separated; empty = cities that have pickup points or partners */
  cities: '',
};
const ANNOUNCEMENT_PLACES = ['web', 'passenger', 'partner'];

const objectValue = (row) => (row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? row.value : {});

/**
 * Everything the landing page and both apps show that is managed from the admin panel:
 * brand & contacts, store links, socials, announcement, services with fares, cities, refund rules.
 * `version` changes whenever any of it changes, so clients can refresh cheaply.
 */
router.get('/app-config', async (req, res, next) => {
  try {
    const data = await cache.wrap('cfg:app-config', config.cache.appConfigTtlSec, buildAppConfig, {
      l1Sec: config.cache.appConfigTtlSec ? 5 : 0,
    });
    res.setHeader('Cache-Control', 'public, max-age=60');
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

async function buildAppConfig() {
  const [rows, categories, pointCities, driverCities] = await Promise.all([
    prisma.systemSetting.findMany({
      where: {
        key: { in: ['brand', 'announcement', 'routeTrips', 'kyc', 'content', 'fees', 'rateCard', 'partnerRewards', 'incentives'] },
      },
    }),
    prisma.vehicleCategory.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.pickupPoint.findMany({ where: { isActive: true }, distinct: ['city'], select: { city: true } }),
    prisma.driver.findMany({ where: { kycStatus: 'APPROVED', city: { not: null } }, distinct: ['city'], select: { city: true }, take: 100 }),
  ]);
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
  const saved = objectValue(byKey.brand);
  const brand = { ...DEFAULT_BRAND };
  for (const key of Object.keys(DEFAULT_BRAND)) {
    if (typeof saved[key] !== 'string' || !saved[key].trim()) continue;
    const v = saved[key].trim();
    // Links reach every website visitor — anything that is not https:// is dropped
    if (/Url$|^playStore|^appStore/.test(key) && !isHttpsUrl(v)) continue;
    brand[key] = v;
  }
  const rewritePublicHost = (url) =>
    String(url || '').replace(/^https:\/\/(?:www\.)?pathmitra\.in(?=\/|$)/i, 'https://pathmitraindia.com');
  brand.websiteUrl = rewritePublicHost(brand.websiteUrl) || DEFAULT_BRAND.websiteUrl;
  brand.termsUrl = rewritePublicHost(brand.termsUrl) || DEFAULT_BRAND.termsUrl;
  brand.privacyUrl = rewritePublicHost(brand.privacyUrl) || DEFAULT_BRAND.privacyUrl;

  const a = objectValue(byKey.announcement);
  const announcement = a.active && String(a.text || '').trim()
    ? {
        text: String(a.text).trim().slice(0, 200),
        link: a.link && isSafeLink(a.link) ? rewritePublicHost(String(a.link).trim()) : null,
        tone: ['info', 'success', 'warning'].includes(a.tone) ? a.tone : 'info',
        places: Array.isArray(a.places) ? a.places.filter((p) => ANNOUNCEMENT_PLACES.includes(p)) : ANNOUNCEMENT_PLACES,
      }
    : null;

  const listed = brand.cities.split(',').map((c) => c.trim()).filter(Boolean);
  const cities = listed.length
    ? listed
    : [...new Set([...pointCities, ...driverCities].map((r) => r.city?.trim()).filter(Boolean))].sort();

  const services = categories
    .filter((c) => c.slug !== 'bus' && !String(c.slug || '').includes('truck'))
    .map((c) => ({
      slug: c.slug,
      name: c.name,
      description: c.description,
      minFare: c.minFare,
      perKmRate: c.perKmRate,
      waiting: fares.waitingRule(c, 'CITY_RIDE'),
      outstationSlabs: fares.cleanSlabs(c.outstationSlabs),
      parcelMinFare: c.parcelMinFare,
      parcelPerKm: c.parcelPerKm,
      parcelMaxKg: c.parcelMaxKg,
    }));

  const route = objectValue(byKey.routeTrips);
  const feesSaved = objectValue(byKey.fees);
  const feesDefaults = settingsDefaults.fees || {};
  const fees = {
    cancellationFee: Number(feesSaved.cancellationFee ?? feesDefaults.cancellationFee ?? 20),
    multiCityCancellationFee: Number(
      feesSaved.multiCityCancellationFee ?? feesDefaults.multiCityCancellationFee ?? 50
    ),
    passengerNoShowFee: Number(feesSaved.passengerNoShowFee ?? feesDefaults.passengerNoShowFee ?? 20),
    cancelGraceMin: Number(feesSaved.cancelGraceMin ?? feesDefaults.cancelGraceMin ?? 3),
  };
  const rateCardSaved = objectValue(byKey.rateCard);
  const rateCardDefaults = settingsDefaults.rateCard || {};
  const rateCard = {
    peakSurgeMax: Number(rateCardSaved.peakSurgeMax ?? rateCardDefaults.peakSurgeMax ?? 1.5),
    peakWindows: String(rateCardSaved.peakWindows ?? rateCardDefaults.peakWindows ?? ''),
    nightPct: Number(rateCardSaved.nightPct ?? rateCardDefaults.nightPct ?? 20),
    nightWindow: String(rateCardSaved.nightWindow ?? rateCardDefaults.nightWindow ?? ''),
    longPickupKm: Number(rateCardSaved.longPickupKm ?? rateCardDefaults.longPickupKm ?? 2),
    longPickupPerKm: Number(rateCardSaved.longPickupPerKm ?? rateCardDefaults.longPickupPerKm ?? 5),
    baseIncludedKm: Number(rateCardSaved.baseIncludedKm ?? rateCardDefaults.baseIncludedKm ?? 2),
  };
  const kycSaved = objectValue(byKey.kyc);
  const kycMode = String(kycSaved.verificationMode || settingsDefaults.kyc.verificationMode || 'MANUAL').toUpperCase();
  const contentSaved = objectValue(byKey.content);
  const content = {
    ...siteContentDefaults,
    ...contentSaved,
    apps: { ...siteContentDefaults.apps, ...(contentSaved.apps || {}) },
    heroFeatures: Array.isArray(contentSaved.heroFeatures) ? contentSaved.heroFeatures : siteContentDefaults.heroFeatures,
    howSteps: Array.isArray(contentSaved.howSteps) ? contentSaved.howSteps : siteContentDefaults.howSteps,
    safetyItems: Array.isArray(contentSaved.safetyItems) ? contentSaved.safetyItems : siteContentDefaults.safetyItems,
    whyItems: Array.isArray(contentSaved.whyItems) ? contentSaved.whyItems : siteContentDefaults.whyItems,
    faqs: Array.isArray(contentSaved.faqs) && contentSaved.faqs.length
      ? contentSaved.faqs
      : siteContentDefaults.faqs,
  };
  const partnerRewards = normalizePartnerRewards(objectValue(byKey.partnerRewards));
  const incentives = normalizeIncentives(objectValue(byKey.incentives));
  const stamps = [...rows.map((r) => r.updatedAt?.getTime() || 0), ...categories.map((c) => c.updatedAt?.getTime() || 0)];
  const version = `${Math.max(0, ...stamps)}-${categories.length}-${cities.length}-${kycMode}-${partnerRewards.offers.length}-${incentives.enabled ? 1 : 0}`;

  return {
    ...brand,
    cities,
    announcement,
    partnerRewards,
    incentives,
    services,
    routeTrips: {
      refundRules: Array.isArray(route.refundRules) ? route.refundRules : settingsDefaults.routeTrips.refundRules,
      seatRatePerKm: Number(route.seatRatePerKm ?? settingsDefaults.routeTrips.seatRatePerKm),
      minSeatFare: Number(route.minSeatFare ?? settingsDefaults.routeTrips.minSeatFare),
      maxAskMarkupPct: Number(route.maxAskMarkupPct ?? settingsDefaults.routeTrips.maxAskMarkupPct),
      flexiblePinRadiusKm: Number(route.flexiblePinRadiusKm ?? settingsDefaults.routeTrips.flexiblePinRadiusKm),
      boardRadiusKm: Number(route.boardRadiusKm ?? settingsDefaults.routeTrips.boardRadiusKm),
    },
    fees,
    rateCard,
    kyc: {
      verificationMode: kycMode === 'DIGILOCKER' ? 'DIGILOCKER' : 'MANUAL',
    },
    content,
    minWithdrawal: config.payouts.minWithdrawal,
    wallet: {
      topupMin: config.wallet?.topupMin || 1,
      topupMax: config.wallet?.topupMax || 50000,
      quickAmounts:
        Array.isArray(config.wallet?.quickAmounts) && config.wallet.quickAmounts.length
          ? config.wallet.quickAmounts
          : [100, 200, 500, 1000],
    },
    version,
  };
}

/** Offers a passenger can use right now — Redis-cached (~60s) */
router.get('/coupons', authenticate, async (req, res, next) => {
  try {
    const cached = await cacheService.getActiveCoupons();
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return success(res, cached);
    }
    const now = new Date();
    const coupons = await prisma.coupon.findMany({
      where: { isActive: true, validFrom: { lte: now }, validTo: { gte: now } },
      orderBy: { validTo: 'asc' },
      take: 50,
    });
    const payload = coupons
      .filter((c) => c.usageLimit == null || c.usedCount < c.usageLimit)
      .map((c) => ({
        code: c.code,
        description: c.description,
        discountType: c.discountType,
        discountValue: c.discountValue,
        maxDiscount: c.maxDiscount,
        minFare: c.minFare,
        validTo: c.validTo,
      }));
    await cacheService.setActiveCoupons(payload);
    res.setHeader('X-Cache', 'MISS');
    return success(res, payload);
  } catch (e) {
    next(e);
  }
});

router.post('/complaints', authenticate, async (req, res, next) => {
  try {
    const subject = String(req.body.subject || '').trim().slice(0, 120);
    const description = String(req.body.description || '').trim().slice(0, 2000);
    if (!subject || !description) return fail(res, 'Subject and description are required');
    let rideId = req.body.rideId || null;
    if (rideId) {
      const ride = await prisma.ride.findUnique({ where: { id: rideId }, include: { customer: true, driver: true } });
      const mine = ride && (ride.customer?.userId === req.user.id || ride.driver?.userId === req.user.id);
      if (!mine) rideId = null;
    }
    const complaint = await prisma.complaint.create({
      data: { userId: req.user.id, rideId, subject, description },
    });
    return success(res, complaint, 'Complaint submitted', 201);
  } catch (e) {
    next(e);
  }
});

router.get('/complaints/mine', authenticate, async (req, res, next) => {
  try {
    const items = await prisma.complaint.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return success(res, items);
  } catch (e) {
    next(e);
  }
});

const NOTIF_RIDE_TYPES = new Set([
  'RIDE',
  'RIDE_REQUEST',
  'ROUTE_BOOKING',
  'ROUTE_TRIP',
  'CORRIDOR_REQUEST',
  'CORRIDOR_DEMAND',
  'SOS',
  'PARCEL',
  'RELIABILITY',
  'KYC',
  'REMINDER',
  'COMPLAINT',
]);
const NOTIF_PAYMENT_TYPES = new Set([
  'WALLET',
  'WITHDRAWAL',
  'RIDE_DEBIT',
  'RIDE_CREDIT',
  'REFUND',
  'COMMISSION',
  'EARNING',
  'ADMIN_ADJUSTMENT',
  'PAYOUT',
  'REFERRAL',
  'INCENTIVE',
]);
const NOTIF_OFFER_TYPES = new Set(['OFFER', 'BROADCAST', 'PROMO', 'PROMOTION']);

const NOTIFICATION_KEEP_MS = 30 * 86400000;

function notificationInboxWhere(userId) {
  return {
    userId,
    createdAt: { gte: new Date(Date.now() - NOTIFICATION_KEEP_MS) },
    // Chat and incoming calls are push-only — hide any legacy inbox rows
    NOT: {
      OR: [
        { data: { path: ['type'], equals: 'RIDE_CHAT' } },
        { data: { path: ['type'], equals: 'IN_APP_CALL' } },
      ],
    },
  };
}

function notificationCategory(row) {
  const data = row?.data && typeof row.data === 'object' ? row.data : {};
  const type = String(data.type || '').toUpperCase();
  if (NOTIF_PAYMENT_TYPES.has(type)) return 'PAYMENTS';
  if (NOTIF_OFFER_TYPES.has(type)) return 'OFFERS';
  if (NOTIF_RIDE_TYPES.has(type)) return 'RIDES';
  const i18nKey = `${data.i18nTitleKey || ''} ${data.i18nBodyKey || ''}`;
  if (
    /notify\.(payment|wallet|referral|incentive|partner\.(earning|payout))/i.test(i18nKey)
  ) {
    return 'PAYMENTS';
  }
  if (/notify\.(route|ride|corridor|parcel|sos)/i.test(i18nKey)) return 'RIDES';
  const text = `${row.title || ''} ${row.body || ''}`;
  if (/offer|invite|coupon|promo|broadcast/i.test(text)) return 'OFFERS';
  // Money copy before ride/trip — e.g. "Trip earning" must count as PAYMENTS
  if (
    /wallet|top.?up|refund|payment|paid|received|payout|withdraw|earning|commission|incentive|referral|₹\s*\d/i.test(
      text
    )
  ) {
    return 'PAYMENTS';
  }
  if (/ride|trip|partner|nearby|arriv|booking|corridor|parcel|sos/i.test(text)) return 'RIDES';
  return 'OTHER';
}

router.get('/notifications/summary', authenticate, async (req, res, next) => {
  try {
    const rows = await prisma.notification.findMany({
      where: notificationInboxWhere(req.user.id),
      select: { isRead: true, data: true, title: true, body: true },
    });
    const summary = { ALL: rows.length, RIDES: 0, PAYMENTS: 0, OFFERS: 0, UNREAD: 0 };
    for (const row of rows) {
      if (!row.isRead) summary.UNREAD += 1;
      const cat = notificationCategory(row);
      if (cat === 'RIDES' || cat === 'PAYMENTS' || cat === 'OFFERS') summary[cat] += 1;
    }
    return success(res, summary);
  } catch (e) {
    next(e);
  }
});

router.get('/notifications', authenticate, async (req, res, next) => {
  try {
    const where = notificationInboxWhere(req.user.id);
    // Next page: ?before=<createdAt of the last row shown>
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) {
      where.createdAt = { ...where.createdAt, lt: before };
    }
    const items = await prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(Number(req.query.limit) || 50, 100),
    });
    const { enrichNotificationVehicles } = require('../lib/enrichNotificationVehicles');
    const withVehicles = await enrichNotificationVehicles(items);
    // Keys-only present (O(1)/row). Push language stays send-time Customer.locale.
    const { localeFromReq, getUserLocale } = require('../lib/i18n');
    const { presentNotifications } = require('../lib/presentNotification');
    const locale = req.locale || (await getUserLocale(req.user.id)) || localeFromReq(req);
    return success(res, presentNotifications(withVehicles, locale));
  } catch (e) {
    next(e);
  }
});

router.post('/notifications/read', authenticate, async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const result = await prisma.notification.updateMany({
      where: { userId: req.user.id, isRead: false, ...(ids && { id: { in: ids } }) },
      data: { isRead: true },
    });
    return success(res, { updated: result.count });
  } catch (e) {
    next(e);
  }
});

router.get('/redis/stats', authenticate, async (req, res) => {
  if (!req.can('settings.view')) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  return success(res, redis.stats());
});

module.exports = router;
