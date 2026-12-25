/**
 * Passenger / partner app sign-in per device.
 *
 *  - Access token: short JWT (ACCESS_TOKEN_TTL, default 15m) carrying the device session id (dsid).
 *  - Refresh token: "<sessionId>.<secret>", only a SHA-256 of the secret is stored. Every refresh
 *    rotates it. Presenting an already-rotated token means it was copied, so the device session is
 *    revoked (reuse detection). A 30 s grace window returns the same answer to parallel refreshes
 *    from one app, so a flaky network does not sign people out.
 *  - Partners may be signed in on one device at a time (PARTNER_SINGLE_DEVICE, default on).
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../config/db');
const redis = require('../config/redis');
const config = require('../config');
const cache = require('../lib/cache');
const { toSeconds } = require('../utils/duration');

const GRACE_SEC = 300;
const sessKey = (id) => `auth:dev:${id}`;
const graceKey = (id, hash) => `auth:rt-grace:${id}:${hash}`;

const err = (message, status = 401, code) => Object.assign(new Error(message), { status, code });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');
const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

function accessTokenFor(user, sessionId) {
  return jwt.sign({ sub: user.id, role: user.role, dsid: sessionId }, config.jwt.secret, { expiresIn: accessTtlSec() });
}

const accessTtlSec = () => toSeconds(config.auth.accessTtl, 900);

function pair(user, session, refreshSecret) {
  return {
    token: accessTokenFor(user, session.id),
    refreshToken: `${session.id}.${refreshSecret}`,
    expiresIn: accessTtlSec(),
    sessionId: session.id,
  };
}

/** Cached for the authenticate middleware; dropped on every revoke */
async function getActive(id) {
  if (!id) return null;
  const row = await cache.wrap(sessKey(id), config.cache.authTtlSec, () =>
    prisma.deviceSession.findUnique({ where: { id: String(id) }, select: { id: true, userId: true, app: true, revokedAt: true, expiresAt: true } })
  );
  if (!row || row.revokedAt || new Date(row.expiresAt) < new Date()) return null;
  return row;
}

/** Disconnects live sockets of revoked sessions on every realtime node (Redis adapter) */
function kickSockets(io, ids) {
  if (!io || !ids.length) return;
  for (const id of ids) {
    io.to(`dsid:${id}`).emit('session:revoked', { reason: 'SIGNED_OUT' });
    io.in(`dsid:${id}`).disconnectSockets(true);
  }
}

async function revokeWhere(where, reason, io) {
  const rows = await prisma.deviceSession.findMany({ where: { ...where, revokedAt: null }, select: { id: true } });
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  await prisma.deviceSession.updateMany({ where: { id: { in: ids } }, data: { revokedAt: new Date(), revokedReason: reason } });
  await cache.forget(...ids.map(sessKey));
  kickSockets(io, ids);
  return ids.length;
}

/** Called right after a successful OTP login from an app */
async function start(user, app, { deviceName, platform, ip } = {}, io) {
  if (app === 'DRIVER' && config.auth.partnerSingleDevice) {
    await revokeWhere({ userId: user.id, app: 'DRIVER' }, 'NEW_DEVICE', io);
  }
  const refreshSecret = secret();
  const session = await prisma.deviceSession.create({
    data: {
      userId: user.id,
      app,
      deviceName: clip(deviceName, 80),
      platform: clip(platform, 20),
      ip: clip(ip, 64),
      refreshHash: sha(refreshSecret),
      expiresAt: new Date(Date.now() + config.auth.refreshTtlDays * 86400 * 1000),
    },
  });
  return pair(user, session, refreshSecret);
}

async function refresh(refreshToken, { ip } = {}, io) {
  const [id, presented] = String(refreshToken || '').split('.');
  if (!id || !presented) throw err('Sign in again', 401, 'REFRESH_INVALID');
  const hash = sha(presented);

  // Parallel refresh from the same app within the grace window: same answer, no rotation
  const replay = await redis.getJson(graceKey(id, hash));
  if (replay) return replay;

  const session = await prisma.deviceSession.findUnique({ where: { id } });
  if (!session || session.revokedAt || session.expiresAt < new Date()) throw err('Sign in again', 401, 'REFRESH_INVALID');

  const lastUsed = session.lastUsedAt ? new Date(session.lastUsedAt).getTime() : 0;
  const retryPrev =
    session.refreshHash !== hash &&
    session.prevHash === hash &&
    Date.now() - lastUsed < GRACE_SEC * 1000;
  if (session.refreshHash !== hash && !retryPrev) {
    // An old token came back after the grace window: someone else has a copy
    if (session.prevHash === hash) await revokeWhere({ id }, 'REFRESH_REUSE', io);
    throw err('Sign in again', 401, 'REFRESH_INVALID');
  }

  const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, role: true, isActive: true } });
  if (!user || !user.isActive) {
    await revokeWhere({ id }, 'USER_BLOCKED', io);
    throw err('This account has been suspended. Contact support.', 403, 'REFRESH_INVALID');
  }

  const nextSecret = secret();
  // Compare-and-set: of two refreshes racing past the grace check, only one rotates.
  // retryPrev: Metro reload kept the previous refresh token after the server already rotated.
  const rotated = await prisma.deviceSession.updateMany({
    where: retryPrev
      ? { id, prevHash: hash, revokedAt: null }
      : { id, refreshHash: hash, revokedAt: null },
    data: {
      refreshHash: sha(nextSecret),
      prevHash: retryPrev ? session.prevHash : hash,
      lastUsedAt: new Date(),
      ip: clip(ip, 64) || session.ip,
    },
  });
  if (rotated.count === 0) {
    const raced = await redis.getJson(graceKey(id, hash));
    if (raced) return raced;
    throw err('Sign in again', 401, 'REFRESH_INVALID');
  }

  const out = pair(user, session, nextSecret);
  await redis.setJson(graceKey(id, hash), out, GRACE_SEC);
  return out;
}

async function list(userId, currentId) {
  const rows = await prisma.deviceSession.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, app: true, deviceName: true, platform: true, createdAt: true, lastUsedAt: true },
    orderBy: { lastUsedAt: 'desc' },
    take: 50,
  });
  return rows.map((r) => ({ ...r, current: r.id === currentId }));
}

async function revokeOne(userId, id, io) {
  const n = await revokeWhere({ id: String(id), userId }, 'USER_SIGNED_OUT', io);
  if (!n) throw err('Device not found', 404);
  return { revoked: n };
}

/** "Sign out of all other devices"; with keepId null, every device including this one */
async function revokeAll(userId, keepId, io, reason = 'USER_SIGNED_OUT_ALL') {
  const where = { userId, ...(keepId ? { id: { not: keepId } } : {}) };
  return { revoked: await revokeWhere(where, reason, io) };
}

module.exports = { start, refresh, getActive, list, revokeOne, revokeAll, accessTtlSec };
