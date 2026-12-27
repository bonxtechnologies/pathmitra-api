const prisma = require('../config/db');
const config = require('../config');
const walletService = require('./walletService');

const REWARD = Number(config.referrals?.rewardAmount ?? 200);
const SHARE_BASE = String(config.referrals?.shareBaseUrl || 'https://pathmitraindia.com/ref')
  .replace(/^https:\/\/(?:www\.)?pathmitra\.in/i, 'https://pathmitraindia.com')
  .replace(/\/$/, '');

const err = (message, status = 400) => Object.assign(new Error(message), { status });

function randomCode(len = 7) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

async function ensureReferralCode(userId) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, referralCode: true } });
  if (!user) throw err('User not found', 404);
  if (user.referralCode) return user.referralCode;
  for (let i = 0; i < 8; i += 1) {
    const code = randomCode(7);
    try {
      await prisma.user.update({ where: { id: userId }, data: { referralCode: code } });
      return code;
    } catch {
      /* unique collision — retry */
    }
  }
  throw err('Could not allocate referral code', 500);
}

function shareUrl(code) {
  return `${SHARE_BASE}/${encodeURIComponent(code)}`;
}

/** Stable ISO strings for clients (avoid empty / locale-flaky Date serialization). */
function iso(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x.toISOString();
}

function publicFriend(row) {
  const u = row.referee;
  return {
    id: row.id,
    name: u?.name || 'Friend',
    phoneMasked: u?.phone ? `•••• ${String(u.phone).slice(-4)}` : null,
    status: row.status,
    joinedAt: iso(row.createdAt),
    completedAt: iso(row.completedAt),
    rewardAmount: row.rewardAmount,
  };
}

async function dashboard(userId) {
  const code = await ensureReferralCode(userId);
  const [recent, completedAgg, pendingCount, friendsAdded] = await Promise.all([
    prisma.referral.findMany({
      where: { referrerId: userId },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: { referee: { select: { id: true, name: true, phone: true } } },
    }),
    prisma.referral.aggregate({
      where: { referrerId: userId, status: 'COMPLETED' },
      _sum: { rewardAmount: true },
      _count: true,
    }),
    prisma.referral.count({ where: { referrerId: userId, status: 'PENDING' } }),
    // Full count — do not use recentFriends.length (was capped at take:20)
    prisma.referral.count({ where: { referrerId: userId } }),
  ]);

  const totalEarned = Number(completedAgg._sum.rewardAmount || 0);
  const completedCount = completedAgg._count || 0;
  const pendingAmount = Number((pendingCount * REWARD).toFixed(2));

  return {
    code,
    shareUrl: shareUrl(code),
    rewardAmount: REWARD,
    stats: {
      friendsAdded,
      totalEarned,
      paid: totalEarned,
      pending: pendingAmount,
      completedCount,
      pendingCount,
    },
    recentFriends: recent.map(publicFriend),
  };
}

async function listFriends(userId, status = 'ALL', { limit, offset } = {}) {
  const where = { referrerId: userId };
  if (status === 'PENDING' || status === 'COMPLETED') where.status = status;
  const paged = limit != null || offset != null;
  const take = paged ? Math.min(50, Math.max(1, Number(limit) || 20)) : 100;
  const skip = paged ? Math.max(0, Number(offset) || 0) : 0;
  const [rows, all, completed, pending] = await Promise.all([
    prisma.referral.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      skip,
      include: { referee: { select: { id: true, name: true, phone: true } } },
    }),
    prisma.referral.count({ where: { referrerId: userId } }),
    prisma.referral.count({ where: { referrerId: userId, status: 'COMPLETED' } }),
    prisma.referral.count({ where: { referrerId: userId, status: 'PENDING' } }),
  ]);
  const totalCount = status === 'PENDING' ? pending : status === 'COMPLETED' ? completed : all;
  return {
    counts: { all, completed, pending },
    friends: rows.map(publicFriend),
    limit: take,
    offset: skip,
    totalCount,
    hasMore: skip + rows.length < totalCount,
  };
}

async function earnings(userId, { limit = 50, offset = 0 } = {}) {
  const take = Math.min(50, Math.max(1, Number(limit) || 50));
  const skip = Math.max(0, Number(offset) || 0);
  const dash = await dashboard(userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  const isPartner = user?.role === 'DRIVER';
  const wallet = await walletService.ensureWallet(userId);
  const where = { walletId: wallet.id, type: 'REFERRAL_CREDIT', amount: { gt: 0 } };
  const [txns, totalCount] = await Promise.all([
    prisma.walletTransaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      skip,
    }),
    prisma.walletTransaction.count({ where }),
  ]);

  const txnIds = txns.map((t) => t.id);
  const completed = txnIds.length
    ? await prisma.referral.findMany({
        where: { referrerId: userId, creditTxnId: { in: txnIds } },
        include: { referee: { select: { name: true } } },
      })
    : [];
  const byTxn = Object.fromEntries(completed.filter((r) => r.creditTxnId).map((r) => [r.creditTxnId, r]));

  const transactions = txns.map((t) => {
    const ref = byTxn[t.id];
    return {
      id: t.id,
      name: ref?.referee?.name || 'Referral reward',
      label: 'Referral reward',
      amount: Math.abs(Number(t.amount)),
      at: iso(t.createdAt),
    };
  });

  const payouts = txns.map((t) => ({
    id: `pay-${t.id}`,
    title: 'Payout to Wallet',
    subtitle: isPartner ? 'Partner wallet · withdrawable' : 'Ride credit · non-withdrawable',
    amount: Math.abs(Number(t.amount)),
    at: iso(t.createdAt),
  }));

  return {
    totalEarned: dash.stats.totalEarned,
    paid: dash.stats.paid,
    pending: dash.stats.pending,
    kind: isPartner ? 'PARTNER' : 'PASSENGER',
    transactions,
    payouts,
    limit: take,
    offset: skip,
    totalCount,
    hasMore: skip + txns.length < totalCount,
  };
}

/**
 * Attach a new user to a same-role referrer by code. Creates PENDING referral.
 * Passenger codes invite passengers; partner codes invite partners.
 */
async function claimOnSignup(refereeId, referralCode) {
  const code = String(referralCode || '').trim().toUpperCase();
  if (!code) return null;

  const referee = await prisma.user.findUnique({
    where: { id: refereeId },
    select: { id: true, role: true },
  });
  if (!referee || !['CUSTOMER', 'DRIVER'].includes(referee.role)) return null;

  const referrer = await prisma.user.findFirst({
    where: { referralCode: code, role: referee.role, isActive: true },
    select: { id: true, role: true },
  });
  if (!referrer) return null;
  if (referrer.id === refereeId) return null;

  const existing = await prisma.referral.findUnique({ where: { refereeId } });
  if (existing) return existing;

  try {
    return await prisma.referral.create({
      data: {
        referrerId: referrer.id,
        refereeId,
        status: 'PENDING',
        rewardAmount: REWARD,
      },
    });
  } catch {
    return prisma.referral.findUnique({ where: { refereeId } });
  }
}

/**
 * Complete PENDING referral for this referee (first ride / partner trip / top-up).
 * Passenger: ride-only wallet credit. Partner: normal withdrawable wallet credit.
 */
async function tryCompleteForReferee(refereeUserId, reason = 'activity') {
  const row = await prisma.referral.findUnique({
    where: { refereeId: refereeUserId },
    include: {
      referrer: { select: { id: true, role: true } },
      referee: { select: { id: true, role: true } },
    },
  });
  if (!row || row.status !== 'PENDING') return null;

  const amount = Number(row.rewardAmount || REWARD);
  const referrerWallet = await walletService.ensureWallet(row.referrerId);
  const refereeWallet = await walletService.ensureWallet(row.refereeId);
  const partnerInvite = row.referrer?.role === 'DRIVER' || row.referee?.role === 'DRIVER';
  const rideOnly = !partnerInvite;

  return walletService.withLockedWallets([referrerWallet.id, refereeWallet.id], async (tx, locked) => {
    const still = await tx.referral.findUnique({ where: { id: row.id } });
    if (!still || still.status !== 'PENDING') return null;

    const opts = { _locked: locked, rideOnly };
    const referrerTxn = await walletService.creditInTx(
      tx,
      referrerWallet.id,
      amount,
      'REFERRAL_CREDIT',
      null,
      `Referral reward (${reason})`,
      null,
      null,
      { ...opts, reference: `REF:${row.id}:referrer` }
    );
    const refereeTxn = await walletService.creditInTx(
      tx,
      refereeWallet.id,
      amount,
      'REFERRAL_CREDIT',
      null,
      `Welcome referral credit (${reason})`,
      null,
      null,
      { ...opts, reference: `REF:${row.id}:referee` }
    );

    const updated = await tx.referral.update({
      where: { id: row.id },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        creditTxnId: referrerTxn.id,
        refereeCreditTxnId: refereeTxn.id,
      },
    });

    // Notify referrer (best-effort via outbox if available)
    try {
      const outbox = require('./outboxService');
      await outbox.add(tx, 'notify.user', {
        userId: row.referrerId,
        title: 'Referral reward',
        body: partnerInvite
          ? `You earned ₹${amount}. A partner you invited completed their first trip.`
          : `You earned ₹${amount} ride credit. A friend completed their first activity.`,
        data: {
          type: 'REFERRAL',
          referralId: row.id,
          i18nTitleKey: 'notify.referral.reward.title',
          i18nBodyKey: partnerInvite
            ? 'notify.referral.partnerReward.body'
            : 'notify.referral.reward.body',
          i18nVars: { amount },
        },
      });
    } catch {
      /* optional */
    }

    return updated;
  });
}

module.exports = {
  REWARD,
  ensureReferralCode,
  shareUrl,
  dashboard,
  listFriends,
  earnings,
  claimOnSignup,
  tryCompleteForReferee,
};
