const express = require('express');
const authService = require('../services/authService');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const accountService = require('../services/accountService');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');
const deviceSessionService = require('../services/deviceSessionService');
const { otpSendLimiter, otpSendIpLimiter, authLimiter, refreshLimiter } = require('../middleware/rateLimitRedis');
const { normalizePhone } = require('../utils/phone');
const { toSeconds } = require('../utils/duration');
const config = require('../config');

const router = express.Router();

/** Runs before the rate limiters so every spelling of a number shares one limit */
function canonicalPhone(req, res, next) {
  if (!req.body || req.body.phone === undefined) return next();
  const phone = normalizePhone(req.body.phone);
  if (!phone) return fail(res, 'Enter a valid 10-digit mobile number');
  req.body.phone = phone;
  return next();
}

router.post('/otp/send', canonicalPhone, otpSendIpLimiter, otpSendLimiter, async (req, res, next) => {
  try {
    const { phone, role } = req.body;
    if (!phone) return fail(res, 'Phone is required');
    const data = await authService.sendOtp(phone, role || 'CUSTOMER');
    return success(res, data, 'OTP sent');
  } catch (e) {
    next(e);
  }
});

router.post('/otp/verify', canonicalPhone, authLimiter, async (req, res, next) => {
  try {
    const { phone, code, role, deviceName, platform, referralCode } = req.body;
    if (!phone || !code) return fail(res, 'Phone and code are required');
    const data = await authService.verifyOtp(
      phone,
      code,
      role || 'CUSTOMER',
      { deviceName, platform, ip: req.ip },
      req.app.get('io'),
      { referralCode }
    );
    return success(res, data, 'Logged in');
  } catch (e) {
    next(e);
  }
});

/** New access token for an app; the refresh token is rotated every time */
router.post('/refresh', refreshLimiter, async (req, res, next) => {
  try {
    const data = await deviceSessionService.refresh(req.body?.refreshToken, { ip: req.ip }, req.app.get('io'));
    return success(res, data);
  } catch (e) {
    if (e.code === 'REFRESH_INVALID') return res.status(e.status || 401).json({ success: false, message: e.message, code: e.code });
    next(e);
  }
});

/** Devices this account is signed in on (apps only) */
router.get('/sessions', authenticate, async (req, res, next) => {
  try {
    return success(res, await deviceSessionService.list(req.user.id, req.deviceSession?.id));
  } catch (e) {
    next(e);
  }
});

router.delete('/sessions/:id', authenticate, async (req, res, next) => {
  try {
    return success(res, await deviceSessionService.revokeOne(req.user.id, req.params.id, req.app.get('io')), 'Signed out on that device');
  } catch (e) {
    next(e);
  }
});

/** Sign out everywhere else (or everywhere, with { includeThis: true }) */
router.post('/sessions/revoke-all', authenticate, async (req, res, next) => {
  try {
    const keep = req.body?.includeThis === true ? null : req.deviceSession?.id || null;
    const data = await deviceSessionService.revokeAll(req.user.id, keep, req.app.get('io'));
    return success(res, data, 'Signed out on other devices');
  } catch (e) {
    next(e);
  }
});

router.post('/admin/otp/verify', canonicalPhone, authLimiter, async (req, res, next) => {
  try {
    const { phone, code } = req.body;
    if (!phone || !code) return fail(res, 'Phone and code are required');
    const data = await authService.adminLogin(phone, code, { ip: req.ip, userAgent: req.headers['user-agent'] });
    return success(res, data, 'Admin logged in');
  } catch (e) {
    next(e);
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    // The cached identity has no wallet; the apps show the balance from here
    const wallet = req.user.wallet ?? (await require('../config/db').wallet.findUnique({ where: { userId: req.user.id } }));
    const user = { ...req.user, wallet };
    return success(res, req.adminSession ? authService.withPermissions(user) : user);
  } catch (e) {
    next(e);
  }
});

router.patch('/me', authenticate, async (req, res, next) => {
  try {
    const prisma = require('../config/db');
    const { name, email, avatarUrl, fcmToken, city, gender } = req.body;
    // A partner's name is checked against their govt ID in KYC; once set, only support can correct it
    if (req.user.driver && req.user.name?.trim() && name !== undefined && String(name).trim() !== req.user.name.trim()) {
      return fail(res, 'Your name must match your govt ID. Raise a ticket in Support to correct it.', 403);
    }
    const GENDERS = new Set(['UNSPECIFIED', 'FEMALE', 'MALE', 'OTHER']);
    if (gender !== undefined && !GENDERS.has(String(gender))) {
      return fail(res, 'Invalid gender');
    }
    const user = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        ...(name !== undefined && { name }),
        ...(email !== undefined && { email }),
        ...(avatarUrl !== undefined && { avatarUrl }),
        ...(fcmToken !== undefined && { fcmToken }),
      },
      include: { customer: true, driver: true, admin: true, wallet: true },
    });
    if (user.customer && (city !== undefined || gender !== undefined)) {
      await prisma.customer.update({
        where: { id: user.customer.id },
        data: {
          ...(city !== undefined && { city: city || null }),
          ...(gender !== undefined && { gender }),
        },
      });
      user.customer = await prisma.customer.findUnique({ where: { id: user.customer.id } });
    }
    if (city && user.driver) {
      await prisma.driver.update({ where: { id: user.driver.id }, data: { city } });
    }
    await authCache.forgetUser(req.user.id);
    return success(res, user, 'Profile updated');
  } catch (e) {
    next(e);
  }
});

/** Register / clear the device push token (Expo or native FCM / web) */
router.post('/push-token', authenticate, async (req, res, next) => {
  try {
    const prisma = require('../config/db');
    const { isPushToken } = require('../services/notificationService');
    const token = req.body?.token || null;
    if (token && !isPushToken(token)) return fail(res, 'Invalid push token');
    if (token) {
      // A device belongs to one account at a time
      await prisma.user.updateMany({
        where: { fcmToken: token, id: { not: req.user.id } },
        data: { fcmToken: null },
      });
    }
    await prisma.user.update({ where: { id: req.user.id }, data: { fcmToken: token } });
    await authCache.forgetUser(req.user.id);
    return success(res, { registered: !!token });
  } catch (e) {
    next(e);
  }
});

/** Block list entries only need to outlive the token itself */
function tokenTtlSec(req) {
  const exp = req.tokenExp;
  if (exp) return Math.max(1, exp - Math.floor(Date.now() / 1000));
  return toSeconds(config.jwt.expiresIn, 7 * 86400);
}

/** Delete my account (personal data removed, phone number released) */
router.delete('/me', authenticate, async (req, res, next) => {
  try {
    const data = await accountService.deleteAccount(req.user);
    await cacheService.blockToken(req.accessToken, tokenTtlSec(req));
    await deviceSessionService.revokeAll(req.user.id, null, req.app.get('io'), 'ACCOUNT_DELETED');
    await authCache.forgetUser(req.user.id);
    return success(res, data, 'Account deleted');
  } catch (e) {
    next(e);
  }
});

/** Logout — block JWT in Redis until expiry */
router.post('/logout', authenticate, async (req, res, next) => {
  try {
    await cacheService.blockToken(req.accessToken, tokenTtlSec(req));
    const prisma = require('../config/db');
    if (req.deviceSession) {
      await deviceSessionService.revokeOne(req.user.id, req.deviceSession.id, null).catch(() => {});
    }
    if (req.adminSession) {
      await prisma.adminSession
        .update({ where: { id: req.adminSession.id }, data: { revokedAt: new Date(), revokedBy: req.user.id } })
        .catch(() => {});
      await authCache.forgetSession(req.adminSession.id);
    } else {
      await prisma.user.update({ where: { id: req.user.id }, data: { fcmToken: null } }).catch(() => {});
    }
    return success(res, { ok: true }, 'Logged out');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
