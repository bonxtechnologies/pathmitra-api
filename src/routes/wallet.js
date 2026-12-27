const express = require('express');
const prisma = require('../config/db');
const walletService = require('../services/walletService');
const paymentService = require('../services/paymentService');
const withdrawalService = require('../services/withdrawalService');
const bankAccountService = require('../services/bankAccountService');
const { success, fail } = require('../utils/response');
const { authenticate, requireRoles, refreshIdentityAfterWrite } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');

const router = express.Router();
// Bank changes are mirrored onto the driver row that the cached identity carries
router.use(/^\/banks?(\/|$)/, refreshIdentityAfterWrite());

function parseRange(query) {
  const createdAt = {};
  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;
  if (from && !Number.isNaN(from.getTime())) createdAt.gte = from;
  if (to && !Number.isNaN(to.getTime())) {
    const end = new Date(to);
    // Date-only values mean "through the end of that day"; full timestamps are used as sent
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.to))) end.setUTCHours(23, 59, 59, 999);
    createdAt.lte = end;
  }
  return Object.keys(createdAt).length ? createdAt : null;
}

/** Parse RouteBooking id from wallet reference (RB / RBR / RBE / RBC / RBQ). */
function bookingIdFromRef(reference) {
  const ref = String(reference || '');
  const m = ref.match(/^RB(?:_UPI|[RECQP])?:([^:]+)$/i);
  return m ? m[1] : null;
}

function isGenericPlaceName(name) {
  return /^(current\s*location|your\s*location|my\s*location|gps|unknown|pickup|drop)$/i.test(
    String(name || '').trim()
  );
}

function stopAt(stops, seq) {
  const list = Array.isArray(stops) ? stops : [];
  return list.find((s) => Number(s.seq) === Number(seq)) || null;
}

/** Prefer a real place name; reverse-geocode when label is "Current location". */
async function resolvePlaceLabel(candidates, lat, lng, geoCache) {
  for (const c of candidates) {
    const s = c != null ? String(c).trim() : '';
    if (s && !isGenericPlaceName(s)) return s;
  }
  if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
    return null;
  }
  const key = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  if (geoCache.has(key)) return geoCache.get(key);
  let label = null;
  try {
    const placesService = require('../services/placesService');
    const place = await placesService.reverseGeocode(Number(lat), Number(lng));
    label =
      (place?.name && !isGenericPlaceName(place.name) ? place.name : null) ||
      (place?.address && !isGenericPlaceName(place.address) ? place.address : null) ||
      place?.city ||
      null;
  } catch (e) {
    console.warn('[wallet] reverse place label failed:', e.message);
  }
  geoCache.set(key, label);
  return label;
}

/** Attach category + public booking/ride code + pickup/drop for wallet UI. */
async function enrichWalletTxns(txns) {
  const list = Array.isArray(txns) ? txns : txns ? [txns] : [];
  if (!list.length) return list;

  const rideIds = [...new Set(list.map((t) => t.rideId).filter(Boolean))];
  const bookingIds = [
    ...new Set(list.map((t) => (!t.rideId ? bookingIdFromRef(t.reference) : null)).filter(Boolean)),
  ];

  const [rides, bookings, corridorReqs] = await Promise.all([
    rideIds.length
      ? prisma.ride.findMany({
          where: { id: { in: rideIds } },
          select: {
            id: true,
            rideNumber: true,
            pickupAddress: true,
            dropAddress: true,
            pickupLat: true,
            pickupLng: true,
            dropLat: true,
            dropLng: true,
            fromCity: true,
            toCity: true,
            paymentMethod: true,
            paidVia: true,
            cancelledBy: true,
            cancelReason: true,
            status: true,
            category: { select: { slug: true, name: true } },
          },
        })
      : Promise.resolve([]),
    bookingIds.length
      ? prisma.routeBooking.findMany({
          where: { id: { in: bookingIds } },
          select: {
            id: true,
            code: true,
            paymentMethod: true,
            cancelledBy: true,
            cancelReason: true,
            status: true,
            fromSeq: true,
            toSeq: true,
            trip: {
              select: {
                tripNumber: true,
                stops: {
                  orderBy: { seq: 'asc' },
                  select: { seq: true, name: true, city: true, lat: true, lng: true },
                },
                vehicle: { select: { category: { select: { slug: true, name: true } } } },
              },
            },
          },
        })
      : Promise.resolve([]),
    bookingIds.length
      ? prisma.corridorRequest.findMany({
          where: { bookingId: { in: bookingIds } },
          select: {
            bookingId: true,
            pickupLabel: true,
            dropLabel: true,
            pickupLat: true,
            pickupLng: true,
            dropLat: true,
            dropLng: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const rideById = Object.fromEntries(rides.map((r) => [r.id, r]));
  const bookingById = Object.fromEntries(bookings.map((b) => [b.id, b]));
  const reqByBooking = Object.fromEntries(
    corridorReqs.filter((r) => r.bookingId).map((r) => [r.bookingId, r])
  );
  const geoCache = new Map();

  return Promise.all(
    list.map(async (t) => {
      const ride = t.rideId ? rideById[t.rideId] : null;
      const booking = !ride ? bookingById[bookingIdFromRef(t.reference)] : null;
      const req = booking ? reqByBooking[booking.id] : null;
      const cat = ride?.category || booking?.trip?.vehicle?.category || null;
      // Never promote Razorpay / internal notes into `title` — apps show i18n labels instead.
      const rawTitle = t.title ? String(t.title).trim() : '';
      const technicalTitle =
        !rawTitle ||
        /razorpay/i.test(rawTitle) ||
        /\b(pay|order)_[A-Za-z0-9]+/i.test(rawTitle) ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawTitle) ||
        /^(corridor|route trip)\b/i.test(rawTitle);

      let fromLabel = null;
      let toLabel = null;
      let publicCode = null;

      if (ride) {
        publicCode = ride.rideNumber || null;
        fromLabel = await resolvePlaceLabel(
          [ride.pickupAddress, ride.fromCity],
          ride.pickupLat,
          ride.pickupLng,
          geoCache
        );
        toLabel = await resolvePlaceLabel(
          [ride.dropAddress, ride.toCity],
          ride.dropLat,
          ride.dropLng,
          geoCache
        );
      } else if (booking) {
        // Passenger-facing booking code — not internal tripNumber (RT26…)
        publicCode = booking.code || null;
        const fromStop = stopAt(booking.trip?.stops, booking.fromSeq);
        const toStop = stopAt(booking.trip?.stops, booking.toSeq);
        fromLabel = await resolvePlaceLabel(
          [req?.pickupLabel, fromStop?.name, fromStop?.city],
          req?.pickupLat ?? fromStop?.lat,
          req?.pickupLng ?? fromStop?.lng,
          geoCache
        );
        toLabel = await resolvePlaceLabel(
          [req?.dropLabel, toStop?.name, toStop?.city],
          req?.dropLat ?? toStop?.lat,
          req?.dropLng ?? toStop?.lng,
          geoCache
        );
      }

      return {
        ...t,
        title: technicalTitle ? null : rawTitle,
        category: cat?.name || null,
        categorySlug: cat?.slug || null,
        rideNumber: publicCode,
        fromLabel,
        toLabel,
        paymentMethod: ride?.paymentMethod || booking?.paymentMethod || null,
        paidVia: ride?.paidVia || null,
        cancelledBy: ride?.cancelledBy || booking?.cancelledBy || null,
        cancelReason: ride?.cancelReason || booking?.cancelReason || null,
      };
    })
  );
}

router.get('/', authenticate, async (req, res, next) => {
  try {
    const wallet = await walletService.getBalance(req.user.id);
    const duesService = require('../services/duesService');
    const passengerDues = req.user.customer
      ? await duesService.forPassenger(req.user.id)
      : null;
    const partnerDues = req.user.driver ? await duesService.forUser(req.user.id) : null;
    return success(res, {
      ...wallet,
      rideOnlyBalance: Number(wallet.rideOnlyBalance || 0),
      withdrawable: walletService.withdrawableOf(wallet),
      ...(passengerDues ? { dues: passengerDues } : {}),
      ...(partnerDues && !passengerDues ? { dues: partnerDues } : {}),
      ...(partnerDues && passengerDues ? { partnerDues } : {}),
    });
  } catch (e) {
    next(e);
  }
});

/** Lifetime credit totals for wallet UI cards (not limited to a date filter). */
router.get('/summary', authenticate, async (req, res, next) => {
  try {
    const wallet = await walletService.ensureWallet(req.user.id);
    const rows = await prisma.walletTransaction.groupBy({
      by: ['type'],
      where: { walletId: wallet.id, amount: { gt: 0 } },
      _sum: { amount: true },
    });
    const byType = Object.fromEntries(rows.map((r) => [r.type, Number(r._sum.amount || 0)]));
    const referralCredits = Number(byType.REFERRAL_CREDIT || 0);
    const promoCredits = Number(byType.PROMO_CREDIT || 0);
    const cashbackCredits =
      promoCredits + Number(byType.CASHBACK || 0) + Number(byType.COMMISSION_WAIVER || 0);
    // Incentive milestone credits use PROMO_CREDIT with INC: references
    const incentiveAgg = await prisma.walletTransaction.aggregate({
      where: {
        walletId: wallet.id,
        type: 'PROMO_CREDIT',
        amount: { gt: 0 },
        reference: { startsWith: 'INC:' },
      },
      _sum: { amount: true },
    });
    const incentiveCredits = Number(incentiveAgg._sum.amount || 0);
    return success(res, { referralCredits, cashbackCredits, incentiveCredits, promoCredits });
  } catch (e) {
    next(e);
  }
});

router.get('/transactions', authenticate, async (req, res, next) => {
  try {
    const wallet = await walletService.ensureWallet(req.user.id);
    let createdAt = parseRange(req.query);
    // Next page: ?before=<createdAt of the last row shown>
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) createdAt = { ...(createdAt || {}), lt: before };
    const txns = await prisma.walletTransaction.findMany({
      where: { walletId: wallet.id, ...(createdAt && { createdAt }) },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Number(req.query.limit) || 100, 500),
    });
    return success(res, await enrichWalletTxns(txns));
  } catch (e) {
    next(e);
  }
});

/** One ledger row by id, or by payment/reference id (for notification deep links) */
router.get('/transactions/:id', authenticate, async (req, res, next) => {
  try {
    const wallet = await walletService.ensureWallet(req.user.id);
    const id = String(req.params.id || '').trim();
    if (!id) return fail(res, 'Transaction id is required');
    let txn = await prisma.walletTransaction.findFirst({
      where: { walletId: wallet.id, id },
    });
    if (!txn) {
      txn = await prisma.walletTransaction.findFirst({
        where: { walletId: wallet.id, reference: id },
        orderBy: { createdAt: 'desc' },
      });
    }
    if (!txn) return fail(res, 'Transaction not found', 404);
    const [enriched] = await enrichWalletTxns([txn]);
    return success(res, enriched);
  } catch (e) {
    next(e);
  }
});

router.post('/topup', authenticate, idempotency(true), async (req, res, next) => {
  try {
    const config = require('../config');
    const amount = Number(req.body.amount);
    const min = config.wallet?.topupMin || 1;
    const max = config.wallet?.topupMax || 50000;
    if (!amount || amount < min) return fail(res, `Minimum top-up is ₹${min}`);
    if (amount > max) return fail(res, `Maximum top-up is ₹${max.toLocaleString('en-IN')}`);
    const order = await paymentService.createTopupOrder(req.user.id, amount);
    return success(res, order, 'Order created');
  } catch (e) {
    next(e);
  }
});

/** UPI Intent — open GPay/PhonePe directly; no WebView. Body: { amount, app?: gpay|phonepe|paytm|upi } */
router.post('/topup/upi-intent', authenticate, idempotency(true), async (req, res, next) => {
  try {
    const amount = Number(req.body.amount);
    if (!amount || amount < 1) return fail(res, 'Invalid amount');
    const app = String(req.body.app || 'upi').toLowerCase();
    const out = await paymentService.createUpiIntentTopup(req.user.id, amount, app);
    return success(res, out, 'UPI intent created');
  } catch (e) {
    next(e);
  }
});

/** Poll after UPI Intent — settles wallet when Razorpay reports captured */
router.get('/topup/:paymentId/status', authenticate, async (req, res, next) => {
  try {
    const out = await paymentService.pollTopupStatus(req.user.id, req.params.paymentId);
    return success(res, out);
  } catch (e) {
    next(e);
  }
});

router.post('/topup/confirm', authenticate, idempotency(true), async (req, res, next) => {
  try {
    const result = await paymentService.confirmTopup(req.user.id, req.body);
    return success(res, result, 'Wallet credited');
  } catch (e) {
    next(e);
  }
});

/** Tokenised cards from Razorpay (brand + last4 only) — empty when none / not configured */
router.get('/saved-cards', authenticate, async (req, res, next) => {
  try {
    await paymentService.ensureRazorpayCustomer(req.user.id);
    const cards = await paymentService.listSavedCards(req.user.id);
    return success(res, { cards });
  } catch (e) {
    next(e);
  }
});

router.get('/driver/earnings', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const wallet = await walletService.ensureWallet(req.user.id);
    const createdAt = parseRange(req.query);
    const driverId = req.user.driver.id;

    const [txns, rides, cancelledTrips, pendingWithdrawal] = await Promise.all([
      prisma.walletTransaction.findMany({
        where: {
          OR: [{ driverId }, { walletId: wallet.id }],
          ...(createdAt && { createdAt }),
        },
        orderBy: { createdAt: 'desc' },
        take: 300,
      }),
      prisma.ride.findMany({
        where: { driverId, status: 'COMPLETED', ...(createdAt && { completedAt: createdAt }) },
        select: {
          id: true,
          finalFare: true,
          driverEarning: true,
          commissionAmt: true,
          commissionPct: true,
          paymentMethod: true,
          paymentStatus: true,
          discountAmt: true,
        },
      }),
      prisma.ride.count({
        where: { driverId, status: 'CANCELLED', ...(createdAt && { cancelledAt: createdAt }) },
      }),
      prisma.withdrawalRequest.findFirst({ where: { driverId, status: 'PENDING' } }),
    ]);

    const paidOf = (r) => {
      const pay = String(r.paymentStatus || '').toUpperCase();
      return pay === 'PAID' || pay === 'RELEASED';
    };
    // Postpaid rides stay PENDING until the partner collects — do not count yet
    const settled = rides.filter((r) => {
      const method = String(r.paymentMethod || '').toUpperCase();
      if (method !== 'CASH' && method !== 'UPI') return true;
      return paidOf(r);
    });
    const sum = (arr, f) => Number(arr.reduce((s, x) => s + (f(x) || 0), 0).toFixed(2));
    const collectedAtDrop = settled.filter((r) => r.paymentMethod === 'CASH' || r.paymentMethod === 'UPI');
    const duesService = require('../services/duesService');
    const dues = await duesService.forUser(req.user.id);
    const grossFare = sum(settled, (r) => r.finalFare);
    const commission = sum(settled, (r) => r.commissionAmt);
    const pctFromRides = settled.filter((r) => r.commissionPct != null).map((r) => Number(r.commissionPct));
    const commissionPct =
      pctFromRides.length > 0
        ? Number((pctFromRides.reduce((a, b) => a + b, 0) / pctFromRides.length).toFixed(2))
        : grossFare > 0
          ? Number(((commission / grossFare) * 100).toFixed(2))
          : 0;
    return success(res, {
      balance: wallet.balance,
      rideOnlyBalance: Number(wallet.rideOnlyBalance || 0),
      withdrawable: walletService.withdrawableOf(wallet),
      dues,
      trips: settled.length,
      cancelledTrips,
      totalEarnings: sum(settled, (r) => r.driverEarning),
      grossFare,
      commission,
      commissionPct,
      cashCollected: sum(collectedAtDrop, (r) => (r.finalFare || 0) - (r.discountAmt || 0)),
      withdrawals: sum(txns.filter((t) => t.type === 'WITHDRAWAL'), (t) => Math.abs(t.amount)),
      pendingWithdrawal,
      from: createdAt?.gte || null,
      to: createdAt?.lte || null,
      transactions: txns,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/withdrawals', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await withdrawalService.listForDriver(req.user.driver.id));
  } catch (e) {
    next(e);
  }
});

router.post('/withdrawals', authenticate, requireRoles('DRIVER'), idempotency(true), async (req, res, next) => {
  try {
    const request = await withdrawalService.requestWithdrawal(req.user.driver, req.body || {});
    return success(res, request, 'Withdrawal requested', 201);
  } catch (e) {
    next(e);
  }
});

/** Partner payout bank accounts (holder name = registered name, min one once added) */
router.get('/banks', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await bankAccountService.list(req.user.driver.id));
  } catch (e) {
    next(e);
  }
});

router.post('/banks', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { accountNo, ifsc, makePrimary } = req.body || {};
    const account = await bankAccountService.add(req.user.driver.id, req.user.name, {
      accountNo,
      ifsc,
      makePrimary: Boolean(makePrimary),
    });
    return success(res, account, 'Bank account added', 201);
  } catch (e) {
    next(e);
  }
});

router.post('/banks/:id/primary', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await bankAccountService.setPrimary(req.user.driver.id, req.params.id), 'Primary account updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/banks/:id', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    return success(res, await bankAccountService.remove(req.user.driver.id, req.params.id), 'Bank account removed');
  } catch (e) {
    next(e);
  }
});

/** Legacy single-account endpoint: saves the account as primary */
router.put('/bank', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const { bankAccountNo, bankIfsc } = req.body || {};
    const account = await bankAccountService.add(req.user.driver.id, req.user.name, {
      accountNo: bankAccountNo,
      ifsc: bankIfsc,
      makePrimary: true,
    });
    return success(res, {
      bankAccountName: account.accountName,
      bankAccountNo: account.accountNo,
      bankIfsc: account.ifsc,
    }, 'Bank details saved');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
