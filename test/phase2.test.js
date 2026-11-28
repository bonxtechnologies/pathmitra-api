/**
 * Phase 2: ledger postings, outbox delivery, reconciliation day maths, dispatch zones.
 * Prisma is stubbed — no database needed.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-phase2-tests-only-0123456789';
process.env.REDIS_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/config/db');
const ledger = require('../src/services/ledgerService');
const outbox = require('../src/services/outboxService');

/** Minimal transaction client that records what was written */
function fakeTx(wallet = { id: 'w-1', userId: 'u-1', balance: 100 }) {
  const writes = { journals: [], events: [], txns: [], balance: null };
  return {
    writes,
    $queryRaw: async () => [wallet],
    wallet: { update: async ({ data }) => { writes.balance = data.balance; } },
    walletTransaction: {
      findFirst: async () => null,
      create: async ({ data }) => {
        const row = { id: `t-${writes.txns.length + 1}`, ...data };
        writes.txns.push(row);
        return row;
      },
    },
    ledgerJournal: {
      findUnique: async ({ where }) => writes.journals.find((j) => j.reference === where.reference) || null,
      create: async ({ data }) => {
        const row = { id: `j-${writes.journals.length + 1}`, ...data, entries: data.entries.create };
        writes.journals.push(row);
        return row;
      },
    },
    outboxEvent: { create: async ({ data }) => { writes.events.push(data); return data; } },
  };
}

const sum = (entries) => Math.round(entries.reduce((n, e) => n + e.amount, 0) * 100) / 100;

test('every wallet transaction type has a platform counter account', () => {
  for (const t of ['TOPUP', 'RIDE_DEBIT', 'EARNING', 'RIDE_CREDIT', 'COMMISSION', 'COMMISSION_WAIVER', 'PROMO_CREDIT', 'WITHDRAWAL', 'REFUND', 'REFUND_RECOVERY', 'ADMIN_ADJUSTMENT', 'CASH_COLLECTED']) {
    assert.ok(ledger.ACCOUNTS[ledger.counterFor(t)], t);
  }
  assert.equal(ledger.counterFor('REFUND', 'SUPPORT_REFUNDS'), 'SUPPORT_REFUNDS');
  assert.equal(ledger.counterFor('REFUND', 'NOT_AN_ACCOUNT'), 'RIDE_CLEARING');
  assert.equal(ledger.counterFor('SOMETHING_NEW'), 'SUSPENSE');
});

test('unbalanced journals are refused; zero lines are dropped', async () => {
  const tx = fakeTx();
  await assert.rejects(
    ledger.postJournal(tx, { reference: 'X:1', kind: 'TEST', lines: [{ account: 'A', amount: 10 }, { account: 'B', amount: -9 }] }),
    /Unbalanced/
  );
  const none = await ledger.postJournal(tx, { reference: 'X:2', kind: 'TEST', lines: [{ account: 'A', amount: 0 }, { account: 'B', amount: 0 }] });
  assert.equal(none, null);
});

test('journals are idempotent by reference', async () => {
  const tx = fakeTx();
  const lines = [{ account: 'RIDE_CLEARING', amount: 5 }, { account: 'COMMISSION_REVENUE', amount: -5 }];
  await ledger.postJournal(tx, { reference: 'RIDE_SETTLE:r1', kind: 'RIDE_SETTLE', lines });
  await ledger.postJournal(tx, { reference: 'RIDE_SETTLE:r1', kind: 'RIDE_SETTLE', lines });
  assert.equal(tx.writes.journals.length, 1);
});

test('a wallet credit posts a balanced journal, a live update and the notification in the same transaction', async () => {
  const walletService = require('../src/services/walletService');
  const tx = fakeTx();
  const saved = prisma.$transaction;
  prisma.$transaction = async (fn) => fn(tx);
  try {
    await walletService.credit('w-1', 250, 'TOPUP', null, 'Razorpay top-up', null, null, {
      reference: 'pay-1',
      notify: { title: 'Wallet topped up', body: '₹250 added' },
    });
  } finally {
    prisma.$transaction = saved;
  }
  assert.equal(tx.writes.balance, 350);
  const [journal] = tx.writes.journals;
  assert.equal(journal.reference, 'WTX:t-1');
  assert.equal(sum(journal.entries), 0);
  assert.deepEqual(
    journal.entries.map((e) => [e.account, e.amount]),
    [['WALLET:w-1', -250], ['RAZORPAY_CLEARING', 250]]
  );
  assert.deepEqual(tx.writes.events.map((e) => e.type), ['socket.user', 'notify.user']);
  assert.equal(tx.writes.events[1].payload.userId, 'u-1');
});

test('a wallet ride nets RIDE_CLEARING to zero after settlement (commission and coupon land in P&L)', async () => {
  const tx = fakeTx();
  // Fare 200, coupon 20 → passenger pays 180; commission 10% of 200 = 20 → partner earns 180
  await ledger.postWalletTxn(tx, { id: 'p', walletId: 'wp', type: 'RIDE_DEBIT', amount: -180, rideId: 'r' });
  await ledger.postWalletTxn(tx, { id: 'd', walletId: 'wd', type: 'EARNING', amount: 180, rideId: 'r' });
  await ledger.postRideSettlement(tx, { rideId: 'r', commissionAmt: 20, discountAmt: 20 });
  const all = tx.writes.journals.flatMap((j) => j.entries);
  const by = (acc) => sum(all.filter((e) => e.account === acc));
  assert.equal(by('RIDE_CLEARING'), 0);
  assert.equal(by('COMMISSION_REVENUE'), -20);
  assert.equal(by('PROMO_EXPENSE'), 20);
  assert.equal(by('WALLET:wp'), 180);
  assert.equal(by('WALLET:wd'), -180);
  assert.equal(sum(all), 0);
});

test('outbox: delivered events are marked sent, failures back off, unknown types fail', async () => {
  const updates = [];
  const saved = { q: prisma.$queryRaw, u: prisma.outboxEvent.update };
  prisma.$queryRaw = async () => [
    { id: 'e1', type: 'test.ok', payload: { n: 1 }, attempts: 1 },
    { id: 'e2', type: 'test.fail', payload: {}, attempts: 2 },
    { id: 'e3', type: 'test.unknown', payload: {}, attempts: 1 },
  ];
  prisma.outboxEvent.update = async (args) => updates.push(args);
  const seen = [];
  outbox.define('test.ok', (p) => seen.push(p.n));
  outbox.define('test.fail', () => { throw new Error('provider down'); });
  try {
    assert.equal(await outbox.relayOnce(), 3);
  } finally {
    prisma.$queryRaw = saved.q;
    prisma.outboxEvent.update = saved.u;
  }
  assert.deepEqual(seen, [1]);
  const byId = Object.fromEntries(updates.map((u) => [u.where.id, u.data]));
  assert.ok(byId.e1.sentAt);
  assert.ok(byId.e2.availableAt > new Date());
  assert.equal(byId.e2.lastError, 'provider down');
  assert.match(byId.e3.lastError, /No handler/);
});

test('reconciliation checks the previous India-time day', () => {
  const recon = require('../src/services/reconciliationService');
  // 3 Nov 2026 01:00 IST = 2 Nov 19:30 UTC → yesterday is 2 Nov
  assert.equal(recon.yesterdayIst(Date.UTC(2026, 10, 2, 19, 30)), '2026-11-02');
  const { from, to } = recon.dayRange('2026-11-02');
  assert.equal(from.toISOString(), '2026-11-01T18:30:00.000Z');
  assert.equal(to.getTime() - from.getTime(), 86400000);
  assert.throws(() => recon.dayRange('yesterday'), /YYYY-MM-DD/);
});

test('dispatch zones group a metro together and keep distant cities apart', () => {
  const { dispatchZoneOf } = require('../src/services/rideService');
  const raipurA = dispatchZoneOf(21.2514, 81.6296);
  const raipurB = dispatchZoneOf(21.2365, 81.6337);
  const bilaspur = dispatchZoneOf(22.0797, 82.1409);
  assert.ok(raipurA);
  assert.equal(raipurA, raipurB);
  assert.notEqual(raipurA, bilaspur);
  assert.equal(dispatchZoneOf('x', 'y'), null);
});

test('metrics include dispatch zones, outbox and reconciliation gauges', () => {
  const metrics = require('../src/lib/metrics');
  const text = metrics.render({
    dispatch: [{ zone: '843c1a5ffffffff', searching: 4, assigned: 3, ms: 120 }],
    outbox: { waiting: 7, dead: 1 },
    reconciliation: { day: '2026-11-02', status: 'MISMATCH', issueCount: 2 },
  });
  assert.match(text, /dispatch_searching\{zone="843c1a5ffffffff"\} 4/);
  assert.match(text, /outbox_waiting 7/);
  assert.match(text, /reconciliation_issues\{day="2026-11-02",status="MISMATCH"\} 2/);
});
