/**
 * Partner withdrawals.
 * Request → amount held via WITHDRAWAL debit (reference = request id)
 * Admin marks PAID (after bank/UPI/RazorpayX transfer) or REJECTED (hold refunded).
 */
const prisma = require('../config/db');
const config = require('../config');
const walletService = require('./walletService');
const ledger = require('./ledgerService');
const outbox = require('./outboxService');
const redis = require('../config/redis');

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function maskAccount(no) {
  const s = String(no || '');
  return s.length > 4 ? `${'X'.repeat(s.length - 4)}${s.slice(-4)}` : s;
}

/** One request at a time per partner — two taps at the same instant cannot create two pending withdrawals */
async function requestWithdrawal(driver, body) {
  const lockKey = `lock:withdraw:${driver.id}`;
  const token = await redis.acquireLock(lockKey, 15);
  if (!token) throw bad('A withdrawal request is already being processed', 409);
  try {
    return await createWithdrawal(driver, body);
  } finally {
    await redis.releaseLock(lockKey, token);
  }
}

async function createWithdrawal(driver, { amount, upiId, bankAccountId }) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw bad('Enter a valid amount');
  if (value < config.payouts.minWithdrawal) throw bad(`Minimum withdrawal is ₹${config.payouts.minWithdrawal}`);
  if (driver.kycStatus !== 'APPROVED') throw bad('Complete KYC before withdrawing');
  const bank = upiId ? null : await require('./bankAccountService').resolveForPayout(driver, bankAccountId);
  if (!upiId && !bank) {
    throw bad('Add bank details or a UPI ID to withdraw');
  }

  // Create request + hold debit in ONE transaction (no PENDING-without-hold crash window)
  const request = await prisma.$transaction(async (tx) => {
    const pending = await tx.withdrawalRequest.count({ where: { driverId: driver.id, status: 'PENDING' } });
    if (pending > 0) throw bad('You already have a withdrawal in progress', 409);

    const wallet = await walletService.ensureWalletTx(tx, driver.userId);
    const lockedRow = await walletService.lockWallet(tx, wallet.id);
    const withdrawable = walletService.withdrawableOf(lockedRow);
    if (withdrawable < value) {
      throw bad(
        withdrawable <= 0
          ? 'No withdrawable balance (ride credits stay in-app)'
          : `Only ₹${withdrawable} is withdrawable (ride credits stay in-app)`
      );
    }

    const row = await tx.withdrawalRequest.create({
      data: {
        driverId: driver.id,
        amount: value,
        bankAccountName: bank?.accountName || null,
        bankAccountNo: bank?.accountNo || null,
        bankIfsc: bank?.ifsc || null,
        upiId: upiId || null,
      },
    });

    // Withdrawals must never spend rideOnlyBalance (debitInTx only spends it on RIDE_DEBIT)
    await walletService.debitInTx(tx, wallet.id, value, 'WITHDRAWAL', null, 'Withdrawal requested', null, {
      reference: row.id,
      driverId: driver.id,
      _locked: { [wallet.id]: lockedRow },
    });
    return row;
  });
  return presentForDriver(request);
}

function iso(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x.toISOString();
}

function presentForDriver(r) {
  const rawNo = r.bankAccountNo;
  const digits = String(rawNo || '').replace(/\D/g, '');
  return {
    id: r.id,
    amount: r.amount,
    status: r.status,
    bankAccountName: r.bankAccountName,
    bankAccountNo: maskAccount(rawNo),
    bankLast4: digits ? digits.slice(-4) : null,
    bankIfsc: r.bankIfsc,
    upiId: r.upiId,
    payoutRef: r.payoutRef,
    adminNotes: r.adminNotes || null,
    createdAt: iso(r.createdAt),
    processedAt: iso(r.processedAt),
  };
}

async function listForDriver(driverId) {
  const rows = await prisma.withdrawalRequest.findMany({
    where: { driverId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  return rows.map(presentForDriver);
}

async function listForAdmin({ status } = {}) {
  // Full account numbers stay here — payouts.view/approve need them to transfer.
  // Nested withdrawals on /drivers/:id are masked via adminDriver.
  return prisma.withdrawalRequest.findMany({
    where: status ? { status } : {},
    include: { driver: { include: { user: { select: { id: true, name: true, phone: true } } } } },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
}

async function markPaid(id, { payoutRef, adminNotes }, adminId, actor = adminId) {
  if (!payoutRef) throw bad('Enter the bank/UPI transfer reference (UTR)');
  // Status change, ledger payout and the partner's notification commit together
  const request = await prisma.$transaction(async (tx) => {
    const updated = await tx.withdrawalRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'PAID', payoutRef, adminNotes, processedBy: adminId, processedAt: new Date() },
    });
    if (updated.count === 0) throw bad('Withdrawal is not pending', 409);
    const row = await tx.withdrawalRequest.findUnique({ where: { id }, include: { driver: true } });
    await ledger.postPayout(tx, { withdrawalId: id, amount: row.amount, payoutRef });
    await outbox.add(tx, 'notify.user', {
      userId: row.driver.userId,
      title: 'Withdrawal paid',
      body: `₹${row.amount} sent. Ref ${payoutRef}.`,
      data: { type: 'WITHDRAWAL', withdrawalId: id },
    });
    return row;
  });
  await audit(actor, 'WITHDRAWAL_PAID', id, { payoutRef, amount: request.amount });
  return request;
}

async function reject(id, { adminNotes }, adminId, actor = adminId) {
  // Status → REJECTED + hold return in ONE transaction
  const request = await prisma.$transaction(async (tx) => {
    const updated = await tx.withdrawalRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', adminNotes, processedBy: adminId, processedAt: new Date() },
    });
    if (updated.count === 0) throw bad('Withdrawal is not pending', 409);
    const row = await tx.withdrawalRequest.findUnique({ where: { id }, include: { driver: true } });
    const wallet = await walletService.ensureWalletTx(tx, row.driver.userId);
    await walletService.creditInTx(
      tx,
      wallet.id,
      row.amount,
      'REFUND',
      null,
      `Withdrawal rejected${adminNotes ? `: ${adminNotes}` : ''}`,
      row.driverId,
      adminId,
      {
        reference: id,
        ledger: 'PAYOUTS_PAYABLE',
        notify: {
          title: 'Withdrawal rejected',
          body: adminNotes || 'Amount returned to your wallet.',
          data: { type: 'WITHDRAWAL', withdrawalId: id },
        },
      }
    );
    return row;
  });
  await audit(actor, 'WITHDRAWAL_REJECTED', id, { adminNotes, amount: request.amount });
  return request;
}

/** actor: Express req or { userId, role } */
function audit(actor, action, entityId, meta) {
  const who = typeof actor === 'string' ? { userId: actor } : actor;
  return require('./auditService').record(who, { action, entity: 'WithdrawalRequest', entityId, meta });
}

module.exports = { requestWithdrawal, listForDriver, listForAdmin, markPaid, reject, maskAccount };
