const prisma = require('../config/db');
const config = require('../config');
const redis = require('../config/redis');
const adminSessionService = require('./adminSessionService');
const otpStore = require('./otpStore');
const auditService = require('./auditService');
const authCache = require('./authCache');
const deviceSessionService = require('./deviceSessionService');
const permissions = require('../lib/permissions');
const { normalizePhone } = require('../utils/phone');
const { digitsOnly, isValidAadhaar, hashAadhaar, last4 } = require('../utils/aadhaar');
const aadhaarOtpService = require('./aadhaarOtpService');
const panVerifyService = require('./panVerifyService');

const APP_ROLES = ['CUSTOMER', 'DRIVER'];
const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'];
const USER_INCLUDE = { customer: true, driver: true, admin: true, wallet: true };

const { appError } = require('../lib/i18n');
const err = (message, status = 400, code = null) => {
  if (code) return appError(code, status, null, message);
  return Object.assign(new Error(message), { status });
};

function appRole(role) {
  return APP_ROLES.includes(role) ? role : 'CUSTOMER';
}

function isBootstrapAdmin(phone) {
  const p = normalizePhone(phone);
  return Boolean(p) && config.adminBootstrapPhones.map(normalizePhone).includes(p);
}

async function sendOtp(phone, role = 'CUSTOMER') {
  if (role === 'ADMIN') {
    // Only real admins get an SMS; others get the same response so admin numbers can't be probed
    const user = await prisma.user.findUnique({ where: { phone: String(phone) }, select: { role: true, isActive: true } });
    const allowed = (user && ADMIN_ROLES.includes(user.role) && user.isActive) || isBootstrapAdmin(phone);
    if (!allowed) {
      // Prod: pretend we sent. Dev: still issue a code so "Invalid OTP" vs "not an admin" is clear on verify.
      if (!config.otp.devMode) return { sent: true };
    }
    return otpStore.saveAndSend(phone, 'ADMIN');
  }
  const app = appRole(role);
  const existing = await prisma.user.findUnique({
    where: { phone: String(phone) },
    select: { id: true, isActive: true, driver: { select: { id: true } }, customer: { select: { id: true } } },
  });
  if (existing && !existing.isActive) {
    throw err('This account has been suspended. Contact support.', 403, 'ACCOUNT_SUSPENDED');
  }
  // Partner app: “known” = already has a driver profile. Passenger: any user row.
  const exists =
    app === 'DRIVER' ? Boolean(existing?.driver) : Boolean(existing);
  const data = await otpStore.saveAndSend(phone, app);
  return { ...data, exists, isNew: !exists };
}

/**
 * Customer / partner app login. Never creates or grants admin access.
 * Returns a short access token plus a refresh token bound to this device.
 */
async function verifyOtp(phone, code, requestedRole = 'CUSTOMER', device = {}, io = null, extras = {}) {
  const role = appRole(requestedRole);
  const verified = await otpStore.verify(phone, code);
  // Login accepts only the matching app OTP. Missing purpose (legacy Redis miss) is rejected.
  if (verified?.role !== 'CUSTOMER' && verified?.role !== 'DRIVER') {
    throw err('Invalid or expired OTP', 400, 'INVALID_OTP');
  }
  if (verified.role !== role) {
    throw err('Invalid or expired OTP', 400, 'INVALID_OTP');
  }

  let user = await prisma.user.findUnique({ where: { phone }, include: USER_INCLUDE });
  if (user && !user.isActive) throw err('This account has been suspended. Contact support.', 403);

  let isNew = false;
  if (!user) {
    isNew = true;
    user = await prisma.user.create({
      data: {
        phone,
        role,
        wallet: { create: { balance: 0 } },
        ...(role === 'CUSTOMER' ? { customer: { create: {} } } : {}),
        ...(role === 'DRIVER' ? { driver: { create: {} } } : {}),
      },
      include: USER_INCLUDE,
    });
  } else {
    if (role === 'DRIVER' && !user.driver) await prisma.driver.create({ data: { userId: user.id } });
    if (role === 'CUSTOMER' && !user.customer) await prisma.customer.create({ data: { userId: user.id } });
    if (!user.wallet) await prisma.wallet.create({ data: { userId: user.id, balance: 0 } });
    // One phone can use both apps; the active role follows the app (admins keep their role)
    if (!ADMIN_ROLES.includes(user.role) && user.role !== role) {
      await prisma.user.update({ where: { id: user.id }, data: { role } });
    }
    user = await prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
  }

  // Role may have switched with the app — the next request must not see the old identity
  await authCache.forgetUser(user.id);

  if (role === 'CUSTOMER' || role === 'DRIVER') {
    try {
      const referralService = require('./referralService');
      await referralService.ensureReferralCode(user.id);
      // Claim for new signups and returning users who never linked a referrer yet
      if (extras.referralCode) {
        await referralService.claimOnSignup(user.id, extras.referralCode);
      }
    } catch {
      /* non-blocking */
    }
  }

  const tokens = await deviceSessionService.start(user, role, device, io);
  return { ...tokens, user, isNew };
}

/**
 * Admin panel login: existing admins only (or ADMIN_BOOTSTRAP_PHONES for the first owner).
 * Each login is an AdminSession; its id travels in the token so it can be signed out remotely.
 */
async function adminLogin(phone, code, { ip, userAgent } = {}) {
  const verified = await otpStore.verify(phone, code);
  if (verified?.role !== 'ADMIN') {
    throw err('Invalid or expired OTP', 400, 'INVALID_OTP');
  }

  let user = await prisma.user.findUnique({ where: { phone }, include: USER_INCLUDE });
  if (user && !user.isActive) throw err('This account has been suspended.', 403);

  const isAdmin = user && ADMIN_ROLES.includes(user.role);
  if (!isAdmin) {
    if (!isBootstrapAdmin(phone)) throw err('This phone number is not an admin account.', 403);
    user = user
      ? await prisma.user.update({ where: { id: user.id }, data: { role: 'SUPER_ADMIN' }, include: USER_INCLUDE })
      : await prisma.user.create({
          data: { phone, role: 'SUPER_ADMIN', wallet: { create: { balance: 0 } } },
          include: USER_INCLUDE,
        });
    await auditService.record({ userId: user.id, role: user.role, ip, userAgent }, {
      action: 'ADMIN_BOOTSTRAP',
      entity: 'User',
      entityId: user.id,
    });
  }
  if (!user.admin) {
    // Owners need no list; other admins start with nothing until the owner ticks permissions
    await prisma.adminUser.create({ data: { userId: user.id, permissions: [] } });
    user = await prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
  }

  const session = await prisma.adminSession.create({
    data: { userId: user.id, ip: ip || null, userAgent: userAgent ? String(userAgent).slice(0, 300) : null },
  });
  await auditService.record({ userId: user.id, role: user.role, ip, userAgent }, {
    action: 'ADMIN_LOGIN',
    entity: 'AdminSession',
    entityId: session.id,
  });

  await authCache.forgetUser(user.id);
  const tokens = await adminSessionService.attachRefresh(user, session);
  return { ...tokens, user: withPermissions(user) };
}

/** Admin user payload with effective permissions (what the panel uses to show/hide pages) */
function withPermissions(user) {
  return { ...user, permissions: permissions.permissionsOf(user), isOwner: permissions.isOwner(user) };
}

/**
 * Authenticated passenger/partner: send OTP to a new mobile number before swapping it on the account.
 */
async function sendChangePhoneOtp(user, newPhone) {
  const phone = normalizePhone(newPhone);
  if (!phone) throw err('Enter a valid 10-digit mobile number');
  if (phone === normalizePhone(user.phone)) throw err('This is already your mobile number');

  const existing = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
  if (existing && existing.id !== user.id) {
    throw err('This number is already linked to another account', 409);
  }

  return otpStore.saveAndSend(phone, 'CHANGE_PHONE');
}

/**
 * Verify OTP on the new number and update User.phone.
 */
async function verifyChangePhone(user, newPhone, code) {
  const phone = normalizePhone(newPhone);
  if (!phone) throw err('Enter a valid 10-digit mobile number');
  if (!code) throw err('OTP is required');
  if (phone === normalizePhone(user.phone)) throw err('This is already your mobile number');

  const existing = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
  if (existing && existing.id !== user.id) {
    throw err('This number is already linked to another account', 409);
  }

  const verified = await otpStore.verify(phone, code);
  if (verified?.role !== 'CHANGE_PHONE') throw err('Invalid or expired OTP', 400, 'INVALID_OTP');

  try {
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { phone },
      include: USER_INCLUDE,
    });
    await authCache.forgetUser(user.id);
    return updated;
  } catch (e) {
    if (e?.code === 'P2002') throw err('This number is already linked to another account', 409);
    throw e;
  }
}

/**
 * Aadhaar OTP — passenger (Customer) or partner (Driver).
 * OTP is sent by UIDAI to the mobile linked with that Aadhaar, not the Path Mitra account phone.
 * Pending hash + provider reference kept in Redis until verify; DB stores hash + last4 only.
 */
async function assertAadhaarAvailable(hash, { customerId, driverId } = {}) {
  const [takenCustomer, takenDriver] = await Promise.all([
    prisma.customer.findFirst({
      where: {
        aadhaarHash: hash,
        ...(customerId ? { NOT: { id: customerId } } : {}),
      },
      select: { id: true },
    }),
    prisma.driver.findFirst({
      where: {
        aadhaarHash: hash,
        ...(driverId ? { NOT: { id: driverId } } : {}),
      },
      select: { id: true },
    }),
  ]);
  if (takenCustomer || takenDriver) {
    throw err('This Aadhaar is already linked to another account', 409);
  }
}

async function sendAadhaarOtp(user, aadhaarRaw) {
  if (!user.customer && !user.driver) {
    throw err('Profile required', 400);
  }
  const aadhaar = digitsOnly(aadhaarRaw);
  if (!isValidAadhaar(aadhaar)) throw err('Enter a valid 12-digit Aadhaar number');

  const hash = hashAadhaar(aadhaar);
  await assertAadhaarAvailable(hash, {
    customerId: user.customer?.id,
    driverId: user.driver?.id,
  });

  const sent = await aadhaarOtpService.send(user.id, aadhaar);
  const ttl = config.otp.expiryMinutes * 60;
  await redis.setJson(
    aadhaarOtpService.pendingKey(user.id),
    {
      hash,
      last4: last4(aadhaar),
      role: user.driver ? 'DRIVER' : 'CUSTOMER',
      provider: sent.provider,
      referenceId: sent.referenceId,
      mockCodeHash: sent.mockCodeHash || null,
      createdAt: new Date().toISOString(),
    },
    ttl
  );

  return {
    sent: true,
    expiresInMinutes: sent.expiresInMinutes,
  };
}

async function verifyAadhaar(user, aadhaarRaw, code) {
  if (!user.customer && !user.driver) {
    throw err('Profile required', 400);
  }
  if (!code) throw err('OTP is required');
  const aadhaar = digitsOnly(aadhaarRaw);
  if (!isValidAadhaar(aadhaar)) throw err('Enter a valid 12-digit Aadhaar number');

  const pending = await redis.getJson(aadhaarOtpService.pendingKey(user.id));
  const hash = hashAadhaar(aadhaar);
  if (!pending?.hash || pending.hash !== hash) {
    throw err('Aadhaar does not match the number you started verifying. Request a new OTP.');
  }

  await aadhaarOtpService.verify(user.id, pending, code);

  await assertAadhaarAvailable(hash, {
    customerId: user.customer?.id,
    driverId: user.driver?.id,
  });

  const aadhaarData = {
    aadhaarHash: hash,
    aadhaarLast4: last4(aadhaar),
    aadhaarVerifiedAt: new Date(),
  };

  try {
    if (user.driver) {
      await prisma.driver.update({
        where: { id: user.driver.id },
        data: aadhaarData,
      });
    } else {
      await prisma.customer.update({
        where: { id: user.customer.id },
        data: aadhaarData,
      });
    }
  } catch (e) {
    if (e?.code === 'P2002') throw err('This Aadhaar is already linked to another account', 409);
    throw e;
  }

  await redis.del(aadhaarOtpService.pendingKey(user.id));
  await authCache.forgetUser(user.id);

  return prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
}

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

function formatPan(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 10);
}

/**
 * Partner PAN — government verification, then store panNumber + panVerifiedAt.
 * Path Mitra SMS OTP is not used as proof of PAN ownership.
 */
async function verifyPanGov(user, panRaw, nameRaw) {
  if (!user.driver) throw err('Partner profile required', 400);
  const pan = formatPan(panRaw);
  if (!PAN_RE.test(pan)) throw err('Enter a valid PAN (e.g. ABCDE1234F)');
  const name = String(nameRaw || '').trim();
  if (!name) throw err('Enter the name on your PAN card', 400);

  const taken = await prisma.driver.findFirst({
    where: { panNumber: pan, NOT: { id: user.driver.id } },
    select: { id: true },
  });
  if (taken) throw err('This PAN is already linked to another partner', 409);

  await panVerifyService.verify(pan, name);

  try {
    await prisma.driver.update({
      where: { id: user.driver.id },
      data: {
        panNumber: pan,
        panVerifiedAt: new Date(),
      },
    });
  } catch (e) {
    if (e?.code === 'P2002') throw err('This PAN is already linked to another partner', 409);
    throw e;
  }

  await authCache.forgetUser(user.id);
  return prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
}

/**
 * Legacy PAN OTP — still checks the PAN against the government record first,
 * then sends Path Mitra SMS for older app builds.
 */
async function sendPanOtp(user, panRaw) {
  if (!user.driver) throw err('Partner profile required', 400);
  const pan = formatPan(panRaw);
  if (!PAN_RE.test(pan)) throw err('Enter a valid PAN (e.g. ABCDE1234F)');

  const taken = await prisma.driver.findFirst({
    where: { panNumber: pan, NOT: { id: user.driver.id } },
    select: { id: true },
  });
  if (taken) throw err('This PAN is already linked to another partner', 409);

  await panVerifyService.verify(pan);

  const phone = normalizePhone(user.phone);
  if (!phone) throw err('Mobile number missing on account', 400);

  const ttl = config.otp.expiryMinutes * 60;
  await redis.setJson(
    `pan:pending:${user.id}`,
    { pan, createdAt: new Date().toISOString() },
    ttl
  );

  return otpStore.saveAndSend(phone, 'PAN_VERIFY');
}

async function verifyPan(user, panRaw, code) {
  if (!user.driver) throw err('Partner profile required', 400);
  if (!code) throw err('OTP is required');
  const pan = formatPan(panRaw);
  if (!PAN_RE.test(pan)) throw err('Enter a valid PAN (e.g. ABCDE1234F)');

  const phone = normalizePhone(user.phone);
  if (!phone) throw err('Mobile number missing on account', 400);

  const verified = await otpStore.verify(phone, code);
  if (verified?.role !== 'PAN_VERIFY') throw err('Invalid or expired OTP', 400, 'INVALID_OTP');

  const pending = await redis.getJson(`pan:pending:${user.id}`);
  if (!pending?.pan || pending.pan !== pan) {
    throw err('PAN does not match the number you started verifying. Request a new OTP.');
  }

  const taken = await prisma.driver.findFirst({
    where: { panNumber: pan, NOT: { id: user.driver.id } },
    select: { id: true },
  });
  if (taken) throw err('This PAN is already linked to another partner', 409);

  try {
    await prisma.driver.update({
      where: { id: user.driver.id },
      data: {
        panNumber: pan,
        panVerifiedAt: new Date(),
      },
    });
  } catch (e) {
    if (e?.code === 'P2002') throw err('This PAN is already linked to another partner', 409);
    throw e;
  }

  await redis.del(`pan:pending:${user.id}`);
  await authCache.forgetUser(user.id);

  return prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
}

/**
 * Verify a Google ID token (from the in-app account picker) and start a passenger session.
 * New accounts are created with email/name/googleId; mobile can be linked later on profile.
 */
async function verifyGoogleIdToken(idToken) {
  if (!idToken) throw err('Google sign-in token is required');
  const allowed = config.googleAuth?.clientIds || [];
  if (!allowed.length) {
    throw err('Google sign-in is not configured on the server', 503);
  }

  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`;
  const res = await fetch(url);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload.error || payload.error_description) {
    throw err('Google sign-in failed. Try again.', 401);
  }

  const aud = String(payload.aud || '');
  if (!allowed.includes(aud)) {
    throw err('Google sign-in client is not allowed', 401);
  }
  if (String(payload.email_verified) !== 'true' && payload.email_verified !== true) {
    throw err('Verify your Google email, then try again.', 401);
  }

  const googleId = String(payload.sub || '').trim();
  const email = String(payload.email || '')
    .trim()
    .toLowerCase();
  if (!googleId || !email) throw err('Google account is missing email', 400);

  return {
    googleId,
    email,
    name: String(payload.name || '').trim() || null,
    picture: String(payload.picture || '').trim() || null,
  };
}

async function loginWithGoogle(idToken, device = {}, io = null, extras = {}) {
  const profile = await verifyGoogleIdToken(idToken);
  const role = 'CUSTOMER';

  let user = await prisma.user.findFirst({
    where: { googleId: profile.googleId },
    include: USER_INCLUDE,
  });

  if (user && !user.isActive) throw err('This account has been suspended. Contact support.', 403);

  if (!user) {
    const emailTaken = await prisma.user.findFirst({
      where: { email: profile.email },
      select: { id: true },
    });
    if (emailTaken) {
      throw err('This Google email is already on another account. Sign in with your mobile number.', 409, 'EMAIL_IN_USE');
    }
    user = await prisma.user.create({
      data: {
        googleId: profile.googleId,
        email: profile.email,
        name: profile.name,
        role,
        wallet: { create: { balance: 0 } },
        customer: { create: {} },
      },
      include: USER_INCLUDE,
    });
  } else {
    const patch = {};
    if (!user.email) patch.email = profile.email;
    if (!user.name && profile.name) patch.name = profile.name;
    if (Object.keys(patch).length) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: patch,
        include: USER_INCLUDE,
      });
    }
    if (!user.customer) await prisma.customer.create({ data: { userId: user.id } });
    if (!user.wallet) await prisma.wallet.create({ data: { userId: user.id, balance: 0 } });
    user = await prisma.user.findUnique({ where: { id: user.id }, include: USER_INCLUDE });
  }

  await authCache.forgetUser(user.id);

  try {
    const referralService = require('./referralService');
    await referralService.ensureReferralCode(user.id);
    if (extras.referralCode) {
      await referralService.claimOnSignup(user.id, extras.referralCode);
    }
  } catch {
    /* non-blocking */
  }

  const tokens = await deviceSessionService.start(user, role, device, io);
  return { ...tokens, user, fromGoogle: true };
}

module.exports = {
  sendOtp,
  verifyOtp,
  loginWithGoogle,
  adminLogin,
  appRole,
  withPermissions,
  sendChangePhoneOtp,
  verifyChangePhone,
  sendAadhaarOtp,
  verifyAadhaar,
  sendPanOtp,
  verifyPan,
  verifyPanGov,
};
