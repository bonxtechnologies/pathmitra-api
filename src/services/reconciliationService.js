/**
 * Daily reconciliation of one business day (India time).
 *
 * Razorpay (when configured) — every captured payment of the day must be ours and credited:
 *   CAPTURED_NOT_CREDITED   paid at Razorpay, our Payment is missing / not SUCCESS
 *   AMOUNT_MISMATCH         Razorpay amount ≠ our Payment amount
 *   CREDITED_NOT_CAPTURED   our Payment is SUCCESS but Razorpay says it was not captured
 * Our books — always checked:
 *   TOPUP_NOT_IN_WALLET     SUCCESS top-up without its wallet TOPUP row
 *   WALLET_TOPUP_NO_PAYMENT wallet TOPUP row whose payment is not SUCCESS
 *   QR_NOT_CREDITED         paid ride QR without the partner's RIDE_CREDIT
 *   UNBALANCED_JOURNAL      ledger journal that does not sum to zero
 *   WALLET_LEDGER_MISMATCH  wallet balance ≠ its ledger account
 *   TRIAL_BALANCE           the whole ledger does not sum to zero
 */
const prisma = require('../config/db');
const config = require('../config');
const breaker = require('../lib/breaker');
const ledger = require('./ledgerService');

const IST_MS = 330 * 60 * 1000;
const MAX_ISSUES = 500;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** YYYY-MM-DD of yesterday in India time */
function yesterdayIst(now = Date.now()) {
  return new Date(now + IST_MS - 86400000).toISOString().slice(0, 10);
}

function dayRange(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw Object.assign(new Error('Day must be YYYY-MM-DD'), { status: 400 });
  const from = new Date(new Date(`${day}T00:00:00.000Z`).getTime() - IST_MS);
  return { from, to: new Date(from.getTime() + 86400000) };
}

/** All Razorpay payments created in [from, to), paged */
async function razorpayPayments(rzp, from, to) {
  const out = [];
  for (let skip = 0; skip < 50000; skip += 100) {
    const page = await breaker.razorpay(() =>
      rzp.payments.all({ from: Math.floor(from.getTime() / 1000), to: Math.floor(to.getTime() / 1000) - 1, count: 100, skip })
    );
    const items = page?.items || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

async function checkRazorpay(rzp, from, to, issues, totals) {
  const remote = await razorpayPayments(rzp, from, to);
  const captured = remote.filter((p) => p.status === 'captured');
  totals.razorpayCaptured = round2(captured.reduce((n, p) => n + Number(p.amount) / 100, 0));
  totals.razorpayFees = round2(captured.reduce((n, p) => n + Number(p.fee || 0) / 100, 0));
  totals.razorpayCount = captured.length;

  const ids = captured.map((p) => p.id);
  const orders = captured.map((p) => p.order_id).filter(Boolean);
  const ours = await prisma.payment.findMany({
    where: { OR: [{ razorpayPaymentId: { in: ids } }, { razorpayOrderId: { in: orders } }] },
  });
  const byPay = new Map(ours.filter((p) => p.razorpayPaymentId).map((p) => [p.razorpayPaymentId, p]));
  const byOrder = new Map(ours.filter((p) => p.razorpayOrderId).map((p) => [p.razorpayOrderId, p]));

  for (const p of captured) {
    const mine = byPay.get(p.id) || (p.order_id && byOrder.get(p.order_id));
    const amount = Number(p.amount) / 100;
    if (!mine || mine.status !== 'SUCCESS') {
      issues.push({ code: 'CAPTURED_NOT_CREDITED', razorpayPaymentId: p.id, orderId: p.order_id || null, amount, paymentId: mine?.id || null, ourStatus: mine?.status || null });
    } else if (Math.round(mine.amount * 100) !== Number(p.amount)) {
      issues.push({ code: 'AMOUNT_MISMATCH', razorpayPaymentId: p.id, paymentId: mine.id, amount, ourAmount: mine.amount });
    }
  }

  // Our successes Razorpay did not list as captured: ask about each before flagging
  const capturedIds = new Set(ids);
  const ourSuccess = await prisma.payment.findMany({
    where: { status: 'SUCCESS', createdAt: { gte: from, lt: to }, razorpayPaymentId: { not: null } },
    select: { id: true, amount: true, razorpayPaymentId: true, purpose: true },
  });
  for (const p of ourSuccess) {
    if (capturedIds.has(p.razorpayPaymentId) || p.razorpayPaymentId.startsWith('pay_dev_')) continue;
    const remoteOne = await breaker.razorpay(() => rzp.payments.fetch(p.razorpayPaymentId)).catch(() => null);
    if (remoteOne?.status !== 'captured') {
      issues.push({ code: 'CREDITED_NOT_CAPTURED', paymentId: p.id, razorpayPaymentId: p.razorpayPaymentId, amount: p.amount, razorpayStatus: remoteOne?.status || 'not found' });
    }
  }
  return captured.length + ourSuccess.length;
}

async function checkBooks(from, to, issues, totals) {
  const topups = await prisma.$queryRaw`
    SELECT p."id", p."amount" FROM "Payment" p
    LEFT JOIN "WalletTransaction" t ON t."reference" = p."id" AND t."type" = 'TOPUP'
    WHERE p."purpose" = 'WALLET_TOPUP' AND p."status" = 'SUCCESS' AND p."createdAt" >= ${from} AND p."createdAt" < ${to}
      AND t."id" IS NULL`;
  topups.forEach((p) => issues.push({ code: 'TOPUP_NOT_IN_WALLET', paymentId: p.id, amount: Number(p.amount) }));

  const orphan = await prisma.$queryRaw`
    SELECT t."id", t."amount", t."reference" FROM "WalletTransaction" t
    LEFT JOIN "Payment" p ON p."id" = t."reference"
    WHERE t."type" = 'TOPUP' AND t."createdAt" >= ${from} AND t."createdAt" < ${to}
      AND (p."id" IS NULL OR p."status" <> 'SUCCESS')`;
  orphan.forEach((t) => issues.push({ code: 'WALLET_TOPUP_NO_PAYMENT', walletTxnId: t.id, reference: t.reference, amount: Number(t.amount) }));

  const qr = await prisma.$queryRaw`
    SELECT p."id", p."amount", p."referenceId" FROM "Payment" p
    LEFT JOIN "WalletTransaction" t ON t."rideId" = p."referenceId" AND t."type" = 'RIDE_CREDIT'
    WHERE p."purpose" = 'RIDE_PAYMENT' AND p."status" = 'SUCCESS' AND p."createdAt" >= ${from} AND p."createdAt" < ${to}
      AND t."id" IS NULL`;
  qr.forEach((p) => issues.push({ code: 'QR_NOT_CREDITED', paymentId: p.id, rideId: p.referenceId, amount: Number(p.amount) }));

  const [sum] = await prisma.$queryRaw`
    SELECT COALESCE(SUM("amount"), 0)::numeric AS total, COUNT(*)::int AS n FROM "Payment"
    WHERE "status" = 'SUCCESS' AND "createdAt" >= ${from} AND "createdAt" < ${to}`;
  totals.ourSuccess = round2(sum?.total || 0);
  totals.ourCount = Number(sum?.n || 0);

  if (config.ledger.enabled) {
    (await ledger.unbalancedJournals()).forEach((j) => issues.push({ code: 'UNBALANCED_JOURNAL', ...j }));
    (await ledger.walletMismatches()).forEach((w) => issues.push({ code: 'WALLET_LEDGER_MISMATCH', ...w }));
    const tb = await ledger.trialBalance();
    totals.ledgerTotal = tb.total;
    if (!tb.balanced) issues.push({ code: 'TRIAL_BALANCE', total: tb.total });
  }
  return topups.length + orphan.length + qr.length;
}

async function run({ day = yesterdayIst(), trigger = 'SCHEDULE', startedBy = null } = {}) {
  const { from, to } = dayRange(day);
  const runRow = await prisma.reconciliationRun.create({ data: { day, status: 'RUNNING', trigger, startedBy } });
  const issues = [];
  const totals = {};
  try {
    let checked = 0;
    const rzp = require('./paymentService').razorpayClient();
    if (rzp) checked += await checkRazorpay(rzp, from, to, issues, totals);
    else totals.razorpay = 'not configured';
    checked += await checkBooks(from, to, issues, totals);

    const status = issues.length ? 'MISMATCH' : 'OK';
    const done = await prisma.reconciliationRun.update({
      where: { id: runRow.id },
      data: { status, checked, issueCount: issues.length, issues: issues.slice(0, MAX_ISSUES), totals, finishedAt: new Date() },
    });
    if (issues.length) {
      console.error(`[reconciliation] ${day}: ${issues.length} issue(s) — ${[...new Set(issues.map((i) => i.code))].join(', ')}`);
      await require('./auditService')
        .record({ userId: startedBy, role: 'SYSTEM' }, { action: 'RECONCILIATION_MISMATCH', entity: 'ReconciliationRun', entityId: done.id, meta: { day, issues: issues.length } })
        .catch(() => {});
    }
    return done;
  } catch (e) {
    await prisma.reconciliationRun.update({
      where: { id: runRow.id },
      data: { status: 'ERROR', error: String(e.message).slice(0, 500), issues: issues.slice(0, MAX_ISSUES), totals, finishedAt: new Date() },
    });
    throw e;
  }
}

/** Maintenance tick: run yesterday once, after the configured India-time hour */
async function runScheduledIfDue(now = Date.now()) {
  if (!config.reconciliation.enabled) return null;
  const hourIst = new Date(now + IST_MS).getUTCHours();
  if (hourIst < config.reconciliation.hourIst) return null;
  const day = yesterdayIst(now);
  const done = await prisma.reconciliationRun.findFirst({ where: { day, trigger: 'SCHEDULE', status: { in: ['OK', 'MISMATCH', 'RUNNING'] } } });
  if (done) return null;
  return run({ day });
}

async function list(limit = 30) {
  return prisma.reconciliationRun.findMany({
    orderBy: { startedAt: 'desc' },
    take: Math.min(Number(limit) || 30, 100),
    select: { id: true, day: true, status: true, trigger: true, checked: true, issueCount: true, totals: true, error: true, startedAt: true, finishedAt: true },
  });
}

async function get(id) {
  const row = await prisma.reconciliationRun.findUnique({ where: { id: String(id) } });
  if (!row) throw Object.assign(new Error('Run not found'), { status: 404 });
  return row;
}

/** Latest finished run, for the metrics gauge and dashboard */
async function latest() {
  return prisma.reconciliationRun.findFirst({ where: { status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' } });
}

module.exports = { run, runScheduledIfDue, list, get, latest, yesterdayIst, dayRange };
