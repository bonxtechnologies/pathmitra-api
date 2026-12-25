/**
 * Admin panel sign-in.
 *
 *  - Access token: short JWT (ADMIN_ACCESS_TOKEN_TTL, default 15m) carrying the admin session id.
 *  - Refresh token: "<sessionId>.<secret>". Only a SHA-256 of the secret is stored.
 *    Every refresh rotates it. Reuse of an already-rotated secret signs that session out.
 *  - Refresh also fails when the session is idle or past ADMIN_REFRESH_TTL_HOURS (default 12).
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../config/db');
const redis = require('../config/redis');
const config = require('../config');
const authCache = require('./authCache');
const settingsService = require('./settingsService');
const { toSeconds } = require('../utils/duration');

const GRACE_SEC = 30;
const graceKey = (id, hash) => `auth:admin-rt-grace:${id}:${hash}`;

const err = (message, status = 401, code = 'REFRESH_INVALID') => Object.assign(new Error(message), { status, code });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');

const accessTtlSec = () => toSeconds(config.auth.adminAccessTtl, 900);

function accessTokenFor(user, sessionId) {
  return jwt.sign({ sub: user.id, role: user.role, sid: sessionId }, config.jwt.secret, { expiresIn: accessTtlSec() });
}

function pair(user, session, refreshSecret) {
  return {
    token: accessTokenFor(user, session.id),
    refreshToken: `${session.id}.${refreshSecret}`,
    expiresIn: accessTtlSec(),
    sessionId: session.id,
  };
}

async function idleMs() {
  const retention = await settingsService.get('retention').catch(() => null);
  return (Number(retention?.adminSessionIdleHours) || 12) * 3600 * 1000;
}

async function revoke(session, reason) {
  if (!session?.id || session.revokedAt) return;
  await prisma.adminSession
    .update({ where: { id: session.id }, data: { revokedAt: new Date(), revokedBy: reason } })
    .catch(() => {});
  await authCache.forgetSession(session.id);
}

/** Create the refresh secret for a session that was just inserted. */
async function attachRefresh(user, session) {
  const refreshSecret = secret();
  const refreshExpiresAt = new Date(Date.now() + config.auth.adminRefreshTtlHours * 3600 * 1000);
  await prisma.adminSession.update({
    where: { id: session.id },
    data: { refreshHash: sha(refreshSecret), refreshExpiresAt },
  });
  return pair(user, session, refreshSecret);
}

async function refresh(refreshToken, { ip } = {}) {
  const [id, presented] = String(refreshToken || '').split('.');
  if (!id || !presented) throw err('Sign in again');
  const hash = sha(presented);

  const replay = await redis.getJson(graceKey(id, hash));
  if (replay) return replay;

  const session = await prisma.adminSession.findUnique({ where: { id } });
  if (!session || session.revokedAt || !session.refreshHash) throw err('Sign in again');
  if (session.refreshExpiresAt && new Date(session.refreshExpiresAt) < new Date()) {
    await revoke(session, 'REFRESH_EXPIRED');
    throw err('Sign in again');
  }
  if (Date.now() - new Date(session.lastSeenAt).getTime() > (await idleMs())) {
    await revoke(session, 'IDLE');
    throw err('Session expired after inactivity. Sign in again.');
  }

  const lastUsed = new Date(session.lastSeenAt).getTime();
  const retryPrev =
    session.refreshHash !== hash &&
    session.prevHash === hash &&
    Date.now() - lastUsed < GRACE_SEC * 1000;
  if (session.refreshHash !== hash && !retryPrev) {
    // The previous secret came back after the grace window: a copy is in use.
    if (session.prevHash === hash) await revoke(session, 'REFRESH_REUSE');
    throw err('Sign in again');
  }

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { id: true, role: true, isActive: true },
  });
  if (!user || !user.isActive) {
    await revoke(session, 'USER_BLOCKED');
    throw err('This account has been suspended. Contact support.', 403);
  }

  const nextSecret = secret();
  const rotated = await prisma.adminSession.updateMany({
    where: retryPrev
      ? { id, prevHash: hash, revokedAt: null }
      : { id, refreshHash: hash, revokedAt: null },
    data: {
      refreshHash: sha(nextSecret),
      prevHash: retryPrev ? session.prevHash : hash,
      lastSeenAt: new Date(),
      ip: ip ? String(ip).slice(0, 64) : session.ip,
    },
  });
  if (rotated.count === 0) {
    const raced = await redis.getJson(graceKey(id, hash));
    if (raced) return raced;
    throw err('Sign in again');
  }

  await authCache.forgetSession(id);
  const out = pair(user, session, nextSecret);
  await redis.setJson(graceKey(id, hash), out, GRACE_SEC);
  return out;
}

module.exports = { attachRefresh, refresh, accessTtlSec };
