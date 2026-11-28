const express = require('express');
const prisma = require('../config/db');
const kycService = require('../services/kycService');
const digilockerService = require('../services/digilockerService');
const locationStore = require('../services/locationStore');
const locationService = require('../services/locationService');
const withdrawalService = require('../services/withdrawalService');
const bankAccountService = require('../services/bankAccountService');
const duesService = require('../services/duesService');
const { adaptivePingSeconds } = require('../lib/geo');
const { haversineKm } = require('../services/rideService');
const demandHeatService = require('../services/demandHeatService');
const { success, fail } = require('../utils/response');
const { authenticate, requireRoles, refreshIdentityAfterWrite } = require('../middleware/auth');

const router = express.Router();
router.use(refreshIdentityAfterWrite({ skip: /location/ }));

router.get('/me', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const driver = await prisma.driver.findUnique({
      where: { id: req.user.driver.id },
      include: {
        user: true,
        vehicles: { include: { category: true } },
        kycDocuments: true,
      },
    });
    const [ratingAgg, trips, bankAccounts, dues] = await Promise.all([
      prisma.rating.aggregate({ where: { ride: { driverId: driver.id } }, _avg: { score: true }, _count: true }),
      prisma.ride.count({ where: { driverId: driver.id, status: 'COMPLETED' } }),
      bankAccountService.list(driver.id),
      duesService.forUser(driver.userId),
    ]);
    return success(res, {
      ...driver,
      bankAccountNo: withdrawalService.maskAccount(driver.bankAccountNo),
      bankAccounts,
      dues,
      kycDocuments: await kycService.withViewUrls(driver.kycDocuments),
      rating: ratingAgg._avg.score ? Number(ratingAgg._avg.score.toFixed(2)) : null,
      ratingCount: ratingAgg._count,
      completedTrips: trips,
    });
  } catch (e) {
    next(e);
  }
});

/** Ratings and reviews passengers left for me */
router.get('/ratings', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const where = { ride: { driverId: req.user.driver.id } };
    const [items, groups] = await Promise.all([
      prisma.rating.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: Math.min(Number(req.query.limit) || 50, 200),
        select: {
          id: true,
          score: true,
          review: true,
          createdAt: true,
          ride: { select: { rideNumber: true, type: true, completedAt: true } },
        },
      }),
      prisma.rating.groupBy({ by: ['score'], where, _count: true }),
    ]);
    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let count = 0;
    let total = 0;
    for (const g of groups) {
      breakdown[g.score] = g._count;
      count += g._count;
      total += g.score * g._count;
    }
    return success(res, {
      average: count ? Number((total / count).toFixed(2)) : null,
      count,
      breakdown,
      items,
    });
  } catch (e) {
    next(e);
  }
});

/** Save a single uploaded KYC document (after S3 upload) without submitting */
router.post('/kyc/document', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const doc = await kycService.saveDocument(req.user.driver.id, req.body || {});
    return success(res, doc, 'Document saved');
  } catch (e) {
    next(e);
  }
});

router.post('/online', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { isOnline, lat, lng } = req.body;
    if (isOnline && req.user.driver.kycStatus !== 'APPROVED') {
      return fail(res, 'KYC must be approved before going online');
    }
    if (isOnline) {
      const dues = await duesService.forUser(req.user.id);
      if (dues.blocked) {
        return fail(res, `Clear your dues of ₹${dues.dues} to go online`, 402, { code: 'DUES_LIMIT', ...dues });
      }
    }
    const driver = await prisma.driver.update({
      where: { id: req.user.driver.id },
      data: {
        isOnline: !!isOnline,
        ...(lat != null && { currentLat: lat, currentLng: lng, lastLocationAt: new Date() }),
      },
      include: { vehicles: { where: { isActive: true }, include: { category: true } } },
    });

    if (isOnline && lat != null && lng != null) {
      const v = driver.vehicles[0];
      await locationStore.upsertPartnerLocation({
        driverId: driver.id,
        userId: driver.userId,
        lat,
        lng,
        categoryId: v?.categoryId,
        categoryName: v?.category?.name,
        city: driver.city,
      });
    } else if (!isOnline) {
      await locationStore.removePartner(driver.id);
    }

    const io = req.app.get('io');
    if (io && isOnline) {
      const sock = req.app.get('userSockets')?.get(req.user.id);
      if (sock) sock.join('drivers:online');
    }
    return success(res, {
      ...driver,
      nextPingSec: isOnline ? adaptivePingSeconds({ isOnline: true }) : 60,
    }, isOnline ? 'You are online' : 'You are offline');
  } catch (e) {
    next(e);
  }
});

router.post('/location', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { lat, lng, heading, speed, rideId } = req.body;
    const result = await locationService.ingestPartnerLocation(
      req.user.driver,
      { lat, lng, heading, speed, rideId },
      req.app.get('io')
    );
    return success(res, result);
  } catch (e) {
    next(e);
  }
});

router.get('/ping-policy', authenticate, requireRoles('DRIVER'), async (req, res) => {
  const onTrip = req.query.onTrip === 'true';
  const speed = Number(req.query.speed) || 0;
  return success(res, {
    nextPingSec: adaptivePingSeconds({
      isOnline: true,
      onTrip,
      speedMps: speed,
      status: req.query.status,
    }),
    note: 'Follow adaptive intervals to cut battery and server load',
  });
});

router.post('/vehicle', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { categoryId, make, model, color, plateNumber, year, photoUrls } = req.body;
    if (!String(plateNumber || '').trim()) return fail(res, 'Vehicle number is required');
    const category = categoryId ? await prisma.vehicleCategory.findUnique({ where: { id: String(categoryId) } }) : null;
    if (!category || !category.isActive) return fail(res, 'Choose a valid vehicle type');
    const data = {
      categoryId: category.id,
      make,
      model,
      color,
      plateNumber: String(plateNumber).trim().toUpperCase(),
      year: year ? Number(year) || null : null,
      photoUrls: photoUrls || [],
    };
    // One vehicle per partner: re-saving edits it instead of failing on the unique plate
    const existing = await prisma.vehicle.findFirst({
      where: { driverId: req.user.driver.id },
      orderBy: { createdAt: 'desc' },
    });
    const vehicle = existing
      ? await prisma.vehicle.update({ where: { id: existing.id }, data: { ...data, isActive: true }, include: { category: true } })
      : await prisma.vehicle.create({ data: { ...data, driverId: req.user.driver.id }, include: { category: true } });
    return success(res, vehicle, existing ? 'Vehicle updated' : 'Vehicle registered', existing ? 200 : 201);
  } catch (e) {
    next(e);
  }
});

router.post('/kyc', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const driver = await kycService.submitKyc(req.user.driver.id, req.body);
    return success(res, driver, 'KYC submitted');
  } catch (e) {
    next(e);
  }
});

/** DigiLocker — start OAuth / demo session for Aadhaar or DL */
router.post('/kyc/digilocker/start', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const settingsService = require('../services/settingsService');
    const kyc = await settingsService.get('kyc');
    if (String(kyc.verificationMode || 'MANUAL').toUpperCase() !== 'DIGILOCKER') {
      return fail(res, 'DigiLocker verification is turned off. Please upload a photo of your document.', 403);
    }
    const docType = req.body.docType;
    if (!docType) return fail(res, 'docType required', 400);
    const session = await digilockerService.startSession({
      driverId: req.user.driver.id,
      docType,
    });
    return success(res, session);
  } catch (e) {
    next(e);
  }
});

/** DigiLocker OAuth redirect_uri (browser, unauthenticated — bound by state) */
router.get('/kyc/digilocker/callback', async (req, res) => {
  const config = require('../config');
  const back = (q) => {
    const u = config.digilocker.appReturnUrl;
    res.redirect(`${u}${u.includes('?') ? '&' : '?'}${new URLSearchParams(q)}`);
  };
  try {
    const out = await digilockerService.handleCallback({
      code: req.query.code,
      state: req.query.state,
      error: req.query.error,
    });
    return back(out);
  } catch (e) {
    return back({ status: 'failed', sessionId: String(req.query.state || ''), error: e.message });
  }
});

/** DigiLocker — confirm after consent; returns verified document payload */
router.post('/kyc/digilocker/confirm', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { sessionId, docType } = req.body;
    if (!sessionId) return fail(res, 'sessionId required', 400);
    const result = await digilockerService.confirmSession({
      sessionId,
      docType,
      driverId: req.user.driver.id,
    });
    // Persist verified doc without flipping whole KYC to under-review yet
    await kycService.saveDocument(req.user.driver.id, {
      docType: result.docType,
      fileUrl: result.fileUrl,
      remarks: `DIGILOCKER|${result.idMasked}|${result.name || ''}${result.sample ? '|SAMPLE' : ''}`,
    }, { trusted: true });
    return success(res, result, 'Document verified via DigiLocker');
  } catch (e) {
    next(e);
  }
});

const OFFER_RADIUS_KM = { CITY_RIDE: 10, PARCEL: 10, MULTI_CITY: 40 };

/**
 * Snapchat-style demand glow for partners.
 * Returns H3 cell centres + quantised intensity only — no passenger / ride identifiers.
 */
router.get('/demand-heatmap', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const driver = await prisma.driver.findUnique({
      where: { id: req.user.driver.id },
      include: { vehicles: { where: { isActive: true }, take: 1 } },
    });
    if (!driver || driver.kycStatus !== 'APPROVED') {
      return fail(res, 'Complete KYC to see demand zones', 403);
    }
    const vehicle = driver.vehicles[0];
    if (!vehicle?.categoryId) return success(res, { cells: [], updatedAt: new Date().toISOString(), windowMin: 45, privacy: 'aggregated' });

    const lat = Number(req.query.lat ?? driver.currentLat);
    const lng = Number(req.query.lng ?? driver.currentLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      return fail(res, 'Location required for demand map', 400);
    }

    const data = await demandHeatService.heatmapForPartner({
      categoryId: vehicle.categoryId,
      lat,
      lng,
      driverId: driver.id,
    });
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

router.get('/nearby-requests', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const driver = await prisma.driver.findUnique({
      where: { id: req.user.driver.id },
      include: { vehicles: { where: { isActive: true }, take: 1 } },
    });
    const vehicle = driver?.vehicles[0];
    if (!vehicle || driver.kycStatus !== 'APPROVED') return success(res, []);

    const lat = Number(req.query.lat ?? driver.currentLat);
    const lng = Number(req.query.lng ?? driver.currentLng);
    const hasPos = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0);

    const rides = await prisma.ride.findMany({
      where: { status: 'SEARCHING', categoryId: vehicle.categoryId },
      include: { category: true, customer: { select: { user: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const offers = rides
      .map((r) => ({
        ...r,
        pickupDistanceKm: hasPos ? Number(haversineKm(lat, lng, r.pickupLat, r.pickupLng).toFixed(1)) : null,
      }))
      .filter((r) => r.pickupDistanceKm == null || r.pickupDistanceKm <= (OFFER_RADIUS_KM[r.type] || 10))
      .sort((a, b) => (a.pickupDistanceKm ?? 0) - (b.pickupDistanceKm ?? 0))
      .slice(0, 20);
    return success(res, offers);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
