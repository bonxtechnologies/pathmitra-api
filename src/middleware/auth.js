const { fail } = require('../utils/response');
const { verifyToken } = require('../utils/jwt');
const prisma = require('../config/db');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const deviceSessionService = require('../services/deviceSessionService');
const permissions = require('../lib/permissions');
const settingsService = require('../services/settingsService');

const SEEN_WRITE_MS = 60 * 1000;

async function idleHours() {
  const retention = await settingsService.get('retention').catch(() => null);
  return Number(retention?.adminSessionIdleHours) || 12;
}

/** Admin panel tokens carry a session id; revoked or idle sessions are rejected */
async function loadAdminSession(sid, userId, { touch = true } = {}) {
  const session = await authCache.getSession(sid);
  if (!session || session.userId !== userId || session.revokedAt) return { error: 'Session signed out' };
  if (session.refreshExpiresAt && new Date(session.refreshExpiresAt) < new Date()) {
    await prisma.adminSession
      .update({ where: { id: session.id }, data: { revokedAt: new Date(), revokedBy: 'REFRESH_EXPIRED' } })
      .catch(() => {});
    await authCache.forgetSession(session.id);
    return { error: 'Session expired. Sign in again.' };
  }
  const lastSeen = new Date(session.lastSeenAt).getTime();
  const idleMs = (await idleHours()) * 3600 * 1000;
  if (Date.now() - lastSeen > idleMs) {
    await prisma.adminSession
      .update({ where: { id: session.id }, data: { revokedAt: new Date(), revokedBy: 'IDLE' } })
      .catch(() => {});
    await authCache.forgetSession(session.id);
    return { error: 'Session expired after inactivity. Sign in again.' };
  }
  // Background polls must not keep an idle admin signed in.
  if (touch && Date.now() - lastSeen > SEEN_WRITE_MS) {
    const touched = { ...session, lastSeenAt: new Date() };
    prisma.adminSession.update({ where: { id: session.id }, data: { lastSeenAt: touched.lastSeenAt } }).catch(() => {});
    authCache.putSession(touched).catch(() => {});
  }
  return { session };
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return fail(res, 'Unauthorized', 401);

    if (await cacheService.isTokenBlocked(token)) {
      return fail(res, 'Token revoked', 401);
    }

    const decoded = verifyToken(token);
    const user = await authCache.getUser(decoded.sub);
    if (!user || !user.isActive) return fail(res, 'Unauthorized', 401);

    if (decoded.sid) {
      const { session, error } = await loadAdminSession(decoded.sid, user.id, {
        touch: req.get('x-admin-poll') !== '1',
      });
      if (error) return fail(res, error, 401);
      req.adminSession = session;
    } else if (decoded.dsid) {
      const device = await deviceSessionService.getActive(decoded.dsid);
      if (!device || device.userId !== user.id) return fail(res, 'Signed out on this device', 401);
      req.deviceSession = device;
    } else {
      return fail(res, 'Sign in again', 401);
    }

    req.user = user;
    req.accessToken = token;
    req.tokenExp = decoded.exp;
    req.can = (...keys) => Boolean(req.adminSession) && permissions.can(user, ...keys);
    // Passenger preferred language wins over Accept-Language for this request
    if (user.customer?.locale) {
      const { normalizeLocale } = require('../lib/i18n');
      req.locale = normalizeLocale(user.customer.locale);
    }
    next();
  } catch (e) {
    // Apps refresh on TOKEN_EXPIRED; anything else means signing in again
    if (e?.name === 'TokenExpiredError') return res.status(401).json({ success: false, message: 'Session expired', code: 'TOKEN_EXPIRED' });
    return fail(res, 'Invalid or expired token', 401);
  }
}

function requireRoles(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return fail(res, 'Forbidden', 403);
    }
    next();
  };
}

/** Admin panel only: an admin session plus any one of the listed permissions */
function requirePermission(...keys) {
  return (req, res, next) => {
    if (!req.user || !permissions.ADMIN_ROLES.includes(req.user.role)) return fail(res, 'Forbidden', 403);
    if (!req.adminSession) return fail(res, 'Sign in to the admin panel to do this', 403);
    if (keys.length && !permissions.can(req.user, ...keys)) {
      return fail(res, 'You do not have permission to do this. Ask the owner to grant it.', 403);
    }
    next();
  };
}

/**
 * Router middleware: after a successful write by the signed-in user, drop their cached identity
 * (profile, KYC, bank details, vehicle…). `skip` excludes hot paths such as GPS pings.
 */
function refreshIdentityAfterWrite({ skip } = {}) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || (skip && skip.test(req.path))) return next();
    res.on('finish', () => {
      if (res.statusCode < 400 && req.user?.id) authCache.forgetUser(req.user.id).catch(() => {});
    });
    next();
  };
}

module.exports = { authenticate, requireRoles, requirePermission, refreshIdentityAfterWrite };
