/**
 * Cached identity for every authenticated request and socket.
 * Without it each API call joins User + Customer + Driver + Admin in Postgres.
 *
 * The snapshot leaves the wallet out on purpose — balances change constantly and are read
 * where they matter (wallet routes, booking, /auth/me, account deletion).
 *
 * Call forgetUser(userId) after changing a user, their customer/driver profile, their admin
 * permissions or their sessions, so the next request sees the change immediately.
 */
const prisma = require('../config/db');
const redis = require('../config/redis');
const config = require('../config');
const cache = require('../lib/cache');

const USER_INCLUDE = { customer: true, driver: true, admin: true };
const userKey = (id) => `auth:user:${id}`;
const sessionKey = (sid) => `auth:sess:${sid}`;
const sessionsOf = (userId) => `auth:sids:${userId}`;
const ttl = () => config.cache.authTtlSec;

async function getUser(id) {
  if (!id) return null;
  return cache.wrap(userKey(id), ttl(), () => prisma.user.findUnique({ where: { id: String(id) }, include: USER_INCLUDE }));
}

async function getSession(sid) {
  if (!sid) return null;
  const session = await cache.wrap(sessionKey(sid), ttl(), () => prisma.adminSession.findUnique({ where: { id: String(sid) } }));
  if (session?.userId && ttl()) await redis.sAdd(sessionsOf(session.userId), String(sid), Math.max(ttl() * 4, 600));
  return session;
}

/** Keep the cached copy in step after lastSeenAt / revokedAt is written */
async function putSession(session) {
  if (session?.id) await cache.put(sessionKey(session.id), session, ttl());
}

async function forgetSession(sid) {
  if (sid) await cache.forget(sessionKey(sid));
}

async function forgetUser(userId) {
  if (!userId) return;
  const sids = await redis.sMembers(sessionsOf(userId));
  await cache.forget(userKey(userId), ...sids.map(sessionKey));
  await redis.del(sessionsOf(userId));
}

/** forgetUser for a driver or customer row id */
async function forgetByDriverId(driverId) {
  if (!driverId) return;
  const d = await prisma.driver.findUnique({ where: { id: String(driverId) }, select: { userId: true } }).catch(() => null);
  if (d?.userId) await forgetUser(d.userId);
}

module.exports = { USER_INCLUDE, getUser, getSession, putSession, forgetSession, forgetUser, forgetByDriverId };
