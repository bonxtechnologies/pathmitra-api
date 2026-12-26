const express = require('express');
const config = require('../config');
const prisma = require('../config/db');
const reader = require('../config/dbRead');
const kycService = require('../services/kycService');
const { success, fail } = require('../utils/response');
const withdrawalService = require('../services/withdrawalService');
const notificationService = require('../services/notificationService');
const auditService = require('../services/auditService');
const approvalService = require('../services/approvalService');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const paymentService = require('../services/paymentService');
const rideMoneyService = require('../services/rideMoneyService');
const reconciliationService = require('../services/reconciliationService');
const ledgerService = require('../services/ledgerService');
const permissions = require('../lib/permissions');
const fares = require('../lib/fares');
const { validateSetting } = require('../lib/settingsValidation');
const { maskContactsUnlessAllowed } = require('../lib/mask');
const { authenticate, requirePermission: need } = require('../middleware/auth');
const { adminDriver, adminCustomer } = require('../utils/aadhaar');
const { maskPhone } = require('../lib/mask');

const router = express.Router();
router.use(authenticate, need(), maskContactsUnlessAllowed);

const PUBLIC_USER = { select: { id: true, name: true, phone: true, email: true, role: true, isActive: true } };
const CATEGORY_FIELDS = {
  name: 'string', slug: 'string', description: 'string', iconUrl: 'string',
  minFare: 'number', perKmRate: 'number', waitFreeMin: 'number', waitPerMin: 'number',
  outstationSlabs: 'slabs', parcelMinFare: 'number', parcelPerKm: 'number',
  isActive: 'boolean', sortOrder: 'number',
};
const COMPLAINT_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
const ACTIVE_RIDES = ['SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];

/** Copy only whitelisted fields with the right types (commission changes go through /commission) */
function pickCategory(body = {}) {
  const out = {};
  for (const [key, type] of Object.entries(CATEGORY_FIELDS)) {
    if (body[key] === undefined) continue;
    if (type === 'slabs') {
      out[key] = fares.cleanSlabs(body[key]);
      continue;
    }
    const v = type === 'number' ? Number(body[key]) : type === 'boolean' ? Boolean(body[key]) : String(body[key]);
    if (type === 'number' && (!Number.isFinite(v) || v < 0)) {
      throw Object.assign(new Error(`${key} must be a non-negative number`), { status: 400 });
    }
    out[key] = key === 'sortOrder' ? Math.round(v) : v;
  }
  return out;
}

function dateRange(query, field = 'createdAt') {
  const range = {};
  const from = query.from ? new Date(String(query.from)) : null;
  const to = query.to ? new Date(String(query.to)) : null;
  if (from && !Number.isNaN(from.getTime())) range.gte = from;
  if (to && !Number.isNaN(to.getTime())) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.to))) to.setHours(23, 59, 59, 999);
    range.lte = to;
  }
  return Object.keys(range).length ? { [field]: range } : {};
}

const limitOf = (req, d = 200, max = 500) => Math.min(Number(req.query.limit) || d, max);

// ---------- Overview ----------

router.get('/permissions', need('admins.manage'), (req, res) => {
  return success(res, { groups: permissions.GROUPS, presets: permissions.PRESETS });
});

router.get('/dashboard', need('dashboard.view'), async (req, res, next) => {
  try {
    const today = new Date(new Date().setHours(0, 0, 0, 0));
    const [customers, drivers, activeRides, completedToday, pendingKyc] = await Promise.all([
      prisma.customer.count(),
      prisma.driver.count(),
      prisma.ride.count({ where: { status: { in: ACTIVE_RIDES } } }),
      prisma.ride.count({ where: { status: 'COMPLETED', completedAt: { gte: today } } }),
      prisma.driver.count({ where: { kycStatus: 'UNDER_REVIEW' } }),
    ]);
    const [onlineDrivers, pendingWithdrawals, openComplaints, openIncidents, routeTripsToday, pendingApprovals] = await Promise.all([
      prisma.driver.count({ where: { isOnline: true } }),
      prisma.withdrawalRequest.count({ where: { status: 'PENDING' } }),
      prisma.complaint.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      prisma.incident.count({ where: { status: { in: ['OPEN', 'ACKNOWLEDGED'] } } }),
      prisma.routeTrip.count({ where: { departAt: { gte: today, lt: new Date(today.getTime() + 86400000) }, status: { not: 'CANCELLED' } } }),
      prisma.approvalRequest.count({ where: { status: 'PENDING' } }),
    ]);
    return success(res, {
      customers, drivers, activeRides, completedToday, pendingKyc, onlineDrivers, pendingWithdrawals, openComplaints,
      openIncidents, routeTripsToday, pendingApprovals,
    });
  } catch (e) {
    next(e);
  }
});

const GPS_STALE_MIN = 2;
const ROUTE_GPS_STALE_MIN = 10;

/**
 * Live trips whose partner GPS has gone quiet (safety / tracking).
 * Unmatched SEARCHING rides are auto-cancelled by maintenance — not listed here.
 */
router.get('/attention', need('dashboard.view', 'rides.view'), async (req, res, next) => {
  try {
    const now = Date.now();
    const [stale, routeStale] = await Promise.all([
      prisma.ride.findMany({
        where: {
          status: { in: ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'] },
          driver: { OR: [{ lastLocationAt: null }, { lastLocationAt: { lt: new Date(now - GPS_STALE_MIN * 60000) } }] },
        },
        select: {
          id: true, rideNumber: true, status: true,
          driver: { select: { lastLocationAt: true, user: { select: { name: true, phone: true } } } },
        },
        take: 20,
      }),
      prisma.routeTrip.findMany({
        where: {
          status: 'RUNNING',
          OR: [{ lastLocationAt: null }, { lastLocationAt: { lt: new Date(now - ROUTE_GPS_STALE_MIN * 60000) } }],
        },
        select: { id: true, tripNumber: true, lastLocationAt: true, delayMin: true, driver: { select: { user: { select: { name: true, phone: true } } } } },
        take: 20,
      }),
    ]);
    const items = [
      ...stale.map((r) => ({
        kind: 'GPS',
        id: r.id,
        ref: r.rideNumber,
        title: r.driver?.lastLocationAt
          ? `Partner GPS silent for ${Math.round((now - r.driver.lastLocationAt.getTime()) / 60000)} min`
          : 'Partner GPS never received',
        sub: `${r.driver?.user?.name || 'Partner'} · ${maskPhone(r.driver?.user?.phone) || '—'} · ${r.status.toLowerCase().replace(/_/g, ' ')}`,
        link: '/rides',
      })),
      ...routeStale.map((t) => ({
        kind: 'ROUTE_GPS',
        id: t.id,
        ref: t.tripNumber,
        title: t.lastLocationAt
          ? `Route trip GPS silent for ${Math.round((now - t.lastLocationAt.getTime()) / 60000)} min`
          : 'Route trip running without GPS',
        sub: `${t.driver?.user?.name || 'Partner'} · ${maskPhone(t.driver?.user?.phone) || '—'}${t.delayMin ? ` · ${t.delayMin} min late` : ''}`,
        link: '/route-trips',
      })),
    ];
    // Phones are already masked in `sub` so contacts.view cannot re-expand them from this string
    return success(res, items);
  } catch (e) {
    next(e);
  }
});

/** Lightweight counters the panel polls for badges and the SOS alarm */
router.get('/alerts', async (req, res, next) => {
  try {
    const [openIncidents, pendingApprovals] = await Promise.all([
      req.can('safety.view') ? prisma.incident.count({ where: { status: 'OPEN' } }) : 0,
      prisma.approvalRequest.count({ where: { status: 'PENDING', requestedBy: { not: req.user.id } } }),
    ]);
    const latest = req.can('safety.view')
      ? await prisma.incident.findFirst({ where: { status: 'OPEN' }, orderBy: { createdAt: 'desc' }, select: { id: true, number: true, createdAt: true } })
      : null;
    return success(res, { openIncidents, pendingApprovals, latestIncident: latest });
  } catch (e) {
    next(e);
  }
});

// ---------- People ----------

router.get('/customers', need('customers.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const customers = await reader.customer.findMany({
      where: q
        ? { user: { OR: [{ phone: { contains: q } }, { name: { contains: q, mode: 'insensitive' } }] } }
        : {},
      include: {
        user: { select: { ...PUBLIC_USER.select, createdAt: true, wallet: { select: { balance: true } } } },
        _count: { select: { rides: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limitOf(req),
    });
    return success(res, customers.map(adminCustomer));
  } catch (e) {
    next(e);
  }
});

router.get('/drivers', need('drivers.view', 'kyc.view'), async (req, res, next) => {
  try {
    const drivers = await reader.driver.findMany({
      include: {
        user: { select: { ...PUBLIC_USER.select, createdAt: true, wallet: { select: { balance: true } } } },
        vehicles: { include: { category: true } },
        kycDocuments: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const docs = req.can('kyc.documents');
    const out = await Promise.all(
      drivers.map(async (d) =>
        adminDriver({
          ...d,
          bankAccountNo: withdrawalService.maskAccount(d.bankAccountNo),
          kycDocuments: docs
            ? await kycService.withViewUrls(d.kycDocuments)
            : d.kycDocuments.map((doc) => ({ ...doc, fileUrl: null })),
        })
      )
    );
    return success(res, out);
  } catch (e) {
    next(e);
  }
});

router.get('/drivers/:id', need('drivers.view', 'kyc.view'), async (req, res, next) => {
  try {
    const driver = await prisma.driver.findUnique({
      where: { id: req.params.id },
      include: {
        user: { select: { ...PUBLIC_USER.select, createdAt: true, wallet: { select: { balance: true } } } },
        vehicles: { include: { category: true } },
        kycDocuments: true,
        withdrawals: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!driver) return fail(res, 'Driver not found', 404);
    const docs = req.can('kyc.documents');
    return success(
      res,
      adminDriver({
        ...driver,
        bankAccountNo: withdrawalService.maskAccount(driver.bankAccountNo),
        kycDocuments: docs ? await kycService.withViewUrls(driver.kycDocuments) : [],
      })
    );
  } catch (e) {
    next(e);
  }
});

const docViewSeen = new Map();
/** The panel calls this when an admin opens a partner's documents (logged once per 30 min) */
router.post('/drivers/:id/documents/viewed', need('kyc.documents'), async (req, res, next) => {
  try {
    const key = `${req.user.id}:${req.params.id}`;
    const last = docViewSeen.get(key) || 0;
    if (Date.now() - last > 30 * 60 * 1000) {
      docViewSeen.set(key, Date.now());
      if (docViewSeen.size > 5000) docViewSeen.clear();
      await auditService.record(req, { action: 'KYC_DOCUMENTS_VIEWED', entity: 'Driver', entityId: req.params.id });
    }
    return success(res, { logged: true });
  } catch (e) {
    next(e);
  }
});

router.post('/drivers/:id/kyc', need('kyc.review'), async (req, res, next) => {
  try {
    const driver = await kycService.reviewKyc(req.params.id, req.body || {}, req);
    return success(
      res,
      adminDriver({
        ...driver,
        bankAccountNo: withdrawalService.maskAccount(driver.bankAccountNo),
      }),
      'KYC updated'
    );
  } catch (e) {
    next(e);
  }
});

router.patch('/users/:id/active', need('users.block'), async (req, res, next) => {
  try {
    const isActive = !!req.body.isActive;
    if (req.params.id === req.user.id) return fail(res, 'You cannot block your own account');
    const target = await prisma.user.findUnique({ where: { id: req.params.id }, select: { role: true, isActive: true } });
    if (!target) return fail(res, 'User not found', 404);
    if (permissions.ADMIN_ROLES.includes(target.role) && !permissions.isOwner(req.user)) {
      return fail(res, 'Only an owner can block admin accounts', 403);
    }
    if (target.role === 'SUPER_ADMIN' && !isActive) {
      const owners = await prisma.user.count({ where: { role: 'SUPER_ADMIN', isActive: true } });
      if (owners <= 1) return fail(res, 'There must always be at least one active owner');
    }
    const user = await prisma.user.update({
      where: { id: req.params.id },
      data: { isActive, ...(!isActive && { fcmToken: null }) },
      select: PUBLIC_USER.select,
    });
    if (!isActive) {
      await prisma.driver.updateMany({ where: { userId: user.id }, data: { isOnline: false } });
      await prisma.adminSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: req.user.id } });
    }
    await authCache.forgetUser(user.id);
    await auditService.record(req, {
      action: isActive ? 'USER_UNBLOCK' : 'USER_BLOCK',
      entity: 'User',
      entityId: user.id,
      before: { isActive: target.isActive },
      after: { isActive },
      reason: req.body.reason,
    });
    return success(res, user, isActive ? 'User unblocked' : 'User blocked');
  } catch (e) {
    next(e);
  }
});

router.get('/vehicles', need('vehicles.view'), async (req, res, next) => {
  try {
    const vehicles = await prisma.vehicle.findMany({
      include: {
        category: true,
        driver: { select: { id: true, city: true, kycStatus: true, user: { select: { name: true, phone: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return success(res, vehicles);
  } catch (e) {
    next(e);
  }
});

/** Commercial (yellow plate) flag — required for route trips when private vehicles are switched off */
router.patch('/vehicles/:id', need('vehicles.edit'), async (req, res, next) => {
  try {
    if (typeof req.body?.isCommercial !== 'boolean') return fail(res, 'isCommercial (true/false) is required');
    const before = await prisma.vehicle.findUnique({ where: { id: req.params.id } });
    if (!before) return fail(res, 'Vehicle not found', 404);
    const vehicle = await prisma.vehicle.update({ where: { id: before.id }, data: { isCommercial: req.body.isCommercial } });
    await auditService.record(req, {
      action: 'VEHICLE_UPDATE',
      entity: 'Vehicle',
      entityId: vehicle.id,
      before: { isCommercial: before.isCommercial },
      after: { isCommercial: vehicle.isCommercial },
      meta: { plateNumber: vehicle.plateNumber },
    });
    return success(res, vehicle, 'Vehicle updated');
  } catch (e) {
    next(e);
  }
});

// ---------- Money ----------

router.get('/withdrawals', need('payouts.view', 'payouts.approve'), async (req, res, next) => {
  try {
    return success(res, await withdrawalService.listForAdmin({ status: req.query.status || undefined }));
  } catch (e) {
    next(e);
  }
});

router.post('/withdrawals/:id/paid', need('payouts.approve'), async (req, res, next) => {
  try {
    const request = await prisma.withdrawalRequest.findUnique({ where: { id: req.params.id } });
    if (!request) return fail(res, 'Withdrawal not found', 404);
    if (request.status !== 'PENDING') return fail(res, 'Withdrawal is not pending', 409);
    const payoutRef = String(req.body?.payoutRef || '').trim();
    if (!payoutRef) return fail(res, 'Enter the bank/UPI transfer reference (UTR)');
    const outcome = await approvalService.run(req, 'WITHDRAWAL_PAID', {
      id: request.id,
      amount: request.amount,
      payoutRef,
      adminNotes: req.body?.adminNotes || null,
    });
    return approvalService.respond(res, outcome, 'Marked paid');
  } catch (e) {
    next(e);
  }
});

router.post('/withdrawals/:id/reject', need('payouts.approve'), async (req, res, next) => {
  try {
    return success(res, await withdrawalService.reject(req.params.id, req.body || {}, req.user.id, req), 'Rejected and refunded');
  } catch (e) {
    next(e);
  }
});

router.get('/transactions', need('wallets.view'), async (req, res, next) => {
  try {
    const where = {};
    if (req.query.type) where.type = String(req.query.type);
    if (['CUSTOMER', 'DRIVER'].includes(req.query.role)) where.wallet = { user: { role: req.query.role } };
    if (req.query.userId) where.wallet = { userId: String(req.query.userId) };
    const txns = await prisma.walletTransaction.findMany({
      where,
      include: { wallet: { include: { user: { select: { id: true, name: true, phone: true, role: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: limitOf(req),
    });
    return success(res, txns);
  } catch (e) {
    next(e);
  }
});

router.get('/payments', need('wallets.view'), async (req, res, next) => {
  try {
    const payments = await prisma.payment.findMany({
      where: req.query.status ? { status: String(req.query.status) } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return success(res, payments);
  } catch (e) {
    next(e);
  }
});

/** "Paid but not credited": ask Razorpay and credit only a captured payment of the exact amount */
router.post('/payments/:id/recheck', need('wallets.recheck'), async (req, res, next) => {
  try {
    const out = await paymentService.recheckTopup(req.params.id);
    await auditService.record(req, { action: 'TOPUP_RECHECK', entity: 'Payment', entityId: req.params.id, after: out });
    const msg = out.credited ? `Razorpay confirmed the payment — ₹${out.amount} credited` : out.alreadyCredited ? 'Already credited' : `Not paid on Razorpay (${out.status.toLowerCase()})`;
    return success(res, out, msg);
  } catch (e) {
    next(e);
  }
});

// ---------- Finance checks: reconciliation + ledger ----------

router.get('/finance/reconciliation', need('reports.view', 'wallets.view'), async (req, res, next) => {
  try {
    return success(res, await reconciliationService.list(req.query.limit));
  } catch (e) {
    next(e);
  }
});

router.get('/finance/reconciliation/:id', need('reports.view', 'wallets.view'), async (req, res, next) => {
  try {
    return success(res, await reconciliationService.get(req.params.id));
  } catch (e) {
    next(e);
  }
});

/** Re-run a day now (default yesterday). Safe to repeat: it only reads and records findings. */
router.post('/finance/reconciliation/run', need('wallets.recheck'), async (req, res, next) => {
  try {
    const day = req.body?.day ? String(req.body.day) : reconciliationService.yesterdayIst();
    reconciliationService.dayRange(day);
    const token = await require('../config/redis').acquireLock('lock:reconciliation', 1800);
    if (!token) return fail(res, 'A reconciliation is already running — try again in a minute', 409);
    try {
      const run = await reconciliationService.run({ day, trigger: 'MANUAL', startedBy: req.user.id });
      await auditService.record(req, { action: 'RECONCILIATION_RUN', entity: 'ReconciliationRun', entityId: run.id, meta: { day, status: run.status, issues: run.issueCount } });
      return success(res, run, run.issueCount ? `${run.issueCount} issue(s) found` : 'Everything matches');
    } finally {
      await require('../config/redis').releaseLock('lock:reconciliation', token);
    }
  } catch (e) {
    next(e);
  }
});

router.get('/finance/ledger', need('reports.view', 'wallets.view'), async (req, res, next) => {
  try {
    const [trial, mismatches, unbalanced, outbox] = await Promise.all([
      ledgerService.trialBalance(),
      ledgerService.walletMismatches(25),
      ledgerService.unbalancedJournals(25),
      require('../services/outboxService').pending(),
    ]);
    return success(res, { ...trial, mismatches, unbalanced, outbox });
  } catch (e) {
    next(e);
  }
});

// ---------- Ride money fixes (capped, once per ride, second approval) ----------

router.post('/rides/:id/refund', need('rides.refund'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) return fail(res, 'Write why this ride is being refunded');
    const { ride, value } = await rideMoneyService.checkRefund(req.params.id, Number(req.body?.amount));
    const outcome = await approvalService.run(
      req,
      'RIDE_REFUND',
      { rideId: ride.id, amount: value, reason: reason.slice(0, 300), chargePartner: req.body?.chargePartner === true, label: ride.rideNumber },
      { reason }
    );
    return approvalService.respond(res, outcome, `₹${value} refunded to the passenger's wallet`);
  } catch (e) {
    next(e);
  }
});

router.post('/rides/:id/waive-commission', need('rides.refund'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) return fail(res, 'Write why the commission is being waived');
    const { ride, amount } = await rideMoneyService.checkWaiver(req.params.id);
    const outcome = await approvalService.run(
      req,
      'RIDE_COMMISSION_WAIVE',
      { rideId: ride.id, amount, reason: reason.slice(0, 300), label: ride.rideNumber },
      { reason }
    );
    return approvalService.respond(res, outcome, `₹${amount} commission returned to the partner`);
  } catch (e) {
    next(e);
  }
});

// ---------- Messaging ----------

const NOTIFY_TYPES = new Set(['BROADCAST', 'OFFER', 'WALLET', 'RIDE']);

/** Stock CDNs hotlink-block Google/FCM — shade image never appears even though inbox preview works. */
const BLOCKED_PUSH_IMAGE_HOST =
  /(?:^|\.)(shutterstock|gettyimages|istockphoto|adobe\.com|alamy|dreamstime|depositphotos)\./i;

function isOurNotifyImageUrl(s) {
  try {
    const u = new URL(s);
    const base = new URL(config.publicApiUrl);
    return u.origin === base.origin && u.pathname.startsWith('/api/public/notify-images/');
  } catch {
    return false;
  }
}

function normalizePushImageUrl(raw) {
  const s = raw != null ? String(raw).trim() : '';
  if (!s) return null;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    const err = Object.assign(new Error('Image URL is not valid'), { status: 400 });
    throw err;
  }
  const https = parsed.protocol === 'https:';
  const ourDev = isOurNotifyImageUrl(s);
  // Production / FCM: HTTPS. Dev: allow our public notify proxy over LAN http.
  if (!https && !ourDev) {
    const err = Object.assign(new Error('Image URL must be HTTPS (or an uploaded Path Mitra notify image)'), {
      status: 400,
    });
    throw err;
  }
  if (BLOCKED_PUSH_IMAGE_HOST.test(parsed.hostname)) {
    const err = Object.assign(
      new Error(
        'This image host blocks FCM downloads (Shutterstock/Getty/…). Upload a WebP under 200 KB instead.'
      ),
      { status: 400 }
    );
    throw err;
  }
  return s;
}

function buildNotifyData(body = {}) {
  const type = String(body.type || 'BROADCAST').toUpperCase();
  if (!NOTIFY_TYPES.has(type)) {
    const err = Object.assign(new Error('type must be BROADCAST, OFFER, WALLET or RIDE'), { status: 400 });
    throw err;
  }
  const imageUrl = normalizePushImageUrl(body.imageUrl);
  const couponCode = body.couponCode ? String(body.couponCode).trim().toUpperCase().slice(0, 32) : null;
  const data = {
    type,
    ...(imageUrl && (type === 'OFFER' || type === 'BROADCAST') ? { imageUrl } : {}),
    ...(type === 'OFFER' && couponCode ? { couponCode } : {}),
  };
  return { type, data, imageUrl: data.imageUrl || null, couponCode };
}

/** Push + inbox to one user (by userId or 10-digit phone) */
router.post('/notifications/send', need('notifications.broadcast'), async (req, res, next) => {
  try {
    const title = String(req.body?.title || '').trim().slice(0, 80);
    const body = String(req.body?.body || '').trim().slice(0, 240);
    if (!title || !body) return fail(res, 'title and body are required');

    let user = null;
    if (req.body?.userId) {
      user = await prisma.user.findUnique({
        where: { id: String(req.body.userId) },
        select: { id: true, phone: true, name: true, role: true, fcmToken: true, isActive: true },
      });
    } else if (req.body?.phone) {
      const digits = String(req.body.phone).replace(/\D/g, '').slice(-10);
      if (digits.length !== 10) return fail(res, 'Enter a valid 10-digit mobile number');
      user = await prisma.user.findFirst({
        where: { phone: { endsWith: digits }, role: { in: ['CUSTOMER', 'DRIVER'] } },
        select: { id: true, phone: true, name: true, role: true, fcmToken: true, isActive: true },
        orderBy: { updatedAt: 'desc' },
      });
    } else {
      return fail(res, 'userId or phone is required');
    }
    if (!user) return fail(res, 'User not found', 404);
    if (!user.isActive) return fail(res, 'User account is inactive', 400);

    const { type, data, imageUrl, couponCode } = buildNotifyData(req.body);
    const channelId = type === 'OFFER' ? 'offers' : type === 'RIDE' ? 'rides' : 'default';
    await notificationService.notifyUser(user.id, title, body, data, { channelId, imageUrl: imageUrl || undefined });

    await auditService.record(req, {
      action: 'NOTIFY_USER',
      entity: 'Notification',
      meta: {
        userId: user.id,
        phone: user.phone,
        role: user.role,
        title,
        body,
        type,
        imageUrl,
        couponCode,
        hasToken: !!user.fcmToken,
      },
    });
    return success(
      res,
      { sent: 1, userId: user.id, phone: user.phone, role: user.role, hasToken: !!user.fcmToken, type },
      user.fcmToken ? 'Notification queued for device + inbox' : 'Saved to inbox (no device push token registered)'
    );
  } catch (e) {
    next(e);
  }
});

/** Push + inbox message to all customers or partners */
router.post('/notifications/broadcast', need('notifications.broadcast'), async (req, res, next) => {
  try {
    const { role } = req.body || {};
    const title = String(req.body?.title || '').trim().slice(0, 80);
    const body = String(req.body?.body || '').trim().slice(0, 240);
    if (!['CUSTOMER', 'DRIVER'].includes(role) || !title || !body) {
      return fail(res, 'role (CUSTOMER|DRIVER), title and body are required');
    }
    const { type, data, imageUrl, couponCode } = buildNotifyData(req.body);
    const users = await prisma.user.findMany({ where: { role, isActive: true }, select: { id: true } });
    const ids = users.map((u) => u.id);
    for (let i = 0; i < ids.length; i += 500) {
      await prisma.notification.createMany({
        data: ids.slice(i, i + 500).map((userId) => ({ userId, title, body, data })),
      });
    }
    const channelId = type === 'OFFER' ? 'offers' : 'default';
    notificationService.pushMany(ids, title, body, data, { imageUrl: imageUrl || undefined, channelId }).catch(() => {});
    await auditService.record(req, {
      action: 'BROADCAST',
      entity: 'Notification',
      meta: { role, title, body, type, imageUrl, couponCode, count: ids.length },
    });
    return success(res, { sent: ids.length, type }, 'Broadcast queued');
  } catch (e) {
    next(e);
  }
});

// ---------- Rides ----------

router.get('/rides', need('rides.view'), async (req, res, next) => {
  try {
    const where = {};
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.type) where.type = String(req.query.type);
    if (req.query.customerId) where.customerId = String(req.query.customerId);
    if (req.query.driverId) where.driverId = String(req.query.driverId);
    const rides = await reader.ride.findMany({
      where,
      include: {
        category: true,
        customer: { select: { id: true, user: PUBLIC_USER } },
        driver: { select: { id: true, currentLat: true, currentLng: true, lastLocationAt: true, user: PUBLIC_USER } },
        vehicle: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limitOf(req),
    });
    // Last known partner position only while a ride is in progress (support use)
    const active = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
    const rideSelfieService = require('../services/rideSelfieService');
    const safety = await rideSelfieService.safetyCfg();
    return success(
      res,
      rides.map((r) => {
        const base = !r.driver || active.includes(r.status) ? r : { ...r, driver: { id: r.driver.id, user: r.driver.user } };
        // Never expose selfie storage refs — status flags only (images are not downloadable)
        const { passengerSelfieUrl: _ps, partnerSelfieUrl: _ds, startPin: _pin, ...clean } = base;
        return { ...clean, selfie: rideSelfieService.gate(r, safety) };
      })
    );
  } catch (e) {
    next(e);
  }
});

/** Status flags only — never returns storage refs or downloadable URLs */
router.get('/rides/:id/selfies', need('rides.view', 'safety.view'), async (req, res, next) => {
  try {
    const rideSelfieService = require('../services/rideSelfieService');
    const ride = await reader.ride.findUnique({
      where: { id: req.params.id },
      include: { category: true, vehicle: { include: { category: true } } },
    });
    if (!ride) return fail(res, 'Ride not found', 404);
    const safety = await rideSelfieService.safetyCfg();
    return success(res, { selfie: rideSelfieService.gate(ride, safety) });
  } catch (e) {
    next(e);
  }
});

/** View-only authenticated stream (inline, no-store) — not a downloadable link */
router.get('/rides/:id/selfie/:side', need('rides.view', 'safety.view'), async (req, res, next) => {
  try {
    const rideSelfieService = require('../services/rideSelfieService');
    await rideSelfieService.streamToResponse(res, req.params.id, req.params.side, { user: req.user, admin: true });
  } catch (e) {
    next(e);
  }
});

// ---------- Pricing ----------

router.get('/categories', need('pricing.view', 'pricing.edit', 'reports.view'), async (req, res, next) => {
  try {
    const categories = await prisma.vehicleCategory.findMany({ orderBy: { sortOrder: 'asc' } });
    return success(res, categories);
  } catch (e) {
    next(e);
  }
});

router.post('/categories', need('pricing.edit'), async (req, res, next) => {
  try {
    const data = pickCategory(req.body);
    if (!data.name || !data.slug) return fail(res, 'name and slug are required');
    const outcome = await approvalService.run(req, 'CATEGORY_CREATE', { data }, { reason: req.body?.reason });
    return approvalService.respond(res, outcome, 'Category created');
  } catch (e) {
    next(e);
  }
});

router.patch('/categories/:id', need('pricing.edit'), async (req, res, next) => {
  try {
    const data = pickCategory(req.body);
    if (!Object.keys(data).length) return fail(res, 'Nothing to update');
    const cat = await prisma.vehicleCategory.findUnique({ where: { id: req.params.id }, select: { id: true, name: true } });
    if (!cat) return fail(res, 'Category not found', 404);
    const outcome = await approvalService.run(req, 'CATEGORY_UPDATE', { id: cat.id, name: cat.name, data }, { reason: req.body?.reason });
    return approvalService.respond(res, outcome, 'Category updated');
  } catch (e) {
    next(e);
  }
});

router.patch('/categories/:id/commission', need('pricing.edit'), async (req, res, next) => {
  try {
    const { commissionPct, reason } = req.body || {};
    const pct = Number(commissionPct);
    if (commissionPct === '' || commissionPct == null || !Number.isFinite(pct) || pct < 0 || pct > 50) {
      return fail(res, 'Commission must be a number between 0 and 50');
    }
    const cat = await prisma.vehicleCategory.findUnique({ where: { id: req.params.id }, select: { id: true, name: true } });
    if (!cat) return fail(res, 'Category not found', 404);
    const outcome = await approvalService.run(req, 'COMMISSION_UPDATE', { id: cat.id, name: cat.name, commissionPct: pct, reason }, { reason });
    return approvalService.respond(res, outcome, 'Commission updated');
  } catch (e) {
    next(e);
  }
});

router.get('/coupons', need('coupons.manage', 'pricing.view'), async (req, res, next) => {
  try {
    const coupons = await prisma.coupon.findMany({ orderBy: { createdAt: 'desc' } });
    return success(res, coupons);
  } catch (e) {
    next(e);
  }
});

router.post('/coupons', need('coupons.manage'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const code = String(b.code || '').trim().toUpperCase();
    const discountType = b.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT';
    const discountValue = Number(b.discountValue);
    const validFrom = new Date(b.validFrom || Date.now());
    const validTo = new Date(b.validTo);
    if (!/^[A-Z0-9_-]{3,20}$/.test(code)) return fail(res, 'Code must be 3–20 letters/numbers');
    if (!Number.isFinite(discountValue) || discountValue <= 0) return fail(res, 'Enter a discount value');
    if (discountType === 'PERCENT' && discountValue > 100) return fail(res, 'Percent discount cannot exceed 100');
    if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validTo.getTime()) || validTo <= validFrom) {
      return fail(res, 'Enter a valid date range');
    }
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
    const coupon = await prisma.coupon.create({
      data: {
        code,
        description: b.description ? String(b.description).trim().slice(0, 120) : null,
        discountType,
        discountValue,
        maxDiscount: num(b.maxDiscount),
        minFare: num(b.minFare) || 0,
        usageLimit: num(b.usageLimit) === null ? null : Math.round(num(b.usageLimit)),
        validFrom,
        validTo,
        isActive: b.isActive !== false,
      },
    });
    await cacheService.invalidateActiveCoupons();
    await auditService.record(req, { action: 'COUPON_CREATE', entity: 'Coupon', entityId: coupon.id, after: coupon });
    return success(res, coupon, 'Coupon created', 201);
  } catch (e) {
    next(e);
  }
});

router.patch('/coupons/:id', need('coupons.manage'), async (req, res, next) => {
  try {
    const data = {};
    if (req.body.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body.validTo) {
      const validTo = new Date(req.body.validTo);
      if (Number.isNaN(validTo.getTime())) return fail(res, 'Invalid validTo');
      data.validTo = validTo;
    }
    if (req.body.usageLimit !== undefined) {
      data.usageLimit = req.body.usageLimit === null ? null : Math.round(Number(req.body.usageLimit));
    }
    const before = await prisma.coupon.findUnique({ where: { id: req.params.id } });
    if (!before) return fail(res, 'Coupon not found', 404);
    const coupon = await prisma.coupon.update({ where: { id: req.params.id }, data });
    await cacheService.invalidateActiveCoupons();
    await auditService.record(req, {
      action: 'COUPON_UPDATE',
      entity: 'Coupon',
      entityId: coupon.id,
      ...auditService.diff(before, coupon),
      meta: { code: coupon.code },
    });
    return success(res, coupon, 'Coupon updated');
  } catch (e) {
    next(e);
  }
});

// ---------- Support ----------

router.get('/complaints', need('complaints.view', 'complaints.handle'), async (req, res, next) => {
  try {
    const complaints = await prisma.complaint.findMany({
      where: COMPLAINT_STATUSES.includes(req.query.status) ? { status: req.query.status } : {},
      include: {
        user: PUBLIC_USER,
        ride: { select: { id: true, rideNumber: true, status: true, pickupAddress: true, dropAddress: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    return success(res, complaints);
  } catch (e) {
    next(e);
  }
});

router.patch('/complaints/:id', need('complaints.handle'), async (req, res, next) => {
  try {
    const { status, adminNotes } = req.body || {};
    if (status && !COMPLAINT_STATUSES.includes(status)) return fail(res, 'Invalid status');
    const before = await prisma.complaint.findUnique({ where: { id: req.params.id } });
    if (!before) return fail(res, 'Complaint not found', 404);
    const complaint = await prisma.complaint.update({
      where: { id: req.params.id },
      data: {
        ...(status && { status }),
        ...(adminNotes !== undefined && { adminNotes: String(adminNotes).slice(0, 2000) }),
      },
    });
    await auditService.record(req, {
      action: 'COMPLAINT_UPDATE',
      entity: 'Complaint',
      entityId: complaint.id,
      ...auditService.diff(
        { status: before.status, adminNotes: before.adminNotes },
        { status: complaint.status, adminNotes: complaint.adminNotes }
      ),
    });
    if (status === 'RESOLVED') {
      notificationService
        .notifyUser(complaint.userId, 'Support ticket resolved', adminNotes || complaint.subject, {
          type: 'COMPLAINT',
          complaintId: complaint.id,
          i18nTitleKey: 'notify.support.resolved.title',
          i18nBodyKey: 'notify.support.resolved.body',
          i18nVars: { message: adminNotes || complaint.subject || '' },
        })
        .catch(() => {});
    }
    return success(res, complaint);
  } catch (e) {
    next(e);
  }
});

// ---------- Reports ----------

router.get('/reports/summary', need('reports.view', 'dashboard.view'), async (req, res, next) => {
  try {
    const where = { status: 'COMPLETED', ...dateRange(req.query, 'completedAt') };
    const routeWhere = { status: 'COMPLETED', ...dateRange(req.query, 'completedAt') };
    const [totals, byTypeRows, routeTotals, refunds, incidents] = await Promise.all([
      reader.ride.aggregate({
        where,
        _count: true,
        _sum: { finalFare: true, commissionAmt: true, driverEarning: true, discountAmt: true },
      }),
      reader.ride.groupBy({ by: ['type'], where, _count: true, _sum: { finalFare: true } }),
      reader.routeBooking.aggregate({ where: routeWhere, _count: true, _sum: { fare: true, seats: true } }),
      reader.routeBooking.aggregate({ where: { paymentStatus: 'REFUNDED', ...dateRange(req.query, 'cancelledAt') }, _sum: { refundAmt: true } }),
      reader.incident.count({ where: dateRange(req.query) }),
    ]);
    const byType = { CITY_RIDE: 0, MULTI_CITY: 0, PARCEL: 0 };
    const grossByType = {};
    for (const row of byTypeRows) {
      byType[row.type] = row._count;
      grossByType[row.type] = Number((row._sum.finalFare || 0).toFixed(2));
    }
    const round = (n) => Number((n || 0).toFixed(2));
    return success(res, {
      totalRides: totals._count,
      grossFare: round(totals._sum.finalFare),
      totalCommission: round(totals._sum.commissionAmt),
      driverPayouts: round(totals._sum.driverEarning),
      couponDiscounts: round(totals._sum.discountAmt),
      byType,
      grossByType,
      routeBookings: routeTotals._count,
      routeSeats: routeTotals._sum.seats || 0,
      routeGross: round(routeTotals._sum.fare),
      routeRefunds: round(refunds._sum.refundAmt),
      incidents,
    });
  } catch (e) {
    next(e);
  }
});

/** What each admin did in a period, plus KYC turnaround per reviewer */
router.get('/reports/admin-activity', need('reports.view', 'audit.view'), async (req, res, next) => {
  try {
    const range = dateRange(req.query);
    const rows = await reader.auditLog.groupBy({
      by: ['userId', 'action'],
      where: { ...range, role: { in: permissions.ADMIN_ROLES } },
      _count: true,
    });
    const kyc = await reader.auditLog.findMany({
      where: { ...range, action: { startsWith: 'KYC_' }, NOT: { action: 'KYC_DOCUMENTS_VIEWED' } },
      select: { userId: true, meta: true },
    });
    const ids = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true, role: true } });
    const byUser = {};
    for (const u of users) byUser[u.id] = { user: u, total: 0, actions: {}, kycReviews: 0, kycAvgMin: null };
    for (const r of rows) {
      const entry = byUser[r.userId];
      if (!entry) continue;
      entry.total += r._count;
      entry.actions[r.action] = r._count;
    }
    const sums = {};
    for (const k of kyc) {
      const entry = byUser[k.userId];
      if (!entry) continue;
      entry.kycReviews += 1;
      const t = Number(k.meta?.turnaroundMin);
      if (Number.isFinite(t)) {
        sums[k.userId] = sums[k.userId] || { total: 0, n: 0 };
        sums[k.userId].total += t;
        sums[k.userId].n += 1;
      }
    }
    for (const [id, s] of Object.entries(sums)) byUser[id].kycAvgMin = Math.round(s.total / s.n);
    return success(res, Object.values(byUser).sort((a, b) => b.total - a.total));
  } catch (e) {
    next(e);
  }
});

/** The panel calls this whenever an admin downloads a CSV/print so exports are on record */
router.post('/exports', need('reports.export', 'safety.handle'), async (req, res, next) => {
  try {
    const what = String(req.body?.what || '').slice(0, 60);
    if (!what) return fail(res, 'what is required');
    await auditService.record(req, {
      action: 'DATA_EXPORT',
      entity: 'Export',
      entityId: what,
      meta: { rows: Number(req.body?.rows) || null, filters: req.body?.filters || null },
    });
    return success(res, { logged: true });
  } catch (e) {
    next(e);
  }
});

// ---------- Audit ----------

router.get('/audit-logs', need('audit.view'), async (req, res, next) => {
  try {
    const where = { ...dateRange(req.query) };
    if (req.query.entity) where.entity = String(req.query.entity);
    if (req.query.userId) where.userId = String(req.query.userId);
    if (req.query.action) where.action = { startsWith: String(req.query.action).toUpperCase() };
    if (req.query.entityId) where.entityId = String(req.query.entityId);
    const logs = await reader.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limitOf(req, 200, 1000),
      include: { user: { select: { id: true, name: true, phone: true, role: true } } },
    });
    return success(res, logs);
  } catch (e) {
    next(e);
  }
});

router.get('/audit-logs/verify', need('audit.view'), async (req, res, next) => {
  try {
    return success(res, await auditService.verifyChain());
  } catch (e) {
    next(e);
  }
});

// ---------- Settings ----------

router.get('/settings', need('settings.view', 'settings.edit', 'drivers.view'), async (req, res, next) => {
  try {
    const settings = await prisma.systemSetting.findMany();
    return success(res, settings);
  } catch (e) {
    next(e);
  }
});

router.put('/settings/:key', need('settings.edit'), async (req, res, next) => {
  try {
    if (!/^[a-zA-Z0-9_.-]{2,60}$/.test(req.params.key) || req.body.value === undefined) {
      return fail(res, 'Valid key and value are required');
    }
    validateSetting(req.params.key, req.body.value);
    const outcome = await approvalService.run(req, 'SETTING_UPDATE', { key: req.params.key, value: req.body.value }, { reason: req.body?.reason });
    return approvalService.respond(res, outcome, 'Setting saved');
  } catch (e) {
    next(e);
  }
});

router.use(require('./adminAccess'));
router.use(require('./adminSafety'));
router.use(require('./adminRouteTrips'));
router.use(require('./adminSupport'));

module.exports = router;
