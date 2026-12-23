const prisma = require('../config/db');
const ledger = require('./ledgerService');
const outbox = require('./outboxService');

async function ensureWallet(userId) {
  let wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    wallet = await prisma.wallet.create({ data: { userId, balance: 0 } });
  }
  return wallet;
}

/** Same as ensureWallet but inside an open Prisma transaction */
async function ensureWalletTx(tx, userId) {
  let wallet = await tx.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    wallet = await tx.wallet.create({ data: { userId, balance: 0 } });
  }
  return wallet;
}

async function getBalance(userId) {
  return ensureWallet(userId);
}

/** Cash that may leave the wallet (referrals stay as ride-only). */
function withdrawableOf(wallet) {
  const balance = Number(wallet?.balance || 0);
  const rideOnly = Math.max(0, Number(wallet?.rideOnlyBalance || 0));
  return Number(Math.max(0, balance - rideOnly).toFixed(2));
}

/**
 * Credit with row lock + optional rideId+type idempotency (safe under retries).
 */
async function lockWallet(tx, walletId) {
  const wallet = await tx.$queryRaw`
    SELECT id, "userId", balance, COALESCE("rideOnlyBalance", 0) AS "rideOnlyBalance"
    FROM "Wallet" WHERE id = ${walletId} FOR UPDATE
  `;
  const row = Array.isArray(wallet) ? wallet[0] : wallet;
  if (!row) throw Object.assign(new Error('Wallet not found'), { status: 404 });
  return row;
}

/** Lock multiple wallets in id order to avoid deadlocks across settle / refund paths */
async function lockWallets(tx, walletIds) {
  const ids = [...new Set((walletIds || []).filter(Boolean))].sort();
  const rows = {};
  for (const id of ids) {
    rows[id] = await lockWallet(tx, id);
  }
  return rows;
}

// Must run after lockWallet so a concurrent settle of the same ride sees the committed row
async function findDuplicate(tx, walletId, type, rideId, reference) {
  if (!rideId && !reference) return null;
  return tx.walletTransaction.findFirst({
    where: rideId ? { walletId, rideId, type } : { walletId, reference, type },
  });
}

/**
 * Everything that must commit together with a balance change:
 * the ledger journal, a live balance update for the user's apps, and any notification.
 * opts.ledger — platform account on the other side when the type alone is ambiguous
 * opts.notify — { userId?, title, body, data } delivered through the outbox
 */
async function afterChange(tx, row, txn, opts) {
  await ledger.postWalletTxn(tx, txn, opts.ledger);
  if (!Number(txn.amount) && !opts.notify) return;
  await outbox.add(tx, 'socket.user', {
    userId: row.userId,
    event: 'wallet:updated',
    data: { balance: txn.balanceAfter, txnId: txn.id, type: txn.type, amount: txn.amount },
  });
  if (opts.notify) {
    const { userId = row.userId, title, body, data } = opts.notify;
    const payload = {
      type: 'WALLET',
      txnId: txn.id,
      ...(txn.rideId ? { rideId: txn.rideId } : {}),
      ...(txn.reference ? { reference: String(txn.reference) } : {}),
      ...(data && typeof data === 'object' ? data : {}),
    };
    payload.type = payload.type || 'WALLET';
    payload.txnId = txn.id;
    await outbox.add(tx, 'notify.user', { userId, title, body, data: payload });
  }
}

/**
 * Credit inside an existing transaction (caller holds locks / claims).
 * Idempotent on rideId+type or reference+type.
 */
async function creditInTx(tx, walletId, amount, type, rideId = null, notes = null, driverId = null, createdBy = null, opts = {}) {
  const row = opts._locked?.[walletId] || (await lockWallet(tx, walletId));
  const existing = await findDuplicate(tx, walletId, type, rideId, opts.reference);
  if (existing) return existing;

  const balanceAfter = Number((Number(row.balance) + Number(amount)).toFixed(2));
  // Explicit rideOnly:false (partner referrals) wins; otherwise REFERRAL_CREDIT stays ride-only.
  const rideOnly = opts.rideOnly !== undefined ? !!opts.rideOnly : type === 'REFERRAL_CREDIT';
  const rideOnlyAfter = rideOnly
    ? Number((Number(row.rideOnlyBalance || 0) + Number(amount)).toFixed(2))
    : Number(row.rideOnlyBalance || 0);
  await tx.wallet.update({
    where: { id: walletId },
    data: { balance: balanceAfter, ...(rideOnly ? { rideOnlyBalance: rideOnlyAfter } : {}) },
  });
  // Keep in-memory lock snapshot fresh for further moves in the same txn
  if (opts._locked) {
    opts._locked[walletId] = { ...row, balance: balanceAfter, rideOnlyBalance: rideOnlyAfter };
  }

  const txn = await tx.walletTransaction.create({
    data: {
      walletId,
      driverId,
      type,
      amount,
      balanceAfter,
      rideId,
      notes,
      createdBy,
      reference: opts.reference || rideId,
    },
  });
  await afterChange(tx, row, txn, opts);
  return txn;
}

/**
 * Debit inside an existing transaction.
 * opts.allowNegative — record dues instead of failing (ride settle, cash commission)
 * opts.reference — idempotency key for non-ride debits (e.g. withdrawal id)
 */
async function debitInTx(tx, walletId, amount, type, rideId = null, notes = null, createdBy = null, opts = {}) {
  const row = opts._locked?.[walletId] || (await lockWallet(tx, walletId));
  const existing = await findDuplicate(tx, walletId, type, rideId, opts.reference);
  if (existing) return existing;
  if (!opts.allowNegative && Number(row.balance) < Number(amount)) {
    throw require('../lib/i18n').appError('INSUFFICIENT_BALANCE', 400);
  }

  const balanceAfter = Number((Number(row.balance) - Number(amount)).toFixed(2));
  // Spend ride-only credits first on ride debits
  let rideOnlyAfter = Number(row.rideOnlyBalance || 0);
  if (type === 'RIDE_DEBIT' || opts.spendRideOnly) {
    const fromRideOnly = Math.min(rideOnlyAfter, Number(amount));
    rideOnlyAfter = Number((rideOnlyAfter - fromRideOnly).toFixed(2));
  }
  await tx.wallet.update({
    where: { id: walletId },
    data: { balance: balanceAfter, rideOnlyBalance: rideOnlyAfter },
  });
  if (opts._locked) opts._locked[walletId] = { ...row, balance: balanceAfter, rideOnlyBalance: rideOnlyAfter };

  const txn = await tx.walletTransaction.create({
    data: {
      walletId,
      driverId: opts.driverId || null,
      type,
      amount: -Math.abs(amount),
      balanceAfter,
      rideId,
      notes,
      createdBy,
      reference: opts.reference || rideId,
    },
  });
  await afterChange(tx, row, txn, opts);
  return txn;
}

async function credit(walletId, amount, type, rideId = null, notes = null, driverId = null, createdBy = null, opts = {}) {
  return prisma.$transaction(async (tx) =>
    creditInTx(tx, walletId, amount, type, rideId, notes, driverId, createdBy, opts)
  );
}

async function debit(walletId, amount, type, rideId = null, notes = null, createdBy = null, opts = {}) {
  return prisma.$transaction(async (tx) =>
    debitInTx(tx, walletId, amount, type, rideId, notes, createdBy, opts)
  );
}

/**
 * Run a callback inside a DB transaction with optional wallet row locks
 * acquired in sorted id order (deadlock-safe).
 */
async function withLockedWallets(walletIds, fn) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockWallets(tx, walletIds);
    return fn(tx, locked);
  });
}

async function listTransactions(userId, take = 50) {
  const wallet = await ensureWallet(userId);
  return prisma.walletTransaction.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: 'desc' },
    take,
  });
}

module.exports = {
  ensureWallet,
  ensureWalletTx,
  getBalance,
  withdrawableOf,
  credit,
  debit,
  creditInTx,
  debitInTx,
  lockWallet,
  lockWallets,
  findDuplicate,
  withLockedWallets,
  listTransactions,
};
