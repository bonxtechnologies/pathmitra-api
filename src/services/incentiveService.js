/**
 * Partner ride-milestone incentives → wallet PROMO_CREDIT (withdrawable).
 * Idempotent refs: INC:{period}:{driverId}:{periodKey}:{rides}
 */
const prisma = require('../config/db');
const settingsService = require('./settingsService');
const walletService = require('./walletService');
const { normalizeIncentives } = require('../lib/incentiveDefaults');

const IST_MIN = 330; // UTC+5:30

function istParts(date = new Date()) {
  const ms = date.getTime() + IST_MIN * 60 * 1000;
  const d = new Date(ms);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    wd: d.getUTCDay(), // 0 Sun … 6 Sat
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function istMidnightUtc(y, m, day) {
  // IST 00:00 → UTC = IST - 5h30
  return new Date(Date.UTC(y, m - 1, day, 0, 0, 0) - IST_MIN * 60 * 1000);
}

function dayKey(y, m, day) {
  return `${y}-${pad2(m)}-${pad2(day)}`;
}

function periodRange(kind, at = new Date()) {
  const p = istParts(at);
  if (kind === 'daily') {
    const from = istMidnightUtc(p.y, p.m, p.day);
    const to = new Date(from.getTime() + 24 * 60 * 60 * 1000 - 1);
    return { key: dayKey(p.y, p.m, p.day), from, to };
  }
  if (kind === 'weekly') {
    // Week starts Monday IST
    const offset = p.wd === 0 ? 6 : p.wd - 1;
    const start = new Date(Date.UTC(p.y, p.m - 1, p.day) - offset * 24 * 60 * 60 * 1000);
    const sy = start.getUTCFullYear();
    const sm = start.getUTCMonth() + 1;
    const sd = start.getUTCDate();
    const from = istMidnightUtc(sy, sm, sd);
    const to = new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000 - 1);
    return { key: `W${dayKey(sy, sm, sd)}`, from, to };
  }
  // bonus = calendar month IST
  const from = istMidnightUtc(p.y, p.m, 1);
  const nextM = p.m === 12 ? 1 : p.m + 1;
  const nextY = p.m === 12 ? p.y + 1 : p.y;
  const to = new Date(istMidnightUtc(nextY, nextM, 1).getTime() - 1);
  return { key: `${p.y}-${pad2(p.m)}`, from, to };
}

function periodRangeForDateKey(kind, ymd) {
  // ymd = YYYY-MM-DD (IST calendar day for daily picker)
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return periodRange(kind, new Date());
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const noonIstAsUtc = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0) - IST_MIN * 60 * 1000);
  return periodRange(kind, noonIstAsUtc);
}

function refFor(kind, driverId, periodKey, rides) {
  return `INC:${kind[0].toUpperCase()}:${driverId}:${periodKey}:${rides}`;
}

async function countCompletedRides(driverId, from, to) {
  return prisma.ride.count({
    where: {
      driverId,
      status: 'COMPLETED',
      completedAt: { gte: from, lte: to },
    },
  });
}

async function creditedRefs(driverId, refs) {
  if (!refs.length) return new Set();
  const rows = await prisma.walletTransaction.findMany({
    where: {
      driverId,
      type: 'PROMO_CREDIT',
      reference: { in: refs },
    },
    select: { reference: true },
  });
  return new Set(rows.map((r) => r.reference).filter(Boolean));
}

async function progressForDriver(driverId, { at = new Date(), date } = {}) {
  const cfg = normalizeIncentives(await settingsService.get('incentives'));
  const kinds = ['daily', 'weekly', 'bonus'];
  const out = {
    enabled: cfg.enabled,
    periods: {},
    recentCredits: [],
  };

  for (const kind of kinds) {
    const range =
      kind === 'daily' && date ? periodRangeForDateKey('daily', date) : periodRange(kind, at);
    const ridesDone = await countCompletedRides(driverId, range.from, range.to);
    const refs = (cfg[kind].tiers || []).map((t) => refFor(kind, driverId, range.key, t.rides));
    const credited = await creditedRefs(driverId, refs);
    const tiers = (cfg[kind].tiers || []).map((t) => {
      const reference = refFor(kind, driverId, range.key, t.rides);
      const reached = ridesDone >= t.rides;
      const paid = credited.has(reference);
      return {
        rides: t.rides,
        amount: t.amount,
        reached,
        credited: paid,
        status: paid ? 'credited' : reached ? 'ready' : ridesDone > 0 && t.rides === nearestOpenTier(cfg[kind].tiers, ridesDone)?.rides ? 'progress' : 'upcoming',
      };
    });
    // Mark in-progress: first unreached tier
    let marked = false;
    for (const t of tiers) {
      if (!t.reached && !marked) {
        t.status = 'progress';
        marked = true;
      } else if (!t.reached) {
        t.status = 'upcoming';
      } else if (t.credited) {
        t.status = 'credited';
      } else {
        t.status = 'ready';
      }
    }
    const potential = tiers.reduce((s, t) => s + (t.credited ? 0 : t.amount), 0);
    const next = tiers.find((t) => !t.reached);
    const targetRides = next?.rides || tiers[tiers.length - 1]?.rides || 0;
    out.periods[kind] = {
      enabled: cfg[kind].enabled !== false,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      key: range.key,
      ridesDone,
      targetRides,
      potentialBonus: potential,
      nextUnlockRides: next ? Math.max(0, next.rides - ridesDone) : 0,
      nextUnlockAmount: next?.amount || 0,
      tiers,
      totalCredited: tiers.filter((t) => t.credited).reduce((s, t) => s + t.amount, 0),
    };
  }

  const recent = await prisma.walletTransaction.findMany({
    where: {
      driverId,
      type: 'PROMO_CREDIT',
      reference: { startsWith: 'INC:' },
    },
    orderBy: { createdAt: 'desc' },
    take: 12,
    select: {
      id: true,
      amount: true,
      notes: true,
      reference: true,
      createdAt: true,
      balanceAfter: true,
    },
  });
  out.recentCredits = recent;

  return out;
}

function nearestOpenTier(tiers, ridesDone) {
  return (tiers || []).find((t) => ridesDone < t.rides) || null;
}

async function creditDueTiers(driverId, userId, kind, cfgPeriod, range, ridesDone) {
  if (!cfgPeriod || cfgPeriod.enabled === false) return [];
  const wallet = await walletService.ensureWallet(userId);
  const paid = [];

  return walletService.withLockedWallets([wallet.id], async (tx, locked) => {
    for (const tier of cfgPeriod.tiers || []) {
      if (ridesDone < tier.rides) continue;
      const reference = refFor(kind, driverId, range.key, tier.rides);
      const existing = await tx.walletTransaction.findFirst({
        where: { walletId: wallet.id, type: 'PROMO_CREDIT', reference },
      });
      if (existing) continue;

      const label =
        kind === 'daily'
          ? `Daily incentive · ${tier.rides} rides`
          : kind === 'weekly'
            ? `Weekly incentive · ${tier.rides} rides`
            : `Bonus incentive · ${tier.rides} rides`;

      const txn = await walletService.creditInTx(
        tx,
        wallet.id,
        tier.amount,
        'PROMO_CREDIT',
        null,
        label,
        driverId,
        null,
        {
          _locked: locked,
          reference,
          rideOnly: false,
          ledger: 'PROMO_EXPENSE',
          notify: {
            title: 'Incentive earned',
            body: `₹${tier.amount} credited for completing ${tier.rides} rides.`,
            data: {
              type: 'INCENTIVE',
              i18nTitleKey: 'notify.incentive.reward.title',
              i18nBodyKey: 'notify.incentive.reward.body',
              i18nVars: { amount: tier.amount, rides: tier.rides },
            },
          },
        }
      );
      paid.push(txn);
    }
    return paid;
  });
}

/** After a completed ride — credit any newly reached daily/weekly/bonus tiers. */
async function onRideCompleted(ride) {
  const driverId = ride?.driverId || ride?.driver?.id;
  let userId = ride?.driver?.userId || ride?.driver?.user?.id;
  if (!driverId) return null;
  if (!userId) {
    const row = await prisma.driver.findUnique({
      where: { id: driverId },
      select: { userId: true },
    });
    userId = row?.userId;
  }
  if (!userId) return null;

  const cfg = normalizeIncentives(await settingsService.get('incentives'));
  if (!cfg.enabled) return null;

  const at = ride.completedAt ? new Date(ride.completedAt) : new Date();
  const results = [];

  for (const kind of ['daily', 'weekly', 'bonus']) {
    if (cfg[kind].enabled === false) continue;
    const range = periodRange(kind, at);
    const ridesDone = await countCompletedRides(driverId, range.from, range.to);
    const paid = await creditDueTiers(driverId, userId, kind, cfg[kind], range, ridesDone);
    if (paid?.length) results.push({ kind, paid: paid.length });
  }
  return results;
}

module.exports = {
  progressForDriver,
  onRideCompleted,
  periodRange,
  periodRangeForDateKey,
  normalizeIncentives,
};
