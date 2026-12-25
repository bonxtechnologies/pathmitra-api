const express = require('express');
const authService = require('../services/authService');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const accountService = require('../services/accountService');
const storage = require('../services/storageService');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');
const deviceSessionService = require('../services/deviceSessionService');
const adminSessionService = require('../services/adminSessionService');
const { otpSendLimiter, otpSendIpLimiter, authLimiter, refreshLimiter } = require('../middleware/rateLimitRedis');
const { normalizePhone } = require('../utils/phone');
const { toSeconds } = require('../utils/duration');
const config = require('../config');
const { publicUser } = require('../utils/aadhaar');

async function respondUser(user) {
  return publicUser(await storage.withPhotoUrl(user));
}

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
    return success(res, { ...data, user: await respondUser(data.user) }, 'Logged in');
  } catch (e) {
    next(e);
  }
});

/** One-tap Google — client sends ID token from the account picker / in-app browser */
router.post('/google', authLimiter, async (req, res, next) => {
  try {
    const { idToken, referralCode, deviceName, platform } = req.body || {};
    if (!idToken) return fail(res, 'Google sign-in token is required');
    const data = await authService.loginWithGoogle(
      idToken,
      { deviceName, platform, ip: req.ip },
      req.app.get('io'),
      { referralCode }
    );
    return success(res, { ...data, user: await respondUser(data.user) }, 'Logged in');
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

/** New admin access token. The refresh secret rotates on every call. */
router.post('/admin/refresh', refreshLimiter, async (req, res, next) => {
  try {
    const data = await adminSessionService.refresh(req.body?.refreshToken, { ip: req.ip });
    return success(res, data);
  } catch (e) {
    if (e.code === 'REFRESH_INVALID') {
      return res.status(e.status || 401).json({ success: false, message: e.message, code: e.code });
    }
    next(e);
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    // The cached identity has no wallet; the apps show the balance from here
    const wallet = req.user.wallet ?? (await require('../config/db').wallet.findUnique({ where: { userId: req.user.id } }));
    const user = await respondUser({ ...req.user, wallet });
    return success(res, req.adminSession ? authService.withPermissions(user) : user);
  } catch (e) {
    next(e);
  }
});

/**
 * Authenticated avatar stream — same host as the API (works on physical devices;
 * signed localhost URLs do not). DB still stores opaque avatarUrl (local:// / s3://).
 */
router.get('/me/avatar', authenticate, async (req, res, next) => {
  try {
    const ref = req.user?.avatarUrl;
    if (!ref) return fail(res, 'No profile photo', 404);
    // Only stream files that belong to this user as AVATAR uploads (blocks KYC/selfie path abuse)
    if (!storage.isOwnedReference(ref, { purpose: 'AVATAR', ownerId: req.user.id })) {
      return fail(res, 'Profile photo missing', 404);
    }
    const opened = await storage.openReadStream(ref);
    if (!opened?.stream) return fail(res, 'Profile photo missing', 404);
    res.setHeader('Content-Type', opened.contentType || 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (typeof opened.stream.pipe === 'function') {
      opened.stream.on('error', next);
      opened.stream.pipe(res);
      return undefined;
    }
    // S3 SDK v3 Body may be async iterable
    const chunks = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    return res.end(
      Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c))))
    );
  } catch (e) {
    next(e);
  }
});

router.patch('/me', authenticate, async (req, res, next) => {
  try {
    const prisma = require('../config/db');
    const { name, email, avatarUrl, fcmToken, city, gender, dob, phone, fareNegotiable, address, pinCode } =
      req.body;
    // A partner's name is checked against their govt ID in KYC; once set, only support can correct it
    if (req.user.driver && req.user.name?.trim() && name !== undefined && String(name).trim() !== req.user.name.trim()) {
      return fail(res, 'Your name must match your govt ID. Raise a ticket in Support to correct it.', 403);
    }
    const RESERVED_NAMES = new Set(['deleted user', 'former passenger', 'former partner', 'deleted account']);
    if (name !== undefined && RESERVED_NAMES.has(String(name).trim().toLowerCase())) {
      return fail(res, 'Please choose a different display name');
    }
    // Avatar must be an upload we issued for this user — never an arbitrary s3/local path
    if (avatarUrl !== undefined && avatarUrl !== null && avatarUrl !== '') {
      if (!storage.isOwnedReference(avatarUrl, { purpose: 'AVATAR', ownerId: req.user.id })) {
        return fail(res, 'Invalid profile photo. Upload a new photo from the app.', 400);
      }
    }
    const GENDERS = new Set(['UNSPECIFIED', 'FEMALE', 'MALE', 'OTHER']);
    if (gender !== undefined && !GENDERS.has(String(gender))) {
      return fail(res, 'Invalid gender');
    }
    let dobValue;
    if (dob !== undefined) {
      if (dob === null || dob === '') dobValue = null;
      else {
        const d = new Date(dob);
        if (Number.isNaN(d.getTime())) return fail(res, 'Invalid date of birth');
        dobValue = d;
      }
    }
    // Google-only accounts may link a mobile once here (Change Phone covers later updates)
    let phoneValue;
    if (phone !== undefined && !req.user.phone) {
      const nextPhone = normalizePhone(phone);
      if (!nextPhone) return fail(res, 'Enter a valid 10-digit mobile number');
      const taken = await prisma.user.findFirst({
        where: { phone: nextPhone, NOT: { id: req.user.id } },
        select: { id: true },
      });
      if (taken) return fail(res, 'This mobile number is already linked to another account', 409);
      phoneValue = nextPhone;
    }
    // Google-linked email stays locked
    const emailValue =
      email !== undefined && !(req.user.googleId && req.user.email) ? email : undefined;
    const user = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        ...(name !== undefined && { name }),
        ...(emailValue !== undefined && { email: emailValue }),
        ...(phoneValue !== undefined && { phone: phoneValue }),
        ...(avatarUrl !== undefined && { avatarUrl }),
        ...(fcmToken !== undefined && { fcmToken }),
      },
      include: { customer: true, driver: true, admin: true, wallet: true },
    });
    if (user.customer && (city !== undefined || gender !== undefined || dob !== undefined)) {
      await prisma.customer.update({
        where: { id: user.customer.id },
        data: {
          ...(city !== undefined && { city: city || null }),
          ...(gender !== undefined && { gender }),
          ...(dob !== undefined && { dob: dobValue }),
        },
      });
      user.customer = await prisma.customer.findUnique({ where: { id: user.customer.id } });
    }
    // PAN must only change via /me/pan/otp + /me/pan/verify (OTP + uniqueness)
    if (
      user.driver &&
      (city ||
        fareNegotiable !== undefined ||
        gender !== undefined ||
        dob !== undefined ||
        address !== undefined ||
        pinCode !== undefined)
    ) {
      const driverPatch = {
        ...(city ? { city } : {}),
        ...(fareNegotiable !== undefined
          ? {
              fareNegotiable: !(
                fareNegotiable === false ||
                fareNegotiable === 0 ||
                fareNegotiable === '0' ||
                fareNegotiable === 'false'
              ),
            }
          : {}),
        ...(gender !== undefined && { gender }),
        ...(dob !== undefined && { dob: dobValue }),
        ...(address !== undefined && { address: address ? String(address).trim() : null }),
        ...(pinCode !== undefined && {
          pinCode: pinCode ? String(pinCode).replace(/\D/g, '').slice(0, 6) : null,
        }),
      };
      if (Object.keys(driverPatch).length) {
        await prisma.driver.update({ where: { id: user.driver.id }, data: driverPatch });
        user.driver = await prisma.driver.findUnique({ where: { id: user.driver.id } });
      }
    }
    await authCache.forgetUser(req.user.id);
    return success(res, await respondUser(user), 'Profile updated');
  } catch (e) {
    next(e);
  }
});

/** Passenger / partner Aadhaar — UIDAI OTP to the Aadhaar-linked mobile, then store hash + last4 */
router.post('/me/aadhaar/otp', authenticate, otpSendIpLimiter, otpSendLimiter, async (req, res, next) => {
  try {
    const { aadhaar } = req.body || {};
    if (!aadhaar) return fail(res, 'Aadhaar number is required');
    const data = await authService.sendAadhaarOtp(req.user, aadhaar);
    return success(res, data, 'OTP sent');
  } catch (e) {
    next(e);
  }
});

router.post('/me/aadhaar/verify', authenticate, authLimiter, async (req, res, next) => {
  try {
    const { aadhaar, code } = req.body || {};
    if (!aadhaar || !code) return fail(res, 'Aadhaar and OTP are required');
    const user = await authService.verifyAadhaar(req.user, aadhaar, code);
    return success(res, await respondUser(user), 'Aadhaar verified');
  } catch (e) {
    next(e);
  }
});

/** Partner PAN — government PAN record + name match, then store panNumber + panVerifiedAt */
router.post('/me/pan/gov-verify', authenticate, otpSendIpLimiter, otpSendLimiter, async (req, res, next) => {
  try {
    const { pan, name } = req.body || {};
    if (!pan) return fail(res, 'PAN is required');
    const user = await authService.verifyPanGov(req.user, pan, name);
    return success(res, await respondUser(user), 'PAN verified');
  } catch (e) {
    next(e);
  }
});

/** Legacy partner PAN OTP — older app builds. Government PAN check runs before the SMS. */
router.post('/me/pan/otp', authenticate, otpSendIpLimiter, otpSendLimiter, async (req, res, next) => {
  try {
    const { pan } = req.body || {};
    if (!pan) return fail(res, 'PAN is required');
    const data = await authService.sendPanOtp(req.user, pan);
    return success(res, data, 'OTP sent');
  } catch (e) {
    next(e);
  }
});

router.post('/me/pan/verify', authenticate, authLimiter, async (req, res, next) => {
  try {
    const { pan, code } = req.body || {};
    if (!pan || !code) return fail(res, 'PAN and OTP are required');
    const user = await authService.verifyPan(req.user, pan, code);
    return success(res, await respondUser(user), 'PAN verified');
  } catch (e) {
    next(e);
  }
});

/** Change mobile number — OTP to the new number, then swap after verify */
router.post('/me/phone/otp', authenticate, canonicalPhone, otpSendIpLimiter, otpSendLimiter, async (req, res, next) => {
  try {
    const { phone } = req.body;
    if (!phone) return fail(res, 'Phone is required');
    const data = await authService.sendChangePhoneOtp(req.user, phone);
    return success(res, data, 'OTP sent');
  } catch (e) {
    next(e);
  }
});

router.post('/me/phone/verify', authenticate, canonicalPhone, authLimiter, async (req, res, next) => {
  try {
    const { phone, code } = req.body;
    if (!phone || !code) return fail(res, 'Phone and code are required');
    const user = await authService.verifyChangePhone(req.user, phone, code);
    return success(res, await respondUser(user), 'Mobile number updated');
  } catch (e) {
    next(e);
  }
});

const PREF_DEFAULTS = { smsUpdates: true, pushUpdates: true, shareTripStatus: true, locale: null };

/** Passenger ride preferences (SMS / push / share trip / locale) */
router.get('/me/preferences', authenticate, async (req, res, next) => {
  try {
    const prisma = require('../config/db');
    if (req.user.role !== 'CUSTOMER') {
      return success(res, { ...PREF_DEFAULTS });
    }
    let customer = req.user.customer;
    if (!customer) {
      customer = await prisma.customer.findUnique({ where: { userId: req.user.id } });
    }
    return success(res, {
      smsUpdates: customer?.smsUpdates ?? true,
      pushUpdates: customer?.pushUpdates ?? true,
      shareTripStatus: customer?.shareTripStatus ?? true,
      locale: customer?.locale || null,
    });
  } catch (e) {
    next(e);
  }
});

router.patch('/me/preferences', authenticate, async (req, res, next) => {
  try {
    const prisma = require('../config/db');
    if (req.user.role !== 'CUSTOMER') {
      return fail(res, 'Preferences are for passengers', 403, null, 'PREFS_PASSENGER_ONLY');
    }
    const body = req.body || {};
    const data = {};
    if (body.smsUpdates !== undefined) data.smsUpdates = Boolean(body.smsUpdates);
    if (body.pushUpdates !== undefined) data.pushUpdates = Boolean(body.pushUpdates);
    if (body.shareTripStatus !== undefined) data.shareTripStatus = Boolean(body.shareTripStatus);
    if (body.locale !== undefined) {
      const loc = body.locale == null || body.locale === '' ? null : String(body.locale).slice(0, 12);
      data.locale = loc;
    }
    const customer = await prisma.customer.upsert({
      where: { userId: req.user.id },
      create: { userId: req.user.id, ...PREF_DEFAULTS, ...data },
      update: data,
    });
    await authCache.forgetUser(req.user.id);
    return success(
      res,
      {
        smsUpdates: customer.smsUpdates,
        pushUpdates: customer.pushUpdates,
        shareTripStatus: customer.shareTripStatus,
        locale: customer.locale || null,
      },
      'Preferences saved'
    );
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

/**
 * Dev / staging self-test: send a push (+ inbox) to the caller with optional
 * deep-link `type` and rich `imageUrl`. Disabled in production.
 *
 * Body: { type?, title?, body?, imageUrl?, couponCode?, rideId?, ... }
 * Types: OFFER | WALLET | RIDE | BROADCAST | COMPLAINT | ROUTE_BOOKING | …
 */
router.post('/push-test', authenticate, async (req, res, next) => {
  try {
    if (config.isProd && !config.otp.devMode) {
      return fail(res, 'Push test is disabled in production', 403);
    }
    const prisma = require('../config/db');
    const { notifyUser, isPushToken } = require('../services/notificationService');
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, fcmToken: true },
    });
    if (!user) return fail(res, 'User not found', 404);

    const type = String(req.body?.type || 'OFFER').toUpperCase();
    const promo = ['OFFER', 'BROADCAST', 'PROMO', 'PROMOTION'].includes(type);
    const title = String(req.body?.title || (promo ? 'Weekend offer' : 'Path Mitra update')).slice(0, 80);
    const body = String(
      req.body?.body ||
        (promo
          ? 'Book now — PATH50 saves ₹50 on your next city ride.'
          : 'Tap to open the related screen.')
    ).slice(0, 180);
    // Images only for promotional types
    const imageUrl = promo
      ? req.body?.imageUrl ||
        'https://images.unsplash.com/photo-1449965408869-eaa3f722e40d?auto=format&fit=crop&w=1200&q=80'
      : undefined;

    const data = {
      type,
      ...(imageUrl ? { imageUrl } : {}),
      ...(req.body?.couponCode
        ? { couponCode: String(req.body.couponCode) }
        : type === 'OFFER'
          ? { couponCode: 'PATH50' }
          : {}),
      ...(req.body?.rideId ? { rideId: String(req.body.rideId) } : {}),
      ...(req.body?.status ? { status: String(req.body.status) } : {}),
      ...(req.body?.bookingId ? { bookingId: String(req.body.bookingId) } : {}),
      ...(req.body?.requestId ? { requestId: String(req.body.requestId) } : {}),
      ...(req.body?.complaintId ? { complaintId: String(req.body.complaintId) } : {}),
    };

    await notifyUser(user.id, title, body, data, {
      channelId: type === 'RIDE' ? 'rides' : promo ? 'offers' : 'default',
    });

    return success(
      res,
      {
        queued: true,
        hasToken: isPushToken(user.fcmToken),
        tokenPreview: user.fcmToken ? `${String(user.fcmToken).slice(0, 12)}…` : null,
        type,
        imageUrl: imageUrl || null,
        data,
      },
      isPushToken(user.fcmToken)
        ? promo
          ? 'Promo push queued — expand the shade notification for the full-size image'
          : 'Test push queued (no image for this type)'
        : 'Inbox saved, but no device push token is registered yet'
    );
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
