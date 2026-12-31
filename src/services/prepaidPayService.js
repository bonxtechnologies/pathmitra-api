/**
 * Prepaid Razorpay checkout for scheduled inventory (route book + corridor request)
 * and original-method refunds. Wallet top-up stays in paymentService.
 */
const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');
const paymentService = require('./paymentService');
const ledger = require('./ledgerService');
const { appError } = require('../lib/i18n');

const ROUTE_PREPAID = 'ROUTE_PREPAID';
const CORRIDOR_PREPAID = 'CORRIDOR_PREPAID';
const CHECKOUT_PURPOSES = new Set(['WALLET_TOPUP', ROUTE_PREPAID, CORRIDOR_PREPAID]);
const PREPAID_TTL_MIN = 15;
const round2 = (n) => Number(Number(n || 0).toFixed(2));

function bad(message, status = 400, code = null) {
  if (code) return appError(code, status, null, message);
  return Object.assign(new Error(message), { status });
}

const isCheckoutPurpose = (purpose) => CHECKOUT_PURPOSES.has(String(purpose || ''));
const isPrepaidPurpose = (purpose) => purpose === ROUTE_PREPAID || purpose === CORRIDOR_PREPAID;

function checkoutPayload(payment) {
  return {
    paymentId: payment.id,
    orderId: payment.razorpayOrderId,
    amount: payment.amount,
    currency: 'INR',
    keyId: paymentService.isLive() ? config.razorpay.keyId : 'rzp_test_dev',
    mock: !paymentService.isLive(),
    checkoutUrl: `${config.publicApiUrl}/api/payments/checkout/${payment.id}`,
    purpose: payment.purpose,
    referenceId: payment.referenceId,
  };
}

async function createPrepaidOrder(userId, amount, purpose, referenceId, payload = null) {
  const fare = round2(amount);
  if (!(fare > 0)) throw bad('Invalid amount');
  if (!isPrepaidPurpose(purpose)) throw bad('Invalid payment purpose');

  const payment = await prisma.payment.create({
    data: {
      userId,
      amount: fare,
      purpose,
      referenceId: String(referenceId),
      status: 'PENDING',
      payload: payload || undefined,
      expiresAt: new Date(Date.now() + PREPAID_TTL_MIN * 60000),
    },
  });

  const razorpay = paymentService.razorpayClient();
  if (!razorpay) {
    if (config.isProd || !config.allowPaymentSimulation) throw bad('Payments are not configured', 503);
    const mockOrderId = `order_dev_${payment.id.slice(0, 8)}`;
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { razorpayOrderId: mockOrderId },
    });
    return { ...checkoutPayload(updated), needsPayment: true };
  }

  const order = await breaker.razorpay(() =>
    razorpay.orders.create({
      amount: Math.round(fare * 100),
      currency: 'INR',
      receipt: payment.id,
      notes: { userId, purpose, referenceId: String(referenceId), paymentId: payment.id },
    })
  );
  const updated = await prisma.payment.update({
    where: { id: payment.id },
    data: { razorpayOrderId: order.id },
  });
  return { ...checkoutPayload(updated), needsPayment: true };
}

async function postPrepaidCapture(tx, { bookingId, fare, code, ref }) {
  const amount = round2(fare);
  if (!(amount > 0)) return;
  await ledger.postJournal(tx, {
    reference: `RB_UPI:${ref || bookingId}`,
    kind: 'ROUTE_PREPAID',
    memo: `Prepaid UPI ${code || bookingId}`,
    lines: [
      { account: 'RAZORPAY_CLEARING', amount },
      { account: 'RIDE_CLEARING', amount: -amount },
    ],
  });
}

async function postPrepaidRefund(tx, { bookingId, amount, paymentId }) {
  const value = round2(amount);
  if (!(value > 0)) return;
  await ledger.postJournal(tx, {
    reference: `RB_UPI_RF:${paymentId}:${bookingId}:${value}`,
    kind: 'ROUTE_PREPAID_REFUND',
    memo: `Prepaid UPI refund ${bookingId}`,
    lines: [
      { account: 'RIDE_CLEARING', amount: value },
      { account: 'RAZORPAY_CLEARING', amount: -value },
    ],
  });
}

/**
 * Capture succeeded: lock inventory (route) or mark corridor request paid.
 * Idempotent if payment is already SUCCESS.
 */
async function settlePrepaid(payment, razorpayPaymentId, razorpaySignature) {
  if (!isPrepaidPurpose(payment.purpose)) throw bad('Invalid prepaid payment');
  const payId = razorpayPaymentId || `pay_dev_${payment.id.slice(0, 8)}`;

  const claimed = await prisma.payment.updateMany({
    where: { id: payment.id, status: 'PENDING' },
    data: { status: 'SUCCESS', razorpayPaymentId: payId, razorpaySignature: razorpaySignature || null },
  });
  const fresh = await prisma.payment.findUnique({ where: { id: payment.id } });
  if (!fresh || fresh.status !== 'SUCCESS') throw bad('Payment is not pending', 409);

  if (fresh.purpose === ROUTE_PREPAID) {
    const routeTripService = require('./routeTripService');
    return routeTripService.confirmPrepaidBooking(fresh, { alreadyClaimed: claimed.count > 0 });
  }
  const corridorMatchService = require('./corridorMatchService');
  return corridorMatchService.confirmPrepaidRequest(fresh, { alreadyClaimed: claimed.count > 0 });
}

async function confirmPrepaid(userId, { paymentId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const payment = await prisma.payment.findUnique({ where: { id: String(paymentId || '') } });
  if (!payment || payment.userId !== userId) throw bad('Invalid payment');
  if (!isPrepaidPurpose(payment.purpose)) throw bad('Invalid payment');
  if (payment.status === 'SUCCESS') {
    return settlePrepaid(payment, payment.razorpayPaymentId, payment.razorpaySignature);
  }
  if (payment.status !== 'PENDING') throw bad('Payment is not pending');

  if (paymentService.isLive()) {
    const orderId = razorpayOrderId || payment.razorpayOrderId;
    if (
      orderId !== payment.razorpayOrderId ||
      !paymentService.verifyCheckoutSignature(orderId, razorpayPaymentId, razorpaySignature)
    ) {
      throw bad('Payment verification failed');
    }
    await paymentService.assertCapturedPayment(razorpayPaymentId, orderId, payment.amount);
  } else if (config.isProd || !config.allowPaymentSimulation) {
    throw bad('Payments are not configured', 503);
  }

  return settlePrepaid(
    payment,
    razorpayPaymentId || `pay_dev_${payment.id.slice(0, 8)}`,
    razorpaySignature || null
  );
}

async function pollPrepaidStatus(userId, paymentId) {
  const payment = await prisma.payment.findUnique({ where: { id: String(paymentId) } });
  if (!payment || payment.userId !== userId || !isPrepaidPurpose(payment.purpose)) {
    throw bad('Payment not found', 404);
  }
  if (payment.status === 'SUCCESS') {
    const out = await settlePrepaid(payment, payment.razorpayPaymentId, payment.razorpaySignature);
    return { status: 'SUCCESS', ...((out && typeof out === 'object') ? out : {}) };
  }
  if (payment.status === 'FAILED') return { status: 'FAILED' };

  const razorpay = paymentService.razorpayClient();
  if (razorpay && payment.razorpayOrderId) {
    const res = await razorpay.orders.fetchPayments(payment.razorpayOrderId);
    const items = Array.isArray(res?.items) ? res.items : [];
    const expected = Math.round(payment.amount * 100);
    const captured = items.find((p) => p.status === 'captured' && Number(p.amount) === expected);
    if (captured) {
      const out = await settlePrepaid(payment, captured.id, null);
      return { status: 'SUCCESS', ...((out && typeof out === 'object') ? out : {}) };
    }
  } else if (!paymentService.isLive() && config.allowPaymentSimulation && !config.isProd) {
    const out = await settlePrepaid(payment, `pay_dev_${payment.id.slice(0, 8)}`, null);
    return { status: 'SUCCESS', ...((out && typeof out === 'object') ? out : {}) };
  }
  return { status: 'PENDING' };
}

async function findCapturedPayment({ purpose, referenceId, razorpayPaymentId }) {
  if (razorpayPaymentId) {
    const byPay = await prisma.payment.findFirst({
      where: { razorpayPaymentId: String(razorpayPaymentId), status: { in: ['SUCCESS', 'REFUNDED'] } },
    });
    if (byPay) return byPay;
  }
  if (purpose && referenceId) {
    return prisma.payment.findFirst({
      where: { purpose, referenceId: String(referenceId), status: { in: ['SUCCESS', 'REFUNDED'] } },
      orderBy: { createdAt: 'desc' },
    });
  }
  return null;
}

/**
 * Refund `amount` to the original Razorpay payment. Partial refunds allowed.
 * Returns { refunded, fallbackWallet } — caller credits wallet only when fallbackWallet.
 */
async function refundCaptured({ payment, amount, notes, bookingId = null }) {
  const want = round2(amount);
  if (!payment || !(want > 0)) return { refunded: 0, fallbackWallet: false };

  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw`SELECT id, amount, "refundedAmount", "razorpayPaymentId", purpose, status FROM "Payment" WHERE id = ${payment.id} FOR UPDATE`;
      const locked = Array.isArray(rows) ? rows[0] : rows;
      if (!locked) return { refunded: 0, fallbackWallet: false };
      const already = round2(locked.refundedAmount || 0);
      const remaining = round2(Math.max(0, Number(locked.amount) - already));
      const value = round2(Math.min(want, remaining));
      if (!(value > 0)) return { refunded: 0, fallbackWallet: false };

      const payId = locked.razorpayPaymentId;
      const mock = !payId || String(payId).startsWith('pay_dev_') || !paymentService.isLive();
      if (!mock) {
        const razorpay = paymentService.razorpayClient();
        if (!razorpay) throw new Error('Razorpay is not configured');
        await breaker.razorpay(() =>
          razorpay.payments.refund(payId, {
            amount: Math.round(value * 100),
            speed: 'normal',
            notes: {
              paymentId: locked.id,
              purpose: locked.purpose,
              ...(bookingId ? { bookingId } : {}),
              ...(notes ? { note: String(notes).slice(0, 120) } : {}),
            },
          })
        );
      }
      const nextRefunded = round2(already + value);
      await tx.payment.update({
        where: { id: locked.id },
        data: {
          refundedAmount: nextRefunded,
          ...(nextRefunded + 0.001 >= Number(locked.amount) ? { status: 'REFUNDED' } : {}),
        },
      });
      if (bookingId) {
        await postPrepaidRefund(tx, { bookingId, amount: value, paymentId: locked.id });
      }
      return { refunded: value, fallbackWallet: false };
    });
  } catch (e) {
    console.warn('[prepaid] razorpay refund failed', payment.id, e.message);
    return { refunded: 0, fallbackWallet: true, error: e.message };
  }
}

async function refundBookingHold(booking, amount, notes) {
  const value = round2(amount);
  if (!(value > 0) || !booking) return { refunded: 0, fallbackWallet: true };
  const payment = await findCapturedPayment({
    purpose: ROUTE_PREPAID,
    referenceId: booking.id,
    razorpayPaymentId: booking.razorpayPaymentId,
  });
  if (!payment) {
    const corridorPay = booking.razorpayPaymentId
      ? await findCapturedPayment({ razorpayPaymentId: booking.razorpayPaymentId })
      : null;
    if (!corridorPay) return { refunded: 0, fallbackWallet: true };
    return refundCaptured({ payment: corridorPay, amount: value, notes, bookingId: booking.id });
  }
  return refundCaptured({ payment, amount: value, notes, bookingId: booking.id });
}

async function refundCorridorRequest(request, amount, notes) {
  const value = round2(amount);
  if (!request || !(value > 0)) return { refunded: 0 };
  const payment = await findCapturedPayment({
    purpose: CORRIDOR_PREPAID,
    referenceId: request.id,
    razorpayPaymentId: request.razorpayPaymentId,
  });
  if (!payment || payment.status === 'REFUNDED') return { refunded: 0 };
  const out = await refundCaptured({ payment, amount: value, notes, bookingId: request.bookingId || request.id });
  if (out.fallbackWallet) {
    const customer = await prisma.customer.findUnique({ where: { id: request.customerId } });
    if (customer) {
      const walletService = require('./walletService');
      const wallet = await walletService.ensureWallet(customer.userId);
      await walletService
        .credit(wallet.id, value, 'REFUND', null, notes || 'Corridor prepaid refund')
        .catch((err) => console.warn('[prepaid] corridor wallet fallback', err.message));
    }
  }
  return out;
}

async function refundRideUpi(ride, amount, notes) {
  const payment = await findCapturedPayment({
    purpose: 'RIDE_PAYMENT',
    referenceId: ride.id,
    razorpayPaymentId: null,
  });
  if (!payment?.razorpayPaymentId) return { refunded: 0, fallbackWallet: true };
  return refundCaptured({ payment, amount, notes, bookingId: null });
}

function isPrepaidUpiBooking(booking) {
  return (
    String(booking?.paymentMethod || '').toUpperCase() === 'UPI' &&
    Boolean(booking?.razorpayPaymentId) &&
    ['HELD', 'RELEASED', 'REFUNDED'].includes(String(booking?.paymentStatus || ''))
  );
}

module.exports = {
  ROUTE_PREPAID,
  CORRIDOR_PREPAID,
  PREPAID_TTL_MIN,
  isCheckoutPurpose,
  isPrepaidPurpose,
  createPrepaidOrder,
  settlePrepaid,
  confirmPrepaid,
  pollPrepaidStatus,
  postPrepaidCapture,
  refundCaptured,
  refundBookingHold,
  refundCorridorRequest,
  refundRideUpi,
  findCapturedPayment,
  isPrepaidUpiBooking,
};
