/**
 * Double-entry ledger.
 *
 * Every wallet change (walletService, route-trip wallet moves) posts a journal of two lines in
 * the SAME database transaction: the user's wallet account and the platform account on the
 * other side. Ride settlement and payouts post closing journals so in-transit accounts net out.
 *
 * Sign convention: debit = positive, credit = negative; each journal sums to zero.
 * Wallets are liabilities, so a wallet's balance = −(sum of its lines).
 *
 *   Top-up ₹100        WALLET:p  −100   RAZORPAY_CLEARING  +100
 *   Wallet ride ₹100   WALLET:p  +100   RIDE_CLEARING      −100
 *   Partner earns ₹90  WALLET:d  −90    RIDE_CLEARING      +90
 *   Ride closes        RIDE_CLEARING +10  COMMISSION_REVENUE −10
 */
const prisma = require('../config/db');
const config = require('../config');

const ACCOUNTS = {
  RAZORPAY_CLEARING: { type: 'ASSET', label: 'Money collected through Razorpay' },
  BANK_PAYOUTS: { type: 'ASSET', label: 'Company bank — partner payouts sent' },
  RIDE_CLEARING: { type: 'LIABILITY', label: 'Fares in transit (paid, not yet settled)' },
  PAYOUTS_PAYABLE: { type: 'LIABILITY', label: 'Withdrawals requested, not yet paid' },
  COMMISSION_REVENUE: { type: 'REVENUE', label: 'Platform commission' },
  PENALTY_REVENUE: { type: 'REVENUE', label: 'Partner cancellation penalties' },
  PROMO_EXPENSE: { type: 'EXPENSE', label: 'Coupons and bonuses paid by the company' },
  SUPPORT_REFUNDS: { type: 'EXPENSE', label: 'Support refunds (net of recoveries)' },
  ADJUSTMENTS: { type: 'EXPENSE', label: 'Manual adjustments (legacy)' },
  SUSPENSE: { type: 'ASSET', label: 'Unclassified — investigate' },
};

/** Platform account on the other side of a wallet transaction type */
const COUNTER = {
  TOPUP: 'RAZORPAY_CLEARING',
  RIDE_DEBIT: 'RIDE_CLEARING',
  EARNING: 'RIDE_CLEARING',
  CASH_COLLECTED: 'RIDE_CLEARING',
  RIDE_CREDIT: 'RAZORPAY_CLEARING',
  COMMISSION: 'COMMISSION_REVENUE',
  COMMISSION_WAIVER: 'COMMISSION_REVENUE',
  PROMO_CREDIT: 'PROMO_EXPENSE',
  REFERRAL_CREDIT: 'PROMO_EXPENSE',
  WITHDRAWAL: 'PAYOUTS_PAYABLE',
  REFUND: 'RIDE_CLEARING',
  REFUND_RECOVERY: 'SUPPORT_REFUNDS',
  ADMIN_ADJUSTMENT: 'ADJUSTMENTS',
};

const walletAccount = (walletId) => `WALLET:${walletId}`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const enabled = () => config.ledger.enabled;

function counterFor(type, hint) {
  if (hint && ACCOUNTS[hint]) return hint;
  return COUNTER[type] || 'SUSPENSE';
}

function assertBalanced(lines) {
  const sum = round2(lines.reduce((n, l) => n + Number(l.amount), 0));
  if (Math.abs(sum) > 0.001) throw new Error(`Unbalanced journal (${sum})`);
}

/**
 * Posts a journal. `client` is a Prisma transaction (preferred) or the client itself.
 * Idempotent by reference: posting the same reference twice keeps the first.
 */
async function postJournal(client, { reference, kind, rideId = null, walletTxnId = null, memo = null, lines }) {
  if (!enabled()) return null;
  const clean = lines.filter((l) => Math.abs(Number(l.amount)) >= 0.005).map((l) => ({ account: l.account, amount: round2(l.amount) }));
  if (clean.length < 2) return null;
  assertBalanced(clean);
  const existing = await client.ledgerJournal.findUnique({ where: { reference } });
  if (existing) return existing;
  return client.ledgerJournal.create({
    data: { reference, kind, rideId, walletTxnId, memo: memo ? String(memo).slice(0, 300) : null, entries: { create: clean } },
  });
}

/** Called right after a WalletTransaction row is created, inside the same transaction */
function postWalletTxn(tx, txn, hint) {
  const amount = Number(txn.amount);
  if (!amount) return null;
  return postJournal(tx, {
    reference: `WTX:${txn.id}`,
    kind: txn.type,
    rideId: txn.rideId || null,
    walletTxnId: txn.id,
    memo: txn.notes,
    lines: [
      { account: walletAccount(txn.walletId), amount: -amount },
      { account: counterFor(txn.type, hint), amount },
    ],
  });
}

/** Wallet-paid ride: move what stayed in RIDE_CLEARING to commission revenue and coupon expense */
function postRideSettlement(client, { rideId, rideNumber, commissionAmt = 0, discountAmt = 0 }) {
  return postJournal(client, {
    reference: `RIDE_SETTLE:${rideId}`,
    kind: 'RIDE_SETTLE',
    rideId,
    memo: `Settlement ${rideNumber || rideId}`,
    lines: [
      { account: 'RIDE_CLEARING', amount: round2(commissionAmt) - round2(discountAmt) },
      { account: 'COMMISSION_REVENUE', amount: -round2(commissionAmt) },
      { account: 'PROMO_EXPENSE', amount: round2(discountAmt) },
    ],
  });
}

/** Route-trip booking released to the partner: our commission leaves RIDE_CLEARING */
function postBookingCommission(client, { bookingId, code, commissionAmt }) {
  return postJournal(client, {
    reference: `RB_SETTLE:${bookingId}`,
    kind: 'ROUTE_BOOKING_SETTLE',
    memo: `Route booking ${code || bookingId}`,
    lines: [
      { account: 'RIDE_CLEARING', amount: round2(commissionAmt) },
      { account: 'COMMISSION_REVENUE', amount: -round2(commissionAmt) },
    ],
  });
}

/** Withdrawal marked paid: the payable is cleared against the bank */
function postPayout(client, { withdrawalId, amount, payoutRef }) {
  return postJournal(client, {
    reference: `WD_PAID:${withdrawalId}`,
    kind: 'PAYOUT',
    memo: `Payout ${payoutRef || ''}`.trim(),
    lines: [
      { account: 'PAYOUTS_PAYABLE', amount: round2(amount) },
      { account: 'BANK_PAYOUTS', amount: -round2(amount) },
    ],
  });
}

// ---------- Reports ----------

/** Balance per platform account plus total customer / partner wallets. Must sum to zero. */
async function trialBalance() {
  const rows = await prisma.$queryRaw`
    SELECT
      CASE WHEN e."account" LIKE 'WALLET:%' THEN
        CASE WHEN u."role" = 'DRIVER' THEN 'WALLETS_PARTNER' ELSE 'WALLETS_CUSTOMER' END
      ELSE e."account" END AS account,
      ROUND(SUM(e."amount")::numeric, 2) AS balance,
      COUNT(*)::int AS lines
    FROM "LedgerEntry" e
    LEFT JOIN "Wallet" w ON e."account" = 'WALLET:' || w."id"
    LEFT JOIN "User" u ON u."id" = w."userId"
    GROUP BY 1
    ORDER BY 1`;
  const accounts = rows.map((r) => {
    const meta = ACCOUNTS[r.account] || {
      WALLETS_CUSTOMER: { type: 'LIABILITY', label: 'Customer wallets' },
      WALLETS_PARTNER: { type: 'LIABILITY', label: 'Partner wallets' },
    }[r.account] || { type: 'OTHER', label: r.account };
    return { account: r.account, ...meta, balance: Number(r.balance), lines: Number(r.lines) };
  });
  const total = round2(accounts.reduce((n, a) => n + a.balance, 0));
  return { accounts, total, balanced: Math.abs(total) < 0.01 };
}

/** Wallets whose stored balance differs from their ledger (should be none) */
async function walletMismatches(limit = 100) {
  const rows = await prisma.$queryRaw`
    SELECT w."id" AS "walletId", w."userId", w."balance"::numeric AS balance,
           ROUND(COALESCE(-SUM(e."amount"), 0)::numeric, 2) AS ledger
    FROM "Wallet" w
    LEFT JOIN "LedgerEntry" e ON e."account" = 'WALLET:' || w."id"
    GROUP BY w."id"
    HAVING ABS(w."balance" - COALESCE(-SUM(e."amount"), 0)) > 0.01
    LIMIT ${limit}`;
  return rows.map((r) => ({ walletId: r.walletId, userId: r.userId, balance: Number(r.balance), ledger: Number(r.ledger) }));
}

async function unbalancedJournals(limit = 50) {
  const rows = await prisma.$queryRaw`
    SELECT "journalId", ROUND(SUM("amount")::numeric, 2) AS diff
    FROM "LedgerEntry" GROUP BY "journalId"
    HAVING ABS(SUM("amount")) > 0.005
    LIMIT ${limit}`;
  return rows.map((r) => ({ journalId: r.journalId, diff: Number(r.diff) }));
}

/**
 * One-off after enabling the ledger on a database that already has wallet history:
 * posts journals for wallet transactions and settled rides that have none yet.
 */
async function backfill({ batch = 500, log = () => {} } = {}) {
  let posted = 0;
  for (;;) {
    const txns = await prisma.$queryRaw`
      SELECT t.* FROM "WalletTransaction" t
      LEFT JOIN "LedgerJournal" j ON j."walletTxnId" = t."id"
      WHERE j."id" IS NULL AND t."amount" <> 0
      ORDER BY t."createdAt" LIMIT ${batch}`;
    if (!txns.length) break;
    for (const t of txns) {
      const hint = backfillHint(t);
      await postWalletTxn(prisma, t, hint);
      posted += 1;
    }
    log(`wallet transactions: ${posted}`);
  }
  const rides = await prisma.$queryRaw`
    SELECT r."id", r."rideNumber", COALESCE(r."commissionAmt", 0) AS "commissionAmt", r."discountAmt"
    FROM "Ride" r
    LEFT JOIN "LedgerJournal" j ON j."reference" = 'RIDE_SETTLE:' || r."id"
    WHERE r."status" = 'COMPLETED' AND r."paymentMethod" = 'WALLET' AND j."id" IS NULL`;
  for (const r of rides) {
    await postRideSettlement(prisma, { rideId: r.id, rideNumber: r.rideNumber, commissionAmt: Number(r.commissionAmt), discountAmt: Number(r.discountAmt) });
  }
  const paid = await prisma.withdrawalRequest.findMany({ where: { status: 'PAID' }, select: { id: true, amount: true, payoutRef: true } });
  for (const w of paid) await postPayout(prisma, { withdrawalId: w.id, amount: w.amount, payoutRef: w.payoutRef });
  return { walletTransactions: posted, rideSettlements: rides.length, payouts: paid.length };
}

/** Historical rows carry no explicit counter account; infer it the way live code now passes it */
function backfillHint(t) {
  if (t.type === 'REFUND' && t.createdBy && t.rideId) return 'SUPPORT_REFUNDS';
  if (t.type === 'REFUND' && !t.rideId && String(t.notes || '').startsWith('Withdrawal rejected')) return 'PAYOUTS_PAYABLE';
  if (t.type === 'ADMIN_ADJUSTMENT' && String(t.reference || '').startsWith('RTP:')) return 'PENALTY_REVENUE';
  return null;
}

module.exports = {
  ACCOUNTS,
  COUNTER,
  walletAccount,
  counterFor,
  postJournal,
  postWalletTxn,
  postRideSettlement,
  postBookingCommission,
  postPayout,
  trialBalance,
  walletMismatches,
  unbalancedJournals,
  backfill,
};
