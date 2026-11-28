const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');
const walletService = require('./walletService');
const notificationService = require('./notificationService');
const { isPostpaid } = require('./rideService');

const QR_TTL_MIN = 15;
const PURPOSE = 'RIDE_PAYMENT';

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

function statusOf(ride) {
  return {
    rideId: ride.id,
    rideNumber: ride.rideNumber,
    paymentMethod: ride.paymentMethod,
    paymentStatus: ride.paymentStatus,
    paidVia: ride.paidVia,
    amount: payableOf(ride),
  };
}

async function loadForDriver(rideId, driverId) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId }, include: { customer: true } });
  if (!ride || ride.driverId !== driverId) throw bad('Ride not found', 404);
  if (ride.status !== 'COMPLETED') throw bad('Collect payment after completing the trip');
  if (!isPostpaid(ride.paymentMethod)) throw bad('This ride was paid from the passenger wallet');
  return ride;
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
async function createCollectQr(rideId, driverId) {
  const ride = await loadForDriver(rideId, driverId);
  if (ride.paymentStatus === 'PAID') return { ...statusOf(ride), alreadyPaid: true };
  const amount = payableOf(ride);
  if (amount < 1) throw bad('Nothing to collect for this ride');

  const reusable = await prisma.payment.findFirst({
    where: { purpose: PURPOSE, referenceId: ride.id, status: 'PENDING', expiresAt: { gt: new Date(Date.now() + 60_000) } },
    orderBy: { createdAt: 'desc' },
  });
  if (reusable) return qrResponse(ride, reusable);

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
}

async function getStatus(rideId) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId } });
  if (!ride) throw bad('Ride not found', 404);
  return statusOf(ride);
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

/** Partner confirms the passenger paid cash (commission was already booked as dues at completion) */
async function confirmCash(rideId, driverId) {
  const ride = await loadForDriver(rideId, driverId);
  if (ride.paymentStatus === 'PAID') return statusOf(ride);
  await closeOpenQrs(ride.id);
  const updated = await prisma.ride.update({
    where: { id: ride.id },
    data: { paymentStatus: 'PAID', paidVia: 'CASH' },
  });
  return statusOf(updated);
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
      if (!ride?.driver || ride.paymentStatus !== 'PAID' || ride.paidVia !== 'UPI_QR') return { duplicate: true };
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
            data: { type: 'WALLET', rideId: ride.id },
          },
        }
      );
      return { settled: true, repaired: true };
    }

    const ride = await tx.ride.findUnique({ where: { id: payment.referenceId }, include: { driver: true } });
    if (!ride?.driver) return { ignored: true };

    const rideClaimed = await tx.ride.updateMany({
      where: { id: ride.id, paymentStatus: { not: 'PAID' } },
      data: { paymentStatus: 'PAID', paidVia: 'UPI_QR' },
    });
    if (rideClaimed.count === 0) {
      console.warn('[razorpay] QR paid but ride already collected', ride.id, payment.id);
      return { ignored: true, reason: 'ride_already_paid' };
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
          data: { type: 'WALLET', rideId: ride.id },
        },
      }
    );
    return { settled: true, rideId: ride.id, rideNumber: ride.rideNumber };
  });

  if (result.settled && result.rideNumber) {
    notificationService
      .notifyUser(payment.userId, 'Payment successful', `₹${payment.amount} paid for ride ${result.rideNumber}. Thank you!`, {
        type: 'RIDE',
        rideId: result.rideId,
      })
      .catch(() => {});
  }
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
  if (pay?.amount && Math.round(payment.amount * 100) !== Number(pay.amount)) {
    console.error('[razorpay] QR amount mismatch', qr.id);
    return { ignored: true };
  }
  if (payment.purpose === 'ROUTE_BOOKING_PAYMENT') {
    return require('./routeTripService').handleBookingQrCredited(payment, pay?.id || null);
  }
  return settleQrPayment(payment, pay?.id || null);
}

/** Local testing without Razorpay keys */
async function simulatePaid(rideId, driverId) {
  if (razorpay || config.isProd) throw bad('Not available', 404);
  const ride = await loadForDriver(rideId, driverId);
  const payment = await prisma.payment.findFirst({
    where: { purpose: PURPOSE, referenceId: ride.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  if (!payment) throw bad('Show the QR first');
  await settleQrPayment(payment, `pay_dev_${payment.id.slice(0, 8)}`);
  return getStatus(ride.id);
}

module.exports = { createCollectQr, getStatus, confirmCash, handleQrCredited, simulatePaid, payableOf };
