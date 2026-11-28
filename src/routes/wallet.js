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

router.get('/', authenticate, async (req, res, next) => {
  try {
    const wallet = await walletService.getBalance(req.user.id);
    return success(res, wallet);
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
    return success(res, txns);
  } catch (e) {
    next(e);
  }
});

router.post('/topup', authenticate, idempotency(true), async (req, res, next) => {
  try {
    const amount = Number(req.body.amount);
    if (!amount || amount < 1) return fail(res, 'Invalid amount');
    const order = await paymentService.createTopupOrder(req.user.id, amount);
    return success(res, order, 'Order created');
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

router.get('/driver/earnings', authenticate, requireRoles('DRIVER'), async (req, res, next) => {
  try {
    const wallet = await walletService.ensureWallet(req.user.id);
    const createdAt = parseRange(req.query);
    const driverId = req.user.driver.id;

    const [txns, rides, pendingWithdrawal] = await Promise.all([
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
        select: { id: true, finalFare: true, driverEarning: true, commissionAmt: true, paymentMethod: true, discountAmt: true },
      }),
      prisma.withdrawalRequest.findFirst({ where: { driverId, status: 'PENDING' } }),
    ]);

    const sum = (arr, f) => Number(arr.reduce((s, x) => s + (f(x) || 0), 0).toFixed(2));
    const collectedAtDrop = rides.filter((r) => r.paymentMethod === 'CASH' || r.paymentMethod === 'UPI');
    const duesService = require('../services/duesService');
    const dues = await duesService.forUser(req.user.id);
    return success(res, {
      balance: wallet.balance,
      dues,
      trips: rides.length,
      totalEarnings: sum(rides, (r) => r.driverEarning),
      grossFare: sum(rides, (r) => r.finalFare),
      commission: sum(rides, (r) => r.commissionAmt),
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
