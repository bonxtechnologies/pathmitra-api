const crypto = require('crypto');
const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');

let razorpay = null;
if (config.razorpay.keyId && config.razorpay.keySecret) {
  const Razorpay = require('razorpay');
  razorpay = new Razorpay({
    key_id: config.razorpay.keyId,
    key_secret: config.razorpay.keySecret,
  });
}

const isLive = () => !!razorpay;

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function verifyCheckoutSignature(orderId, paymentId, signature) {
  const expected = crypto
    .createHmac('sha256', config.razorpay.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  return safeEqual(expected, signature);
}

function verifyWebhookSignature(rawBody, signature) {
  if (!config.razorpay.webhookSecret) return false;
  const expected = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(rawBody).digest('hex');
  return safeEqual(expected, signature);
}

async function createTopupOrder(userId, amount) {
  if (amount > 50000) throw bad('Maximum top-up is ₹50,000');
  const payment = await prisma.payment.create({
    data: {
      userId,
      amount,
      purpose: 'WALLET_TOPUP',
      status: 'PENDING',
    },
  });

  if (!razorpay) {
    if (config.isProd) throw bad('Payments are not configured', 503);
    const mockOrderId = `order_dev_${payment.id.slice(0, 8)}`;
    await prisma.payment.update({
      where: { id: payment.id },
      data: { razorpayOrderId: mockOrderId },
    });
    return {
      paymentId: payment.id,
      orderId: mockOrderId,
      amount,
      currency: 'INR',
      keyId: 'rzp_test_dev',
      mock: true,
      checkoutUrl: `${config.publicApiUrl}/api/payments/checkout/${payment.id}`,
    };
  }

  const order = await breaker.razorpay(() =>
    razorpay.orders.create({
      amount: Math.round(amount * 100),
      currency: 'INR',
      receipt: payment.id,
      notes: { userId, purpose: 'WALLET_TOPUP' },
    })
  );

  await prisma.payment.update({
    where: { id: payment.id },
    data: { razorpayOrderId: order.id },
  });

  return {
    paymentId: payment.id,
    orderId: order.id,
    amount,
    currency: 'INR',
    keyId: config.razorpay.keyId,
    checkoutUrl: `${config.publicApiUrl}/api/payments/checkout/${payment.id}`,
  };
}

/**
 * Marks payment SUCCESS exactly once and credits the wallet in the SAME DB transaction.
 * Called by the app (after checkout) and by the Razorpay webhook — whichever lands first wins.
 * Safe under retries: unique TOPUP reference = payment.id; also repairs orphan SUCCESS without credit.
 */
async function settleSuccess(payment, razorpayPaymentId, razorpaySignature) {
  const walletService = require('./walletService');
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: { status: 'SUCCESS', razorpayPaymentId, razorpaySignature },
    });
    const wallet = await walletService.ensureWalletTx(tx, payment.userId);
    const existing = await walletService.findDuplicate(tx, wallet.id, 'TOPUP', null, payment.id);
    if (!existing) {
      const pay = claimed.count > 0 ? { status: 'SUCCESS' } : await tx.payment.findUnique({ where: { id: payment.id } });
      if (pay?.status === 'SUCCESS') {
        await walletService.creditInTx(
          tx,
          wallet.id,
          payment.amount,
          'TOPUP',
          null,
          `Razorpay top-up ${razorpayPaymentId || payment.razorpayOrderId}`,
          null,
          null,
          {
            reference: payment.id,
            notify: {
              title: 'Wallet topped up',
              body: `₹${payment.amount} added to your wallet.`,
              data: { type: 'WALLET', paymentId: payment.id },
            },
          }
        );
      }
    }
    const fresh = await tx.wallet.findUnique({ where: { id: wallet.id } });
    return { success: true, amount: payment.amount, balance: fresh?.balance ?? null };
  });
}

/**
 * Persist Razorpay webhook event id once. Returns false if already processed.
 * Call before side effects; settle paths are still idempotent if this races.
 */
async function claimWebhookEvent(event) {
  const eventId = event?.id ? String(event.id) : null;
  if (!eventId) return true;
  try {
    await prisma.paymentWebhookEvent.create({
      data: { id: eventId, event: String(event.event || 'unknown').slice(0, 80) },
    });
    return true;
  } catch (e) {
    if (e.code === 'P2002') return false;
    throw e;
  }
}

async function confirmTopup(userId, { paymentId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.userId !== userId) throw bad('Invalid payment');
  if (payment.status === 'SUCCESS') {
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    return { success: true, amount: payment.amount, balance: wallet?.balance ?? null, alreadyCredited: true };
  }
  if (payment.status !== 'PENDING') throw bad('Payment is not pending');

  if (razorpay) {
    const orderId = razorpayOrderId || payment.razorpayOrderId;
    if (orderId !== payment.razorpayOrderId || !verifyCheckoutSignature(orderId, razorpayPaymentId, razorpaySignature)) {
      throw bad('Payment verification failed');
    }
  } else if (config.isProd) {
    throw bad('Payments are not configured', 503);
  }

  const result = await settleSuccess(payment, razorpayPaymentId || `pay_dev_${payment.id.slice(0, 8)}`, razorpaySignature || null);

  // Referral: first wallet top-up also completes PENDING invite
  try {
    await require('./referralService').tryCompleteForReferee(userId, 'wallet top-up');
  } catch (e) {
    console.warn('[referral] complete after topup failed:', e.message);
  }

  return result;
}

/** Razorpay webhook: payment.captured / order.paid / payment.failed / qr_code.credited */
async function handleWebhook(event) {
  // Fast path: already handled this event.id (money paths are also idempotent)
  if (event?.id) {
    const seen = await prisma.paymentWebhookEvent.findUnique({ where: { id: String(event.id) } });
    if (seen) return { duplicate: true };
  }

  let result = { ignored: true };
  if (event?.event === 'qr_code.credited') {
    result = await require('./ridePaymentService').handleQrCredited(event);
  } else {
    const entity = event?.payload?.payment?.entity;
    const orderId = entity?.order_id || event?.payload?.order?.entity?.id;
    if (orderId) {
      const payment = await prisma.payment.findFirst({ where: { razorpayOrderId: orderId } });
      if (payment) {
        if (['payment.captured', 'order.paid'].includes(event.event)) {
          if (entity?.amount && Math.round(payment.amount * 100) !== Number(entity.amount)) {
            console.error('[razorpay] amount mismatch', orderId);
            result = { ignored: true };
          } else {
            await settleSuccess(payment, entity?.id || null, null);
            result = { settled: true };
          }
        } else if (event.event === 'payment.failed') {
          await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'FAILED' } });
          result = { failed: true };
        }
      }
    }
  }

  // Record event only after side effects succeed so Razorpay retries still work on 5xx
  if (!result.ignored) await claimWebhookEvent(event);
  return result;
}

async function getPaymentForCheckout(paymentId) {
  return prisma.payment.findUnique({ where: { id: paymentId } });
}

/**
 * Support tool for "money left my bank but my wallet did not change": asks Razorpay what happened
 * to the order and credits the wallet only if a payment for exactly this amount was captured.
 * Safe to press many times — settleSuccess credits a payment at most once.
 */
async function recheckTopup(paymentId) {
  const payment = await prisma.payment.findUnique({ where: { id: String(paymentId) } });
  if (!payment || payment.purpose !== 'WALLET_TOPUP') throw bad('Top-up not found', 404);
  if (payment.status === 'SUCCESS') return { status: 'SUCCESS', credited: false, alreadyCredited: true };
  if (!payment.razorpayOrderId) throw bad('This top-up never reached Razorpay', 409);
  if (!razorpay) throw bad('Razorpay is not configured', 503);

  const res = await breaker.razorpay(() => razorpay.orders.fetchPayments(payment.razorpayOrderId));
  const items = Array.isArray(res?.items) ? res.items : [];
  const expected = Math.round(payment.amount * 100);
  const captured = items.find((p) => p.status === 'captured' && Number(p.amount) === expected);
  if (captured) {
    const out = await settleSuccess(payment, captured.id, null);
    return { status: 'SUCCESS', credited: true, amount: out.amount };
  }
  const failed = items.length > 0 && items.every((p) => p.status === 'failed');
  if (failed && payment.status === 'PENDING') {
    await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'FAILED' } });
    return { status: 'FAILED', credited: false };
  }
  return { status: payment.status, credited: false, razorpay: items.map((p) => p.status) };
}

module.exports = {
  createTopupOrder,
  confirmTopup,
  settleSuccess,
  handleWebhook,
  claimWebhookEvent,
  verifyWebhookSignature,
  verifyCheckoutSignature,
  getPaymentForCheckout,
  recheckTopup,
  isLive,
  /** Razorpay SDK instance or null when keys are not configured (reconciliation) */
  razorpayClient: () => razorpay,
};
