const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');
const walletService = require('./walletService');
const notificationService = require('./notificationService');
const { isPostpaid } = require('./rideService');

const QR_TTL_MIN = 15;
const PURPOSE = 'RIDE_PAYMENT';
const WALLET_COLLECT_TTL_SEC = 30 * 60;
const walletCollectKey = (rideId) => `ride:wallet-collect:${rideId}`;

let razorpay = null;
if (config.razorpay.keyId && config.razorpay.keySecret) {
  const Razorpay = require('razorpay');
  razorpay = new Razorpay({ key_id: config.razorpay.keyId, key_secret: config.razorpay.keySecret });
}

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const payableOf = (ride) =>
  Number(Math.max(0, (ride.finalFare ?? ride.estimatedFare ?? 0) - (ride.discountAmt || 0)).toFixed(2));

/** Split the live trip fare so partner collect screens add up to the payable total. */
function breakdownOf(ride) {
  const waiting = Number(ride.waitingCharge || 0);
  const discount = Number(ride.discountAmt || 0);
  const estimated = Number(ride.estimatedFare || 0);
  const finalFare = Number(ride.finalFare ?? estimated + waiting);
  const tripFare = Number(Math.max(0, finalFare - waiting).toFixed(2));
  const km = Number(ride.distanceKm || 0);
  const cat = ride.category || {};
  const parcel = String(ride.type || '').toUpperCase() === 'PARCEL';
  const minFare = parcel ? Number(cat.parcelMinFare || 0) : Number(cat.minFare || 0);
  const multi = String(ride.type || '').toUpperCase() === 'MULTI_CITY';

  const lines = [];
  if (multi || !(minFare > 0)) {
    lines.push({ key: 'trip', amount: tripFare });
  } else if (tripFare > minFare) {
    lines.push({ key: 'base', amount: minFare });
    lines.push({ key: 'distance', km, amount: Number((tripFare - minFare).toFixed(2)) });
  } else {
    lines.push({ key: 'base', amount: tripFare });
    if (km > 0) lines.push({ key: 'distance', km, amount: 0 });
  }
  if (waiting > 0) lines.push({ key: 'waiting', minutes: Number(ride.waitingMin || 0), amount: waiting });
  if (discount > 0) lines.push({ key: 'discount', amount: -discount });
  return lines;
}

function statusOf(ride) {
  return {
    rideId: ride.id,
    rideNumber: ride.rideNumber,
    paymentMethod: ride.paymentMethod,
    paymentStatus: ride.paymentStatus,
    paidVia: ride.paidVia,
    amount: payableOf(ride),
    finalFare: ride.finalFare ?? null,
    estimatedFare: ride.estimatedFare ?? null,
    waitingCharge: Number(ride.waitingCharge || 0),
    waitingMin: Number(ride.waitingMin || 0),
    discountAmt: Number(ride.discountAmt || 0),
    distanceKm: ride.distanceKm ?? null,
    breakdown: breakdownOf(ride),
  };
}

const PICKUP_COLLECT_STATUSES = new Set(['ARRIVED', 'DRIVER_ARRIVING']);

async function loadForDriver(rideId, driverId) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    include: { customer: true, category: true, driver: true },
  });
  if (!ride || ride.driverId !== driverId) throw bad('Ride not found', 404);
  if (!isPostpaid(ride.paymentMethod)) throw bad('This ride was paid from the passenger wallet');

  // Parcel: sender pays at pickup after OTP verify, before start. City rides: after drop.
  if (ride.type === 'PARCEL' && PICKUP_COLLECT_STATUSES.has(ride.status)) {
    const rideService = require('./rideService');
    if (!(await rideService.isPickupVerified(ride.id))) {
      throw bad('Verify the sender OTP at pickup before collecting payment', 409);
    }
    return ride;
  }
  if (ride.status === 'COMPLETED') return ride;
  if (ride.type === 'PARCEL') {
    throw bad('Collect parcel payment when you arrive at pickup', 409);
  }
  throw bad('Collect payment after completing the trip', 409);
}

/** Dev-only QR content when Razorpay keys are not configured (scanning it does not move money) */
function devUpiString(ride, amount) {
  const params = new URLSearchParams({
    pa: 'pathmitra.dev@upi',
    pn: 'Path Mitra India',
    am: amount.toFixed(2),
    cu: 'INR',
    tn: `Ride ${ride.rideNumber}`,
  });
  return `upi://pay?${params.toString()}`;
}

function qrResponse(ride, payment) {
  return {
    ...statusOf(ride),
    paymentId: payment.id,
    imageUrl: payment.qrImageUrl || null,
    upiString: payment.qrImageUrl ? null : devUpiString(ride, payment.amount),
    expiresAt: payment.expiresAt,
    mock: !razorpay,
  };
}

/**
 * Single-use fixed-amount Razorpay UPI QR for the ride fare.
 * Reuses an unexpired QR so re-opening the screen doesn't create a new one.
 */
async function creditPromoIfNeeded(tx, ride, opts = {}) {
  const discountAmt = Number(ride.discountAmt || 0);
  if (!(discountAmt > 0) || !ride.driverId) return null;
  const driver = ride.driver || (await tx.driver.findUnique({ where: { id: ride.driverId } }));
  if (!driver?.userId) return null;
  const wallet = await walletService.ensureWalletTx(tx, driver.userId);
  return walletService.creditInTx(
    tx,
    wallet.id,
    discountAmt,
    'PROMO_CREDIT',
    ride.id,
    `Coupon ${ride.couponCode || ''} discount reimbursed for ${ride.rideNumber}`.replace('  ', ' '),
    ride.driverId,
    null,
    opts
  );
}

async function createCollectQr(rideId, driverId) {
  const redis = require('../config/redis');
  const lockKey = `lock:collect-qr:${rideId}`;
  const token = await redis.acquireLock(lockKey, 20);
  if (!token) throw bad('Payment QR is already being created', 409);
  try {
    const ride = await loadForDriver(rideId, driverId);
    if (ride.paymentStatus === 'PAID') return { ...(await statusWithWallet(ride)), alreadyPaid: true };
    const amount = payableOf(ride);
    if (amount < 1) throw bad('Nothing to collect for this ride');
    await clearWalletCollectRequest(ride.id);

    const reusable = await prisma.payment.findFirst({
      where: {
        purpose: PURPOSE,
        referenceId: ride.id,
        status: 'PENDING',
        expiresAt: { gt: new Date(Date.now() + 60_000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (reusable && Number(reusable.amount) === Number(amount)) return qrResponse(ride, reusable);
    if (reusable) await closeOpenQrs(ride.id);

    if (!razorpay && config.isProd) throw bad('UPI collection is not configured', 503);

    const expiresAt = new Date(Date.now() + QR_TTL_MIN * 60_000);
    const payment = await prisma.payment.create({
      data: {
        userId: ride.customer.userId,
        amount,
        purpose: PURPOSE,
        referenceId: ride.id,
        status: 'PENDING',
        expiresAt,
      },
    });

    if (razorpay) {
      const qr = await breaker.razorpay(() =>
        razorpay.qrCode.create({
          type: 'upi_qr',
          name: 'Path Mitra India',
          usage: 'single_use',
          fixed_amount: true,
          payment_amount: Math.round(amount * 100),
          description: `Ride ${ride.rideNumber}`,
          close_by: Math.floor(expiresAt.getTime() / 1000),
          notes: { rideId: ride.id, paymentId: payment.id },
        })
      );
      const saved = await prisma.payment.update({
        where: { id: payment.id },
        data: { razorpayQrId: qr.id, qrImageUrl: qr.image_url },
      });
      return qrResponse(ride, saved);
    }
    return qrResponse(ride, payment);
  } finally {
    await redis.releaseLock(lockKey, token);
  }
}

async function walletCollectRequested(rideId) {
  const redis = require('../config/redis');
  return Boolean(await redis.get(walletCollectKey(rideId)));
}

async function clearWalletCollectRequest(rideId) {
  const redis = require('../config/redis');
  await redis.del(walletCollectKey(rideId));
}

async function statusWithWallet(ride) {
  const base = statusOf(ride);
  const unpaid = base.paymentStatus !== 'PAID' && base.paymentStatus !== 'RELEASED';
  base.walletCollectRequested = unpaid ? await walletCollectRequested(ride.id) : false;
  return base;
}

async function getStatus(rideId) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId }, include: { category: true } });
  if (!ride) throw bad('Ride not found', 404);
  return statusWithWallet(ride);
}

async function closeOpenQrs(rideId) {
  const open = await prisma.payment.findMany({ where: { purpose: PURPOSE, referenceId: rideId, status: 'PENDING' } });
  if (!open.length) return;
  await prisma.payment.updateMany({
    where: { id: { in: open.map((p) => p.id) }, status: 'PENDING' },
    data: { status: 'FAILED' },
  });
  if (razorpay) {
    await Promise.all(
      open.filter((p) => p.razorpayQrId).map((p) => breaker.razorpay(() => razorpay.qrCode.close(p.razorpayQrId)).catch(() => {}))
    );
  }
}

async function capturedCollectQr(rideId) {
  return prisma.payment.findFirst({
    where: { purpose: PURPOSE, referenceId: rideId, status: 'SUCCESS' },
    orderBy: { createdAt: 'desc' },
  });
}

async function refundQrPaidAfterCash(payment, razorpayPaymentId) {
  const ride = await prisma.ride.findUnique({
    where: { id: payment.referenceId },
    include: { customer: true },
  });
  const paidVia = String(ride?.paidVia || '').toUpperCase();
  if (!ride || paidVia === 'UPI_QR') return { skipped: true };
  const payId = razorpayPaymentId || payment.razorpayPaymentId;
  if (payId && payment.status !== 'REFUNDED') {
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'SUCCESS', razorpayPaymentId: payId },
    });
  }
  const fresh = await prisma.payment.findUnique({ where: { id: payment.id } });
  const prepaid = require('./prepaidPayService');
  const out = await prepaid.refundCaptured({
    payment: { ...fresh, razorpayPaymentId: payId || fresh.razorpayPaymentId },
    amount: Number(fresh.amount),
    notes: `QR paid after cash for ${ride.rideNumber}`,
  });
  if (out.fallbackWallet && ride.customer?.userId) {
    const wallet = await walletService.ensureWallet(ride.customer.userId);
    await walletService.credit(
      wallet.id,
      Number(fresh.amount),
      'REFUND',
      ride.id,
      `UPI QR refund after cash payment for ${ride.rideNumber}`
    );
  }
  return out;
}

/** Partner confirms the passenger paid cash (commission was already booked as dues at completion) */
async function confirmCash(rideId, driverId) {
  const ride = await loadForDriver(rideId, driverId);
  if (ride.paymentStatus === 'PAID') return getStatus(ride.id);
  const paidQr = await capturedCollectQr(ride.id);
  if (paidQr) {
    await settleQrPayment(paidQr, paidQr.razorpayPaymentId);
    return getStatus(ride.id);
  }
  await closeOpenQrs(ride.id);
  await clearWalletCollectRequest(ride.id);
  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.ride.updateMany({
      where: { id: ride.id, paymentStatus: { notIn: ['PAID', 'RELEASED'] } },
      data: { paymentStatus: 'PAID', paidVia: 'CASH' },
    });
    if (claimed.count === 0) {
      const fresh = await tx.ride.findUnique({ where: { id: ride.id } });
      return fresh;
    }
    const fresh = await tx.ride.findUnique({
      where: { id: ride.id },
      include: { driver: true },
    });
    await creditPromoIfNeeded(tx, fresh);
    return fresh;
  });
  return getStatus(updated.id);
}

/** Partner asks the passenger to pay this postpaid fare from their PathMitra wallet. */
async function requestWallet(rideId, driverId) {
  const ride = await loadForDriver(rideId, driverId);
  if (ride.paymentStatus === 'PAID' || ride.paymentStatus === 'RELEASED') return getStatus(ride.id);
  const amount = payableOf(ride);
  if (amount < 1) throw bad('Nothing to collect for this ride');
  await closeOpenQrs(ride.id);
  const redis = require('../config/redis');
  await redis.set(walletCollectKey(ride.id), '1', WALLET_COLLECT_TTL_SEC);
  const passengerUserId = ride.customer?.userId;
  if (passengerUserId) {
    notificationService
      .notifyUser(
        passengerUserId,
        'Pay from wallet',
        `Your partner requested ₹${amount} from your wallet for ${ride.rideNumber}.`,
        {
          type: 'WALLET',
          rideId: ride.id,
          ...(ride.category?.slug ? { categorySlug: ride.category.slug } : {}),
          ...(ride.category?.name || ride.category?.slug
            ? { vehicleCategory: ride.category.name || ride.category.slug }
            : {}),
          i18nTitleKey: 'notify.payment.walletRequest.title',
          i18nBodyKey: 'notify.payment.walletRequest.body',
          i18nVars: { amount, rideNumber: ride.rideNumber },
        }
      )
      .catch(() => {});
  }
  return getStatus(ride.id);
}

async function cancelWalletRequest(rideId, driverId) {
  const ride = await loadForDriver(rideId, driverId);
  await clearWalletCollectRequest(ride.id);
  return getStatus(ride.id);
}

/**
 * Passenger confirms wallet pay after the partner requested it.
 * Debits the passenger wallet and credits the partner the full fare.
 */
async function payWallet(rideId, customerId) {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    include: { customer: true, category: true, driver: true },
  });
  if (!ride || ride.customerId !== customerId) throw bad('Ride not found', 404);
  if (!isPostpaid(ride.paymentMethod)) throw bad('This ride was paid from the passenger wallet');
  if (ride.paymentStatus === 'PAID' || ride.paymentStatus === 'RELEASED') return getStatus(ride.id);
  if (!(await walletCollectRequested(ride.id))) {
    throw require('../lib/i18n').appError('WALLET_PAY_NOT_REQUESTED', 409);
  }
  if (ride.type === 'PARCEL' && PICKUP_COLLECT_STATUSES.has(ride.status)) {
    const rideService = require('./rideService');
    if (!(await rideService.isPickupVerified(ride.id))) {
      throw bad('Verify the sender OTP at pickup before collecting payment', 409);
    }
  } else if (ride.status !== 'COMPLETED') {
    throw bad('Collect payment after completing the trip', 409);
  }

  const amount = payableOf(ride);
  if (amount < 1) throw bad('Nothing to collect for this ride');
  const passengerUserId = ride.customer?.userId;
  const driverUserId = ride.driver?.userId;
  if (!passengerUserId || !driverUserId) throw bad('Ride not found', 404);

  await closeOpenQrs(ride.id);

  const passengerWallet = await walletService.ensureWallet(passengerUserId);
  const driverWallet = await walletService.ensureWallet(driverUserId);
  if (Number(passengerWallet.balance) < amount) {
    throw require('../lib/i18n').appError('INSUFFICIENT_BALANCE', 400);
  }

  await walletService.withLockedWallets([passengerWallet.id, driverWallet.id], async (tx, locked) => {
    const claimed = await tx.ride.updateMany({
      where: { id: ride.id, paymentStatus: { notIn: ['PAID', 'RELEASED'] } },
      data: { paymentStatus: 'PAID', paidVia: 'WALLET' },
    });
    if (claimed.count === 0) return;

    await walletService.debitInTx(
      tx,
      passengerWallet.id,
      amount,
      'RIDE_DEBIT',
      ride.id,
      `Ride ${ride.rideNumber}`,
      null,
      { _locked: locked }
    );
    await walletService.creditInTx(
      tx,
      driverWallet.id,
      amount,
      'RIDE_CREDIT',
      ride.id,
      `Wallet ₹${amount} received for ${ride.rideNumber}`,
      ride.driverId,
      null,
      {
        _locked: locked,
        notify: {
          title: 'Payment received',
          body: `₹${amount} wallet payment received for ${ride.rideNumber}.`,
          data: {
            type: 'WALLET',
            rideId: ride.id,
            i18nTitleKey: 'notify.payment.received.title',
            i18nBodyKey: 'notify.payment.received.body',
            i18nVars: { amount, rideNumber: ride.rideNumber },
          },
        },
      }
    );
    const fresh = await tx.ride.findUnique({ where: { id: ride.id }, include: { driver: true } });
    await creditPromoIfNeeded(tx, fresh, { _locked: locked });
  });

  await clearWalletCollectRequest(ride.id);
  return getStatus(ride.id);
}

/**
 * QR payment captured: money is with the platform, so credit the full fare to the partner.
 * Net effect equals a cash ride (fare − commission), and it auto-clears dues.
 * Only PENDING payments settle. Closed (FAILED) QRs after cash confirm never resurrect.
 * If the ride is already PAID (cash), we keep the payment SUCCESS for recon but do not credit again.
 * Claim + ride PAID + partner credit commit in ONE transaction (no orphan SUCCESS).
 */
async function settleQrPayment(payment, razorpayPaymentId) {
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: { status: 'SUCCESS', razorpayPaymentId },
    });
    if (claimed.count === 0) {
      // Repair: SUCCESS payment but missing RIDE_CREDIT (crash after claim)
      const ride = await tx.ride.findUnique({ where: { id: payment.referenceId }, include: { driver: true } });
      if (ride?.paymentStatus === 'PAID' && String(ride.paidVia || '').toUpperCase() === 'CASH') {
        return { refundCashRace: true };
      }
      if (!ride?.driver) return { duplicate: true };
      if (ride.paymentStatus !== 'PAID' && ride.paymentStatus !== 'RELEASED') {
        await tx.ride.updateMany({
          where: { id: ride.id, paymentStatus: { notIn: ['PAID', 'RELEASED'] } },
          data: { paymentStatus: 'PAID', paidVia: 'UPI_QR' },
        });
      } else if (ride.paidVia !== 'UPI_QR') {
        return { duplicate: true };
      }
      const wallet = await walletService.ensureWalletTx(tx, ride.driver.userId);
      const existing = await walletService.findDuplicate(tx, wallet.id, 'RIDE_CREDIT', ride.id, null);
      if (existing) return { duplicate: true };
      await walletService.creditInTx(
        tx,
        wallet.id,
        payment.amount,
        'RIDE_CREDIT',
        ride.id,
        `UPI ₹${payment.amount} received via QR for ${ride.rideNumber}`,
        ride.driverId,
        null,
        {
          notify: {
            title: 'Payment received',
            body: `₹${payment.amount} UPI received for ${ride.rideNumber}.`,
            data: {
              type: 'WALLET',
              rideId: ride.id,
              i18nTitleKey: 'notify.payment.received.title',
              i18nBodyKey: 'notify.payment.received.body',
              i18nVars: { amount: payment.amount, rideNumber: ride.rideNumber },
            },
          },
        }
      );
      const paidRide = await tx.ride.findUnique({ where: { id: ride.id }, include: { driver: true } });
      await creditPromoIfNeeded(tx, paidRide);
      return { settled: true, repaired: true };
    }

    const ride = await tx.ride.findUnique({ where: { id: payment.referenceId }, include: { driver: true } });
    if (!ride?.driver) return { ignored: true };

    const rideClaimed = await tx.ride.updateMany({
      where: { id: ride.id, paymentStatus: { notIn: ['PAID', 'RELEASED'] } },
      data: { paymentStatus: 'PAID', paidVia: 'UPI_QR' },
    });
    if (rideClaimed.count === 0) {
      console.warn('[razorpay] QR paid but ride already collected', ride.id, payment.id);
      const fresh = await tx.ride.findUnique({ where: { id: ride.id }, select: { paidVia: true } });
      return {
        ignored: true,
        reason: 'ride_already_paid',
        refundCashRace: String(fresh?.paidVia || '').toUpperCase() !== 'UPI_QR',
      };
    }

    const wallet = await walletService.ensureWalletTx(tx, ride.driver.userId);
    await walletService.creditInTx(
      tx,
      wallet.id,
      payment.amount,
      'RIDE_CREDIT',
      ride.id,
      `UPI ₹${payment.amount} received via QR for ${ride.rideNumber}`,
      ride.driverId,
      null,
      {
        notify: {
          title: 'Payment received',
          body: `₹${payment.amount} UPI received for ${ride.rideNumber}.`,
          data: {
            type: 'WALLET',
            rideId: ride.id,
            i18nTitleKey: 'notify.payment.received.title',
            i18nBodyKey: 'notify.payment.received.body',
            i18nVars: { amount: payment.amount, rideNumber: ride.rideNumber },
          },
        },
      }
    );
    await creditPromoIfNeeded(tx, ride);
    return { settled: true, rideId: ride.id, rideNumber: ride.rideNumber };
  });

  if (result?.refundCashRace) {
    await refundQrPaidAfterCash(payment, razorpayPaymentId).catch((e) => {
      console.warn('[razorpay] QR refund after cash failed', payment.id, e.message);
    });
  }

  // One ride outcome for the passenger is Trip completed. Fare collect is not a second inbox/push.
  // Wallet top-up, refunds, and penalties still notify through their own wallet flows.
  return result;
}

/** Razorpay `qr_code.credited` webhook — city rides or route bookings */
async function handleQrCredited(event) {
  const qr = event?.payload?.qr_code?.entity;
  const pay = event?.payload?.payment?.entity;
  if (!qr?.id) return { ignored: true };
  const payment = await prisma.payment.findFirst({
    where: {
      razorpayQrId: qr.id,
      purpose: { in: [PURPOSE, 'ROUTE_BOOKING_PAYMENT'] },
    },
  });
  if (!payment) return { ignored: true };
  if (pay?.amount == null || Math.round(payment.amount * 100) !== Number(pay.amount)) {
    console.error('[razorpay] QR amount missing or mismatch', qr.id);
    return { ignored: true, reason: 'amount_mismatch' };
  }
  if (payment.purpose === 'ROUTE_BOOKING_PAYMENT') {
    return require('./routeTripService').handleBookingQrCredited(payment, pay?.id || null);
  }
  return settleQrPayment(payment, pay?.id || null);
}

/** Local testing without Razorpay keys — requires ALLOW_PAYMENT_SIMULATION=true */
async function simulatePaid(rideId, driverId) {
  if (razorpay || config.isProd || !config.allowPaymentSimulation) throw bad('Not available', 404);
  const ride = await loadForDriver(rideId, driverId);
  const payment = await prisma.payment.findFirst({
    where: { purpose: PURPOSE, referenceId: ride.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  if (!payment) throw bad('Show the QR first');
  await settleQrPayment(payment, `pay_dev_${payment.id.slice(0, 8)}`);
  return getStatus(ride.id);
}

module.exports = {
  createCollectQr,
  getStatus,
  confirmCash,
  requestWallet,
  cancelWalletRequest,
  payWallet,
  handleQrCredited,
  simulatePaid,
  payableOf,
};
