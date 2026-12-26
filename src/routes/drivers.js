const express = require('express');
const prisma = require('../config/db');
const kycService = require('../services/kycService');
const digilockerService = require('../services/digilockerService');
const locationStore = require('../services/locationStore');
const locationService = require('../services/locationService');
const partnerPresence = require('../services/partnerPresence');
const withdrawalService = require('../services/withdrawalService');
const bankAccountService = require('../services/bankAccountService');
const duesService = require('../services/duesService');
const { adaptivePingSeconds } = require('../lib/geo');
const { haversineKm } = require('../services/rideService');
const demandHeatService = require('../services/demandHeatService');
const { success, fail } = require('../utils/response');
const { authenticate, requireRoles, refreshIdentityAfterWrite } = require('../middleware/auth');
const { publicDriver } = require('../utils/aadhaar');
const fleetSetupService = require('../services/fleetSetupService');
const storage = require('../services/storageService');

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
    const vehicles = await Promise.all(
      (driver.vehicles || []).map(async (veh) => {
        const seats =
          veh.seats != null ? veh.seats : defaultSeatsForCategory(veh.category);
        const photoUrls = Array.isArray(veh.photoUrls) ? veh.photoUrls : [];
        const signedPhotos = await Promise.all(
          photoUrls.map((ref) => storage.signViewUrl(ref).catch(() => null))
        );
        const photoViewUrls = signedPhotos.filter(Boolean);
        return {
          ...veh,
          ...(seats != null ? { seats } : {}),
          photoUrls,
          photoViewUrls,
        };
      })
    );
    const safe = publicDriver(driver);
    return success(res, {
      ...safe,
      vehicles,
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

function asBool(v) {
  if (v === undefined) return undefined;
  return !(v === false || v === 0 || v === '0' || v === 'false');
}

const PREF_SELECT = {
  id: true,
  fareNegotiable: true,
  acceptLocalRides: true,
  acceptScheduledRides: true,
  acceptIntercityRides: true,
  requestSound: true,
  voiceNavigation: true,
  city: true,
  isOnline: true,
};

function mapPrefs(driver) {
  return {
    id: driver.id,
    city: driver.city || null,
    isOnline: !!driver.isOnline,
    fareNegotiable: driver.fareNegotiable !== false,
    localRides: driver.acceptLocalRides !== false,
    scheduledRides: driver.acceptScheduledRides !== false,
    intercityRides: driver.acceptIntercityRides === true,
    requestSound: driver.requestSound !== false,
    voiceNavigation: driver.voiceNavigation !== false,
  };
}

/** Default passenger seats by category when partner does not send seats. */
function defaultSeatsForCategory(category) {
  const key = String(category?.slug || category?.name || '').toLowerCase();
  if (/bike|scooter/.test(key)) return 1;
  if (/auto|e-?rick|erick/.test(key)) return 3;
  if (/bus/.test(key)) return null;
  return 4;
}

const FUEL_TYPES = new Set(['PETROL', 'DIESEL', 'CNG', 'ELECTRIC', 'HYBRID', 'OTHER']);

/** Highlight tags derived only from review text (never invented from average). */
const RATING_TAG_DEFS = [
  {
    id: 'safe',
    keywords: ['safe', 'safety', 'comfort', 'comfortable', 'smooth', 'driving', 'सुरक्षित'],
  },
  {
    id: 'polite',
    keywords: ['polite', 'courteous', 'kind', 'friendly', 'nice', 'respect', 'विनम्र', 'शिष्ट'],
  },
  {
    id: 'behaviour',
    keywords: [
      'good behaviour',
      'good behavior',
      'behaviour',
      'behavior',
      'professional',
      'helpful',
      'excellent',
      'great',
      'अच्छा व्यवहार',
      'बढ़िया',
    ],
  },
  { id: 'clean', keywords: ['clean', 'neat', 'hygien', 'साफ', 'स्वच्छ'] },
];

function reviewTags(review) {
  const txt = String(review || '').toLowerCase();
  if (!txt) return [];
  return RATING_TAG_DEFS.filter((tag) => tag.keywords.some((k) => txt.includes(k))).map((t) => t.id);
}

function ratingHighlights(reviews) {
  const counts = {};
  for (const review of reviews || []) {
    for (const id of reviewTags(review)) counts[id] = (counts[id] || 0) + 1;
  }
  return RATING_TAG_DEFS.filter((tag) => counts[tag.id]).map((tag) => ({
    id: tag.id,
    count: counts[tag.id],
  }));
}

/**
 * Partner ride + charter preferences.
 * GET returns current prefs; PATCH updates any subset.
 */
router.get('/preferences', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const driver = await prisma.driver.findUnique({
      where: { id: req.user.driver.id },
      select: PREF_SELECT,
    });
    return success(res, mapPrefs(driver));
  } catch (e) {
    next(e);
  }
});

router.patch('/preferences', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const data = {};
    if (body.fareNegotiable !== undefined) data.fareNegotiable = asBool(body.fareNegotiable);
    if (body.localRides !== undefined) data.acceptLocalRides = asBool(body.localRides);
    if (body.acceptLocalRides !== undefined) data.acceptLocalRides = asBool(body.acceptLocalRides);
    if (body.scheduledRides !== undefined) data.acceptScheduledRides = asBool(body.scheduledRides);
    if (body.acceptScheduledRides !== undefined) data.acceptScheduledRides = asBool(body.acceptScheduledRides);
    if (body.intercityRides !== undefined) data.acceptIntercityRides = asBool(body.intercityRides);
    if (body.acceptIntercityRides !== undefined) data.acceptIntercityRides = asBool(body.acceptIntercityRides);
    if (body.requestSound !== undefined) data.requestSound = asBool(body.requestSound);
    if (body.voiceNavigation !== undefined) data.voiceNavigation = asBool(body.voiceNavigation);
    if (!Object.keys(data).length) {
      return fail(res, 'No preferences to update');
    }
    const driver = await prisma.driver.update({
      where: { id: req.user.driver.id },
      data,
      select: PREF_SELECT,
    });
    return success(res, mapPrefs(driver), 'Preferences saved');
  } catch (e) {
    next(e);
  }
});

/** Ratings and reviews passengers left for me */
router.get('/ratings', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const where = { ride: { driverId: req.user.driver.id } };
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    const before = req.query.before ? new Date(req.query.before) : null;
    const beforeId = String(req.query.beforeId || '').trim();
    const pageWhere =
      before && !Number.isNaN(before.getTime())
        ? {
            AND: [
              where,
              beforeId
                ? {
                    OR: [
                      { createdAt: { lt: before } },
                      { createdAt: before, id: { lt: beforeId } },
                    ],
                  }
                : { createdAt: { lt: before } },
            ],
          }
        : where;
    const [rows, groups, recent] = await Promise.all([
      prisma.rating.findMany({
        where: pageWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          score: true,
          review: true,
          createdAt: true,
          ride: { select: { id: true, rideNumber: true, type: true, completedAt: true } },
          customer: { select: { user: { select: { name: true, avatarUrl: true } } } },
        },
      }),
      prisma.rating.groupBy({ by: ['score'], where, _count: true }),
      before
        ? Promise.resolve([])
        : prisma.rating.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: { review: true },
          }),
    ]);
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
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
      highlights: before ? [] : ratingHighlights(recent.map((r) => r.review)),
      hasMore,
      nextCursor: hasMore && last ? { before: last.createdAt, beforeId: last.id } : null,
      items: items.map((r) => ({
        id: r.id,
        score: r.score,
        review: r.review,
        tags: reviewTags(r.review),
        createdAt: r.createdAt,
        ride: r.ride,
        rideId: r.ride?.id || null,
        passengerName: r.customer?.user?.name || null,
        passengerAvatar: r.customer?.user?.avatarUrl || null,
      })),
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
      await require('../services/rideReliabilityService').assertPartnerCanGoOnline(req.user.driver);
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

    const io = req.app.get('io');
    const sock = req.app.get('userSockets')?.get(req.user.id);
    // Partner app may open 2 sockets (offers + GPS). Join/leave ALL of them, not just one Map entry.
    const syncOnlineRoom = (join) => {
      if (!io) return;
      try {
        if (join) io.in(`user:${req.user.id}`).socketsJoin('drivers:online');
        else io.in(`user:${req.user.id}`).socketsLeave('drivers:online');
      } catch {
        /* older adapter */
      }
      if (sock) {
        if (join) sock.join('drivers:online');
        else sock.leave('drivers:online');
      }
    };

    if (isOnline) {
      syncOnlineRoom(true);
      if (lat != null && lng != null) {
        const v = driver.vehicles[0];
        const upserted = await locationStore.upsertPartnerLocation({
          driverId: driver.id,
          userId: driver.userId,
          lat,
          lng,
          categoryId: v?.categoryId,
          categoryName: v?.category?.name,
          city: driver.city,
        });
        partnerPresence.broadcastAfterUpsert(upserted, io);
        // City chip: only on go-online (not GPS cell moves)
        if (upserted.isNew || !upserted.prev) {
          partnerPresence.broadcastCityDelta(upserted.record, 'up', io);
        }
      }
    } else if (!isOnline) {
      const prev = await locationStore.removePartner(driver.id);
      syncOnlineRoom(false);
      partnerPresence.broadcastDown(prev, io);
      partnerPresence.broadcastCityDelta(prev || { driverId: driver.id, city: driver.city }, 'down', io);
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
    const { categoryId, make, model, color, plateNumber, year, photoUrls, seats, fuelType, isAc, seatingType, operatorName } =
      req.body;
    if (!String(plateNumber || '').trim()) return fail(res, 'Vehicle number is required');
    const category = categoryId ? await prisma.vehicleCategory.findUnique({ where: { id: String(categoryId) } }) : null;
    if (!category || !category.isActive) return fail(res, 'Choose a valid vehicle type');

    let seatsVal = seats === undefined || seats === null || seats === '' ? undefined : Number(seats);
    if (seatsVal !== undefined) {
      if (!Number.isFinite(seatsVal) || seatsVal < 1 || seatsVal > 80) {
        return fail(res, 'Seats must be between 1 and 80');
      }
      seatsVal = Math.floor(seatsVal);
    }
    let fuel = fuelType == null || fuelType === '' ? undefined : String(fuelType).trim().toUpperCase();
    if (fuel !== undefined && !FUEL_TYPES.has(fuel)) {
      return fail(res, 'Invalid fuel type');
    }

    // One vehicle per partner: re-saving edits it instead of failing on the unique plate
    const existing = await prisma.vehicle.findFirst({
      where: { driverId: req.user.driver.id },
      orderBy: { createdAt: 'desc' },
    });

    const data = {
      categoryId: category.id,
      make,
      model,
      color,
      plateNumber: String(plateNumber).trim().toUpperCase(),
      year: year ? Number(year) || null : null,
      // Preserve photos unless the client explicitly sends a new list
      photoUrls: Array.isArray(photoUrls) ? photoUrls : existing?.photoUrls || [],
    };
    if (seatsVal !== undefined) data.seats = seatsVal;
    else if (!existing) data.seats = defaultSeatsForCategory(category);
    if (fuel !== undefined) data.fuelType = fuel;
    if (isAc !== undefined) data.isAc = asBool(isAc);
    if (seatingType !== undefined) data.seatingType = seatingType ? String(seatingType) : null;
    if (operatorName !== undefined) data.operatorName = operatorName ? String(operatorName).trim() : null;

    const vehicle = existing
      ? await prisma.vehicle.update({ where: { id: existing.id }, data: { ...data, isActive: true }, include: { category: true } })
      : await prisma.vehicle.create({ data: { ...data, driverId: req.user.driver.id }, include: { category: true } });
    return success(res, vehicle, existing ? 'Vehicle updated' : 'Vehicle registered', existing ? 200 : 201);
  } catch (e) {
    next(e);
  }
});

/** Post-KYC Vehicle Registration (bus/car) — wizard progress on Vehicle.fleetProfile */
router.get('/fleet-setup', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const setup = await fleetSetupService.getSetup(req.user.driver.id);
    return success(res, setup);
  } catch (e) {
    next(e);
  }
});

router.post('/fleet-setup', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { steps, data, patchData, complete } = req.body || {};
    const setup = await fleetSetupService.saveSetup(req.user.driver.id, {
      steps,
      data,
      patchData,
      complete,
    });
    return success(res, setup, 'Vehicle registration saved');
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

/**
 * Snapchat-style demand glow for partners.
 * Returns H3 cell centres + quantised intensity only — no passenger / ride identifiers.
 */
/** Partner Rate Card — categories + fees + extra-earnings display config */
router.get('/rate-card', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const settingsService = require('../services/settingsService');
    const [categories, fees, rateCard] = await Promise.all([
      prisma.vehicleCategory.findMany({
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      }),
      settingsService.get('fees'),
      settingsService.get('rateCard'),
    ]);
    const vehicle = await prisma.vehicle.findFirst({
      where: { driverId: req.user.driver.id, isActive: true },
      include: { category: true },
      orderBy: { createdAt: 'desc' },
    });
    const activeCategoryId = vehicle?.categoryId || null;
    return success(res, {
      categories,
      activeCategoryId,
      fees: {
        cancellationFee: Number(fees.cancellationFee) || 0,
        multiCityCancellationFee: Number(fees.multiCityCancellationFee) || 0,
        passengerNoShowFee: Number(fees.passengerNoShowFee) || 0,
        cancelGraceMin: Number(fees.cancelGraceMin) || 3,
      },
      extras: {
        peakSurgeMax: Number(rateCard.peakSurgeMax) || 1.5,
        peakWindows: String(rateCard.peakWindows || ''),
        nightPct: Number(rateCard.nightPct) || 0,
        nightWindow: String(rateCard.nightWindow || ''),
        longPickupKm: Number(rateCard.longPickupKm) || 2,
        longPickupPerKm: Number(rateCard.longPickupPerKm) || 0,
        baseIncludedKm: Number(rateCard.baseIncludedKm) || 0,
      },
      plan: {
        commissionPct: Number(vehicle?.category?.commissionPct) || 0,
        postpaid: true,
      },
    });
  } catch (e) {
    next(e);
  }
});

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

    // Exclusive offers only — same ride must not appear as an open grab for every partner
    const rides = await prisma.ride.findMany({
      where: { status: 'SEARCHING', categoryId: vehicle.categoryId },
      include: { category: true, customer: { select: { user: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 40,
    });
    const dispatchService = require('../services/dispatchService');
    const offers = [];
    for (const r of rides) {
      if (!dispatchService.prefsAllowRide(driver, r.type)) continue;
      // Only rides exclusively soft-offered to this partner
      if (!(await dispatchService.hasExclusiveOffer(r.id, driver.id))) continue;
      const pickupDistanceKm = hasPos
        ? Number(haversineKm(lat, lng, r.pickupLat, r.pickupLng).toFixed(1))
        : null;
      // Do not drop exclusive offers on radius — dispatch already matched by ETA
      offers.push(require('../lib/ridePresent').presentOffer(r, { pickupDistanceKm }));
      if (offers.length >= 10) break;
    }
    return success(res, offers);
  } catch (e) {
    next(e);
  }
});

/** Partner incentives progress + recent wallet credits (INC:*) */
router.get('/incentives', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const incentiveService = require('../services/incentiveService');
    const date = req.query?.date ? String(req.query.date) : undefined;
    const data = await incentiveService.progressForDriver(req.user.driver.id, { date });
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
