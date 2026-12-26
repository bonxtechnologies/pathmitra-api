const crypto = require('crypto');
const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');
const { normalizePhone } = require('../utils/phone');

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

/**
 * Create or reuse a Razorpay customer for Standard Checkout saved cards.
 * Returns customer id or null when Razorpay is not configured.
 */
async function ensureRazorpayCustomer(userId) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw bad('User not found', 404);
  if (user.razorpayCustomerId) return user.razorpayCustomerId;
  if (!razorpay) return null;

  const contact = normalizePhone(user.phone) || undefined;
  const payload = {
    name: (user.name && String(user.name).trim()) || 'Path Mitra Rider',
    notes: { userId },
    fail_existing: 0,
  };
  if (contact) payload.contact = contact;
  if (user.email) payload.email = user.email;

  const customer = await breaker.razorpay(() => razorpay.customers.create(payload));
  const customerId = customer?.id;
  if (!customerId) return null;

  try {
    await prisma.user.update({
      where: { id: userId },
      data: { razorpayCustomerId: customerId },
    });
  } catch (e) {
    // Unique race: another request saved a customer id — reuse it
    if (e.code === 'P2002') {
      const again = await prisma.user.findUnique({ where: { id: userId }, select: { razorpayCustomerId: true } });
      return again?.razorpayCustomerId || customerId;
    }
    throw e;
  }
  return customerId;
}

/** Tokenised cards saved on the Razorpay customer (never stores PAN). */
async function listSavedCards(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { razorpayCustomerId: true },
  });
  if (!user?.razorpayCustomerId || !razorpay) return [];

  try {
    const res = await breaker.razorpay(() => razorpay.customers.fetchTokens(user.razorpayCustomerId));
    const items = Array.isArray(res?.items) ? res.items : [];
    return items
      .filter((t) => t && (t.method === 'card' || t.card) && t.id)
      .map((t) => ({
        id: t.id,
        brand: t.card?.network || t.card?.issuer || 'Card',
        last4: t.card?.last4 || '••••',
        type: t.card?.type || null,
      }));
  } catch (e) {
    console.warn('[razorpay] listSavedCards failed:', e.message);
    return [];
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Confirm Razorpay actually captured this payment for the expected order and amount. */
async function assertCapturedPayment(razorpayPaymentId, orderId, amountRupees) {
  if (!razorpay || !razorpayPaymentId) throw bad('Payment verification failed');
  const captured = await breaker.razorpay(() => razorpay.payments.fetch(String(razorpayPaymentId)));
  const expected = Math.round(Number(amountRupees) * 100);
  if (
    !captured ||
    captured.status !== 'captured' ||
    String(captured.order_id || '') !== String(orderId) ||
    Number(captured.amount) !== expected
  ) {
    throw bad('Payment verification failed');
  }
  return captured;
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
  const max = config.wallet?.topupMax || 50000;
  if (amount > max) throw bad(`Maximum top-up is ₹${max.toLocaleString('en-IN')}`);
  let customerId = null;
  try {
    customerId = await ensureRazorpayCustomer(userId);
  } catch (e) {
    console.warn('[razorpay] ensure customer skipped:', e.message);
  }
  const payment = await prisma.payment.create({
    data: {
      userId,
      amount,
      purpose: 'WALLET_TOPUP',
      status: 'PENDING',
    },
  });

  if (!razorpay) {
    if (config.isProd || !config.allowPaymentSimulation) throw bad('Payments are not configured', 503);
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
      customerId: null,
      checkoutUrl: `${config.publicApiUrl}/api/payments/checkout/${payment.id}`,
    };
  }

  const order = await breaker.razorpay(() =>
    razorpay.orders.create({
      amount: Math.round(amount * 100),
      currency: 'INR',
      receipt: payment.id,
      notes: { userId, purpose: 'WALLET_TOPUP', ...(customerId ? { customerId } : {}) },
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
    customerId: customerId || null,
    checkoutUrl: `${config.publicApiUrl}/api/payments/checkout/${payment.id}`,
  };
}

/**
 * Marks payment SUCCESS exactly once and credits the wallet in the SAME DB transaction.
 * Called by the app (after checkout) and by the Razorpay webhook — whichever lands first wins.
 * Safe under retries: unique TOPUP reference = payment.id; also repairs orphan SUCCESS without credit.
 */
async function settleSuccess(payment, razorpayPaymentId, razorpaySignature) {
  if (payment.purpose !== 'WALLET_TOPUP') {
    throw bad('Only wallet top-ups can credit the wallet', 400);
  }
  const walletService = require('./walletService');
  const { t, getUserLocale } = require('../lib/notifyI18n');
  const locale = await getUserLocale(payment.userId);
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
          'Added via UPI',
          null,
          null,
          {
            reference: payment.id,
            notify: {
              title: t(locale, 'wallet.topup.title'),
              body: t(locale, 'wallet.topup.body', { amount: payment.amount }),
              data: {
                type: 'WALLET',
                paymentId: payment.id,
                i18nTitleKey: 'notify.wallet.topup.title',
                i18nBodyKey: 'notify.wallet.topup.body',
                i18nVars: { amount: payment.amount },
              },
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
  if (payment.purpose !== 'WALLET_TOPUP') throw bad('Invalid payment');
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
    await assertCapturedPayment(razorpayPaymentId, orderId, payment.amount);
  } else if (config.isProd || !config.allowPaymentSimulation) {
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
      const payment = await prisma.payment.findFirst({
        where: { razorpayOrderId: orderId, purpose: { in: ['WALLET_TOPUP', 'ROUTE_PREPAID', 'CORRIDOR_PREPAID'] } },
      });
      if (payment) {
        if (['payment.captured', 'order.paid'].includes(event.event)) {
          if (entity?.amount == null || Math.round(payment.amount * 100) !== Number(entity.amount)) {
            console.error('[razorpay] amount missing or mismatch', orderId);
            result = { ignored: true, reason: 'amount_mismatch' };
          } else if (payment.purpose === 'WALLET_TOPUP') {
            await settleSuccess(payment, entity?.id || null, null);
            result = { settled: true };
          } else {
            await require('./prepaidPayService').settlePrepaid(payment, entity?.id || null, null);
            result = { settled: true, prepaid: true };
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
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) return null;
  const user = await prisma.user.findUnique({
    where: { id: payment.userId },
    select: { name: true, phone: true, email: true, razorpayCustomerId: true },
  });
  return { ...payment, user };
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
    return { status: 'SUCCESS', credited: true, amount: out.amount, balance: out.balance };
  }
  const failed = items.length > 0 && items.every((p) => p.status === 'failed');
  if (failed && payment.status === 'PENDING') {
    await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'FAILED' } });
    return { status: 'FAILED', credited: false };
  }
  return { status: payment.status, credited: false, razorpay: items.map((p) => p.status) };
}

const UPI_APP_ALIASES = new Set(['gpay', 'google_pay', 'phonepe', 'paytm', 'upi']);

/**
 * Create wallet top-up + Razorpay S2S UPI Intent (no hosted checkout / WebView).
 * App opens `intentUrl` in GPay/PhonePe/etc., then polls `pollTopupStatus`.
 */
async function createUpiIntentTopup(userId, amount, preferApp = 'upi') {
  const max = config.wallet?.topupMax || 50000;
  if (amount > max) throw bad(`Maximum top-up is ₹${max.toLocaleString('en-IN')}`);
  const app = UPI_APP_ALIASES.has(String(preferApp || '').toLowerCase())
    ? String(preferApp).toLowerCase()
    : 'upi';

  const order = await createTopupOrder(userId, amount);
  if (order.mock) {
    return {
      paymentId: order.paymentId,
      orderId: order.orderId,
      amount: order.amount,
      mock: true,
      preferApp: app,
      intentUrl: null,
      razorpayPaymentId: null,
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { phone: true, email: true, name: true },
  });
  const contact = normalizePhone(user?.phone);
  if (!contact || contact.length < 10) {
    throw bad('Add a valid mobile number to your profile to pay with UPI', 400);
  }
  const email =
    (user?.email && String(user.email).includes('@') && user.email) ||
    `${contact}@pathmitra.payer`;

  const auth = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString('base64');
  const body = {
    amount: Math.round(amount * 100),
    currency: 'INR',
    order_id: order.orderId,
    email,
    contact,
    method: 'upi',
    description: 'Path Mitra wallet top-up',
    notes: { userId, purpose: 'WALLET_TOPUP', paymentId: order.paymentId, preferApp: app },
    upi: { flow: 'intent', expiry_time: 10 },
  };

  const res = await breaker.fetch(
    'razorpay',
    'https://api.razorpay.com/v1/payments/create/upi',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    15000
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const desc = String(json?.error?.description || json?.message || '');
    // Standard Checkout keys often cannot call S2S Intent until Razorpay enables it
    const s2sMissing =
      /not found on the server/i.test(desc) ||
      /not enabled/i.test(desc) ||
      /access denied/i.test(desc);
    if (s2sMissing) {
      // Standard Checkout keys cannot call S2S Intent — regenerating keys on the same MID won't fix this.
      console.warn(
        '[razorpay] UPI Intent S2S not available for key',
        String(config.razorpay.keyId || '').slice(0, 12) + '…',
        '— ask Razorpay to enable S2S JSON / UPI Intent, or use keys from an S2S-enabled MID'
      );
      const err = bad('UPI Intent is not enabled on this Razorpay account', 503);
      err.code = 'RAZORPAY_S2S_REQUIRED';
      throw err;
    }
    const err = bad(desc || `Razorpay UPI failed (${res.status})`, res.status >= 400 && res.status < 500 ? 400 : 502);
    err.code = json?.error?.code || 'RAZORPAY_UPI_INTENT';
    throw err;
  }

  const razorpayPaymentId = json.razorpay_payment_id || json.id || null;
  const next = Array.isArray(json.next) ? json.next : [];
  const intent = next.find((n) => n?.action === 'intent' && n?.url);
  const intentUrl = intent?.url || null;
  if (!intentUrl) {
    throw bad('Could not start UPI payment. Try again.', 502);
  }

  if (razorpayPaymentId) {
    try {
      await prisma.payment.update({
        where: { id: order.paymentId },
        data: { razorpayPaymentId },
      });
    } catch (e) {
      // Unique race on razorpayPaymentId — still return intent
      if (e.code !== 'P2002') throw e;
    }
  }

  return {
    paymentId: order.paymentId,
    orderId: order.orderId,
    amount: order.amount,
    preferApp: app,
    intentUrl,
    razorpayPaymentId,
    mock: false,
  };
}

/**
 * Authenticated poll: ask Razorpay if the order is paid, settle wallet when captured.
 */
async function pollTopupStatus(userId, paymentId) {
  const payment = await prisma.payment.findUnique({ where: { id: String(paymentId) } });
  if (!payment || payment.userId !== userId || payment.purpose !== 'WALLET_TOPUP') {
    throw bad('Payment not found', 404);
  }
  if (payment.status === 'SUCCESS') {
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    return { status: 'SUCCESS', amount: payment.amount, balance: wallet?.balance ?? null };
  }
  if (payment.status === 'FAILED') {
    return { status: 'FAILED', amount: payment.amount, balance: null };
  }

  if (!razorpay) {
    if (config.isProd || !config.allowPaymentSimulation) throw bad('Payments are not configured', 503);
    const out = await settleSuccess(payment, `pay_dev_${payment.id.slice(0, 8)}`, null);
    return { status: 'SUCCESS', amount: out.amount, balance: out.balance };
  }

  const out = await recheckTopup(payment.id);
  if (out.status === 'SUCCESS') {
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    return {
      status: 'SUCCESS',
      amount: payment.amount,
      balance: out.balance != null ? out.balance : wallet?.balance ?? null,
    };
  }
  return { status: out.status === 'FAILED' ? 'FAILED' : 'PENDING', amount: payment.amount, balance: null };
}

module.exports = {
  createTopupOrder,
  createUpiIntentTopup,
  pollTopupStatus,
  confirmTopup,
  settleSuccess,
  handleWebhook,
  claimWebhookEvent,
  verifyWebhookSignature,
  verifyCheckoutSignature,
  assertCapturedPayment,
  getPaymentForCheckout,
  recheckTopup,
  ensureRazorpayCustomer,
  listSavedCards,
  isLive,
  /** Razorpay SDK instance or null when keys are not configured (reconciliation) */
  razorpayClient: () => razorpay,
};
