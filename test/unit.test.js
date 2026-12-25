process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-unit-tests-only-0123456789';
process.env.RAZORPAY_KEY_SECRET = 'rzp_secret_test';
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
process.env.AWS_S3_BUCKET = '';
process.env.OTP_TEST_PHONES = '9999900001:246810';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

test('toE164 normalises Indian numbers', () => {
  const { toE164 } = require('../src/services/smsService');
  assert.equal(toE164('9876543210'), '+919876543210');
  assert.equal(toE164('919876543210'), '+919876543210');
  assert.equal(toE164('+919876543210'), '+919876543210');
});

test('store reviewer phones get their fixed OTP', () => {
  const { generateOtp, testPhoneCode } = require('../src/utils/otp');
  assert.equal(testPhoneCode('+91 99999 00001'), '246810');
  assert.equal(generateOtp('9999900001'), '246810');
  const code = generateOtp('9876543210');
  assert.match(code, /^\d{6}$/);
});

test('local upload tokens are scoped to owner prefix and operation', async () => {
  const storage = require('../src/services/storageService');
  const up = await storage.createUpload({
    purpose: 'KYC',
    ownerId: 'drv-1',
    docType: 'AADHAAR',
    contentType: 'image/webp',
    size: 1000,
  });
  assert.equal(up.mode, 'local');
  assert.ok(up.fileUrl.startsWith('local://kyc/drv-1/AADHAAR/'));
  assert.ok(up.fileUrl.endsWith('.webp') || up.key.endsWith('.webp'));
  assert.ok(storage.isOwnedReference(up.fileUrl, { purpose: 'KYC', ownerId: 'drv-1' }));
  assert.ok(!storage.isOwnedReference(up.fileUrl, { purpose: 'KYC', ownerId: 'drv-2' }));
  assert.ok(!storage.isOwnedReference('https://evil.example/x.jpg', { purpose: 'KYC', ownerId: 'drv-1' }));
  assert.ok(!storage.isOwnedReference('digilocker://aadhaar/fake', { purpose: 'KYC', ownerId: 'drv-1' }));

  const token = new URL(up.uploadUrl).searchParams.get('token');
  assert.equal(storage.verifyLocalToken(token, 'put').key, up.key);
  assert.throws(() => storage.verifyLocalToken(token, 'get'));
});

test('upload rejects non-WebP images, disallowed types and oversize files', async () => {
  const storage = require('../src/services/storageService');
  await assert.rejects(
    storage.createUpload({ purpose: 'AVATAR', ownerId: 'u1', contentType: 'image/jpeg' }),
    /WebP/
  );
  await assert.rejects(
    storage.createUpload({ purpose: 'KYC', ownerId: 'd', contentType: 'image/png' }),
    /WebP/
  );
  await assert.rejects(
    storage.createUpload({ purpose: 'KYC', ownerId: 'd', contentType: 'text/html' }),
    /Unsupported file type/
  );
  await assert.rejects(
    storage.createUpload({ purpose: 'KYC', ownerId: 'd', contentType: 'image/webp', size: 50 * 1024 * 1024 }),
    /too large/
  );
  assert.throws(() => storage.localPath('../../etc/passwd'));
});

test('Razorpay checkout + webhook signatures verify with HMAC-SHA256', () => {
  const payments = require('../src/services/paymentService');
  const sig = crypto.createHmac('sha256', 'rzp_secret_test').update('order_1|pay_1').digest('hex');
  assert.ok(payments.verifyCheckoutSignature('order_1', 'pay_1', sig));
  assert.ok(!payments.verifyCheckoutSignature('order_1', 'pay_2', sig));

  const body = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
  const wsig = crypto.createHmac('sha256', 'whsec_test').update(body).digest('hex');
  assert.ok(payments.verifyWebhookSignature(body, wsig));
  assert.ok(!payments.verifyWebhookSignature(body, 'bad'));
});

test('ride preferences skip partners who turned a ride type off', () => {
  const { prefsAllowRide } = require('../src/services/dispatchService');
  assert.equal(prefsAllowRide({ acceptLocalRides: false, acceptIntercityRides: true }, 'CITY_RIDE'), false);
  assert.equal(prefsAllowRide({ acceptLocalRides: false, acceptIntercityRides: true }, 'PARCEL'), false);
  assert.equal(prefsAllowRide({ acceptLocalRides: true, acceptIntercityRides: false }, 'MULTI_CITY'), false);
  assert.equal(prefsAllowRide({ acceptLocalRides: true, acceptIntercityRides: true }, 'MULTI_CITY'), true);
  assert.equal(prefsAllowRide({ acceptLocalRides: true, acceptIntercityRides: false }, 'CITY_RIDE'), true);
  assert.equal(prefsAllowRide(null, 'CITY_RIDE'), true);
});

test('batch matcher picks global minimum pickup time', () => {
  const { matchMinCost } = require('../src/services/dispatchService');
  const assigned = matchMinCost([
    { rideId: 'A', driverId: 'P1', cost: 15, etaMin: 15 },
    { rideId: 'A', driverId: 'P2', cost: 8, etaMin: 8 },
    { rideId: 'B', driverId: 'P1', cost: 6, etaMin: 6 },
    { rideId: 'B', driverId: 'P3', cost: 25, etaMin: 25 },
  ]);
  const map = Object.fromEntries(assigned.map((a) => [a.rideId, a.driverId]));
  assert.deepEqual(map, { A: 'P2', B: 'P1' });
});

test('withdrawal account masking keeps last 4 digits', () => {
  const { maskAccount } = require('../src/services/withdrawalService');
  assert.equal(maskAccount('123456789012'), 'XXXXXXXX9012');
  assert.equal(maskAccount(null), '');
});

test('cash ride settlement defers coupon reimbursement until cash is collected', async () => {
  const prisma = require('../src/config/db');
  const walletService = require('../src/services/walletService');
  const rideService = require('../src/services/rideService');
  const ride = {
    id: 'r-cash', rideNumber: 'PMX1', status: 'COMPLETED', paymentMethod: 'CASH', couponCode: 'WELCOME50',
    estimatedFare: 200, discountAmt: 50, finalFare: 200, commissionPct: 10, commissionAmt: 20, driverEarning: 180,
    driverId: 'd-1', category: { commissionPct: 10 },
    driver: { userId: 'u-drv', user: { wallet: { id: 'w-drv' } } },
    customer: { user: { wallet: { id: 'w-cust' } } },
  };
  const calls = [];
  const saved = {
    findUnique: prisma.ride.findUnique,
    withLockedWallets: walletService.withLockedWallets,
    creditInTx: walletService.creditInTx,
    debitInTx: walletService.debitInTx,
  };
  prisma.ride.findUnique = async () => ({ ...ride });
  // Settlement uses a locked txn + *InTx helpers (not top-level credit/debit)
  walletService.withLockedWallets = async (_ids, fn) => fn({}, {});
  walletService.creditInTx = async (_tx, walletId, amount, type) => calls.push(['credit', walletId, amount, type]);
  walletService.debitInTx = async (_tx, walletId, amount, type) => calls.push(['debit', walletId, amount, type]);
  try {
    await rideService.completeRide('r-cash');
    assert.deepEqual(calls, [
      ['credit', 'w-drv', 0, 'CASH_COLLECTED'],
      ['debit', 'w-drv', 20, 'COMMISSION'],
    ]);
  } finally {
    Object.assign(prisma.ride, { findUnique: saved.findUnique });
    Object.assign(walletService, {
      withLockedWallets: saved.withLockedWallets,
      creditInTx: saved.creditInTx,
      debitInTx: saved.debitInTx,
    });
  }
});

test('UPI QR payment credits the full fare to the partner exactly once', async () => {
  const prisma = require('../src/config/db');
  const walletService = require('../src/services/walletService');
  const ridePaymentService = require('../src/services/ridePaymentService');
  const notificationService = require('../src/services/notificationService');
  const event = {
    event: 'qr_code.credited',
    payload: { qr_code: { entity: { id: 'qr_1' } }, payment: { entity: { id: 'pay_1', amount: 15000 } } },
  };
  const payment = {
    id: 'p-1', amount: 150, userId: 'u-cust', referenceId: 'r-upi', razorpayQrId: 'qr_1', purpose: 'RIDE_PAYMENT',
  };
  let claimed = false;
  const calls = [];
  const saved = {
    pFind: prisma.payment.findFirst,
    tx: prisma.$transaction,
    ensureTx: walletService.ensureWalletTx,
    creditInTx: walletService.creditInTx,
    notify: notificationService.notifyUser,
  };
  prisma.payment.findFirst = async () => payment;
  walletService.ensureWalletTx = async () => ({ id: 'w-drv' });
  walletService.creditInTx = async (_tx, walletId, amount, type) => calls.push(['credit', walletId, amount, type]);
  notificationService.notifyUser = async () => {};
  prisma.$transaction = async (fn) => {
    const tx = {
      payment: {
        updateMany: async () => {
          if (claimed) return { count: 0 };
          claimed = true;
          return { count: 1 };
        },
      },
      ride: {
        findUnique: async () => ({
          id: 'r-upi',
          rideNumber: 'PMU1',
          driverId: 'd-1',
          driver: { userId: 'u-drv' },
          paymentStatus: claimed ? 'PAID' : 'PENDING',
          paidVia: claimed ? 'UPI_QR' : null,
        }),
        updateMany: async ({ data }) => {
          calls.push(['ride', data.paymentStatus, data.paidVia]);
          return { count: 1 };
        },
      },
      walletTransaction: {
        findFirst: async () => (claimed ? { id: 'wt-1' } : null),
      },
    };
    return fn(tx);
  };
  try {
    assert.deepEqual(await ridePaymentService.handleQrCredited(event), { settled: true, rideId: 'r-upi', rideNumber: 'PMU1' });
    assert.deepEqual(await ridePaymentService.handleQrCredited(event), { duplicate: true });
    assert.deepEqual(calls, [
      ['ride', 'PAID', 'UPI_QR'],
      ['credit', 'w-drv', 150, 'RIDE_CREDIT'],
    ]);
  } finally {
    prisma.payment.findFirst = saved.pFind;
    prisma.$transaction = saved.tx;
    Object.assign(walletService, { ensureWalletTx: saved.ensureTx, creditInTx: saved.creditInTx });
    notificationService.notifyUser = saved.notify;
  }
});

test('partner is blocked once dues exceed the admin limit', async () => {
  const prisma = require('../src/config/db');
  const walletService = require('../src/services/walletService');
  const duesService = require('../src/services/duesService');
  const saved = { setting: prisma.systemSetting.findUnique, ensure: walletService.ensureWallet };
  prisma.systemSetting.findUnique = async () => ({ value: { maxDues: 300 } });
  try {
    walletService.ensureWallet = async () => ({ balance: -300 });
    assert.equal((await duesService.forUser('u')).blocked, false);
    walletService.ensureWallet = async () => ({ balance: -300.5 });
    const over = await duesService.forUser('u');
    assert.equal(over.blocked, true);
    assert.equal(over.dues, 300.5);
    walletService.ensureWallet = async () => ({ balance: 40 });
    assert.equal((await duesService.forUser('u')).dues, 0);
  } finally {
    prisma.systemSetting.findUnique = saved.setting;
    walletService.ensureWallet = saved.ensure;
  }
});

test('production env validation rejects unsafe defaults', () => {
  const config = require('../src/config');
  const { validateEnv } = require('../src/config/validateEnv');
  const saved = { ...config, jwt: { ...config.jwt }, otp: { ...config.otp }, sms: { ...config.sms } };
  Object.assign(config, { isProd: true, databaseUrl: 'postgres://x' });
  config.jwt.secret = 'dev-secret';
  config.otp.devMode = true;
  const origError = console.error;
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    assert.throws(() => validateEnv(), /Invalid production environment/);
  } finally {
    console.error = origError;
    console.warn = origWarn;
    Object.assign(config, saved);
  }
});
