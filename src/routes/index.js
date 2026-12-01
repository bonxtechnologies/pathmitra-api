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
  websiteUrl: 'https://pathmitra.in',
  termsUrl: 'https://pathmitra.in/terms',
  privacyUrl: 'https://pathmitra.in/privacy',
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
    prisma.systemSetting.findMany({ where: { key: { in: ['brand', 'announcement', 'routeTrips', 'kyc', 'content'] } } }),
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

  const a = objectValue(byKey.announcement);
  const announcement = a.active && String(a.text || '').trim()
    ? {
        text: String(a.text).trim().slice(0, 200),
        link: a.link && isSafeLink(a.link) ? String(a.link).trim() : null,
        tone: ['info', 'success', 'warning'].includes(a.tone) ? a.tone : 'info',
        places: Array.isArray(a.places) ? a.places.filter((p) => ANNOUNCEMENT_PLACES.includes(p)) : ANNOUNCEMENT_PLACES,
      }
    : null;

  const listed = brand.cities.split(',').map((c) => c.trim()).filter(Boolean);
  const cities = listed.length
    ? listed
    : [...new Set([...pointCities, ...driverCities].map((r) => r.city?.trim()).filter(Boolean))].sort();

  const services = categories
    .filter((c) => c.slug !== 'bus')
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
    }));

  const route = objectValue(byKey.routeTrips);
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
  const stamps = [...rows.map((r) => r.updatedAt?.getTime() || 0), ...categories.map((c) => c.updatedAt?.getTime() || 0)];
  const version = `${Math.max(0, ...stamps)}-${categories.length}-${cities.length}-${kycMode}`;

  return {
    ...brand,
    cities,
    announcement,
    services,
    routeTrips: {
      refundRules: Array.isArray(route.refundRules) ? route.refundRules : settingsDefaults.routeTrips.refundRules,
      seatRatePerKm: Number(route.seatRatePerKm ?? settingsDefaults.routeTrips.seatRatePerKm),
      minSeatFare: Number(route.minSeatFare ?? settingsDefaults.routeTrips.minSeatFare),
      maxAskMarkupPct: Number(route.maxAskMarkupPct ?? settingsDefaults.routeTrips.maxAskMarkupPct),
      flexiblePinRadiusKm: Number(route.flexiblePinRadiusKm ?? settingsDefaults.routeTrips.flexiblePinRadiusKm),
      boardRadiusKm: Number(route.boardRadiusKm ?? settingsDefaults.routeTrips.boardRadiusKm),
    },
    kyc: {
      verificationMode: kycMode === 'DIGILOCKER' ? 'DIGILOCKER' : 'MANUAL',
    },
    content,
    minWithdrawal: config.payouts.minWithdrawal,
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

router.get('/notifications', authenticate, async (req, res, next) => {
  try {
    const items = await prisma.notification.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return success(res, items);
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
