const prisma = require('../config/db');
const config = require('../config');
const { signToken } = require('../utils/jwt');
const otpStore = require('./otpStore');
const auditService = require('./auditService');
const authCache = require('./authCache');
const deviceSessionService = require('./deviceSessionService');
const permissions = require('../lib/permissions');
const { normalizePhone } = require('../utils/phone');

const APP_ROLES = ['CUSTOMER', 'DRIVER'];
const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'];
const USER_INCLUDE = { customer: true, driver: true, admin: true, wallet: true };

const err = (message, status = 400) => Object.assign(new Error(message), { status });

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
    if (!allowed) return { sent: true };
    return otpStore.saveAndSend(phone, 'ADMIN');
  }
  return otpStore.saveAndSend(phone, appRole(role));
}

/**
 * Customer / partner app login. Never creates or grants admin access.
 * Returns a short access token plus a refresh token bound to this device.
 */
async function verifyOtp(phone, code, requestedRole = 'CUSTOMER', device = {}, io = null, extras = {}) {
  const role = appRole(requestedRole);
  await otpStore.verify(phone, code);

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

  if (role === 'CUSTOMER') {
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
  return { ...tokens, user };
}

/**
 * Admin panel login: existing admins only (or ADMIN_BOOTSTRAP_PHONES for the first owner).
 * Each login is an AdminSession; its id travels in the token so it can be signed out remotely.
 */
async function adminLogin(phone, code, { ip, userAgent } = {}) {
  await otpStore.verify(phone, code);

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
  const token = signToken({ sub: user.id, role: user.role, sid: session.id });
  return { token, user: withPermissions(user) };
}

/** Admin user payload with effective permissions (what the panel uses to show/hide pages) */
function withPermissions(user) {
  return { ...user, permissions: permissions.permissionsOf(user), isOwner: permissions.isOwner(user) };
}

module.exports = { sendOtp, verifyOtp, adminLogin, appRole, withPermissions };
