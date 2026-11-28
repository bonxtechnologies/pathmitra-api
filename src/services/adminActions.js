/**
 * Privileged admin actions. Callers must hold the listed permission; approvalService runs them
 * immediately (role-based access). `actor` = { user, ip, headers } (Express req) or synthetic.
 */
const prisma = require('../config/db');
const cacheService = require('./cacheService');
const commissionService = require('./commissionService');
const withdrawalService = require('./withdrawalService');
const auditService = require('./auditService');
const settingsService = require('./settingsService');
const authCache = require('./authCache');
const rideMoneyService = require('./rideMoneyService');
const { validateSetting } = require('../lib/settingsValidation');
const permissions = require('../lib/permissions');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

const PUBLIC_USER = { id: true, name: true, phone: true, email: true, role: true, isActive: true };
const FARE_FIELDS = ['minFare', 'perKmRate', 'waitFreeMin', 'waitPerMin', 'outstationSlabs', 'parcelMinFare', 'parcelPerKm'];
/** brand + announcement reach every website visitor and app user, so a second admin checks them too */
const SETTINGS_NEEDING_APPROVAL = ['fees', 'partner_dues', 'routeTrips', 'approvals', 'safety', 'retention', 'brand', 'announcement'];

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, obj[k]]));
}

async function ownerCount() {
  return prisma.user.count({ where: { role: permissions.OWNER_ROLE, isActive: true } });
}

/** A non-owner can only hand out permissions they hold themselves */
function assertCanGrant(actor, perms, owner) {
  if (permissions.isOwner(actor.user)) return;
  if (owner) throw bad('Only an owner can make someone an owner', 403);
  const mine = permissions.permissionsOf(actor.user);
  const extra = perms.filter((p) => !mine.includes(p));
  if (extra.length) throw bad(`You cannot grant permissions you do not have: ${extra.join(', ')}`, 403);
}

const ACTIONS = {
  CATEGORY_CREATE: {
    permission: 'pricing.edit',
    needsApproval: () => true,
    summary: (p) => `Create category ${p.data?.name || ''}`.trim(),
    async run({ data }, actor) {
      const cat = await prisma.vehicleCategory.create({ data });
      await cacheService.invalidateCategories();
      await auditService.record(actor, { action: 'CATEGORY_CREATE', entity: 'VehicleCategory', entityId: cat.id, after: data, meta: actor.meta });
      return cat;
    },
  },

  CATEGORY_UPDATE: {
    permission: 'pricing.edit',
    needsApproval: (p) => FARE_FIELDS.some((k) => p.data?.[k] !== undefined),
    summary: (p) => `Update category ${p.name || p.id}: ${Object.keys(p.data || {}).join(', ')}`,
    async run({ id, data }, actor) {
      const before = await prisma.vehicleCategory.findUnique({ where: { id } });
      if (!before) throw bad('Category not found', 404);
      const cat = await prisma.vehicleCategory.update({ where: { id }, data });
      await cacheService.invalidateCategories();
      const d = auditService.diff(pick(before, Object.keys(data)), data);
      await auditService.record(actor, { action: 'CATEGORY_UPDATE', entity: 'VehicleCategory', entityId: id, ...d, meta: { name: before.name, ...actor.meta } });
      return cat;
    },
  },

  COMMISSION_UPDATE: {
    permission: 'pricing.edit',
    needsApproval: () => true,
    summary: (p) => `Commission for ${p.name || p.id} → ${p.commissionPct}%`,
    async run({ id, commissionPct, reason }, actor) {
      const cat = await commissionService.updateCommission(id, commissionPct, actor, reason);
      await cacheService.invalidateCategories();
      return cat;
    },
  },

  WITHDRAWAL_PAID: {
    permission: 'payouts.approve',
    async needsApproval(p) {
      const { payoutThreshold } = await settingsService.get('approvals');
      return Number(p.amount) > Number(payoutThreshold);
    },
    summary: (p) => `Mark withdrawal ₹${p.amount} paid (UTR ${p.payoutRef})`,
    run({ id, payoutRef, adminNotes }, actor) {
      return withdrawalService.markPaid(id, { payoutRef, adminNotes }, actor.user.id, actor);
    },
  },

  /** Money goes back only for a real ride, capped and once — never a typed-in balance change */
  RIDE_REFUND: {
    permission: 'rides.refund',
    needsApproval: () => true,
    summary: (p) => `Refund ₹${p.amount} for ride ${p.label || p.rideId}${p.chargePartner ? ' (recovered from partner)' : ''}`,
    async run({ rideId, amount, reason, chargePartner }, actor) {
      const out = await rideMoneyService.refundRide(rideId, { amount, reason, chargePartner: Boolean(chargePartner) }, actor.user.id);
      await auditService.record(actor, {
        action: 'RIDE_REFUND',
        entity: 'Ride',
        entityId: rideId,
        after: out,
        meta: actor.meta,
        reason,
      });
      return out;
    },
  },

  RIDE_COMMISSION_WAIVE: {
    permission: 'rides.refund',
    needsApproval: () => true,
    summary: (p) => `Waive ₹${p.amount} commission on ride ${p.label || p.rideId}`,
    async run({ rideId, reason }, actor) {
      const out = await rideMoneyService.waiveCommission(rideId, { reason }, actor.user.id);
      await auditService.record(actor, {
        action: 'RIDE_COMMISSION_WAIVE',
        entity: 'Ride',
        entityId: rideId,
        after: out,
        meta: actor.meta,
        reason,
      });
      return out;
    },
  },

  SETTING_UPDATE: {
    permission: 'settings.edit',
    needsApproval: (p) => SETTINGS_NEEDING_APPROVAL.includes(p.key),
    summary: (p) => `Change setting “${p.key}”`,
    async run({ key, value }, actor) {
      validateSetting(key, value);
      const before = await prisma.systemSetting.findUnique({ where: { key } });
      const setting = await prisma.systemSetting.upsert({
        where: { key },
        create: { key, value, updatedBy: actor.user.id },
        update: { value, updatedBy: actor.user.id },
      });
      await settingsService.invalidate(key);
      const d = before?.value && typeof before.value === 'object' && typeof value === 'object'
        ? auditService.diff(before.value, value)
        : { before: before?.value ?? null, after: value };
      await auditService.record(actor, { action: 'SETTING_UPDATE', entity: 'SystemSetting', entityId: key, ...d, meta: actor.meta });
      return setting;
    },
  },

  ADMIN_GRANT: {
    permission: 'admins.manage',
    needsApproval: () => true,
    summary: (p) => `Give admin access to ${p.name || p.phone}${p.owner ? ' as Owner' : ` (${p.permissions.length} permissions)`}`,
    async run({ phone, name, owner, permissions: perms }, actor) {
      assertCanGrant(actor, perms, owner);
      const role = owner ? 'SUPER_ADMIN' : 'ADMIN';
      const existing = await prisma.user.findUnique({ where: { phone }, include: { admin: true } });
      if (existing && permissions.ADMIN_ROLES.includes(existing.role)) throw bad('This number is already an admin', 409);
      const user = existing
        ? await prisma.user.update({ where: { id: existing.id }, data: { role, isActive: true, ...(name && { name }) }, select: PUBLIC_USER })
        : await prisma.user.create({ data: { phone, name, role, wallet: { create: { balance: 0 } } }, select: PUBLIC_USER });
      await prisma.adminUser.upsert({
        where: { userId: user.id },
        create: { userId: user.id, permissions: owner ? [] : perms },
        update: { permissions: owner ? [] : perms },
      });
      await authCache.forgetUser(user.id);
      await auditService.record(actor, {
        action: 'ADMIN_GRANT',
        entity: 'User',
        entityId: user.id,
        before: { role: existing?.role || null },
        after: { role, permissions: owner ? ['ALL'] : perms },
        meta: { phone, ...actor.meta },
      });
      return user;
    },
  },

  ADMIN_UPDATE: {
    permission: 'admins.manage',
    needsApproval: () => true,
    summary: (p) => (p.revoke
      ? `Remove admin access for ${p.label || p.id}`
      : p.owner !== undefined
        ? `${p.owner ? 'Make' : 'Remove'} owner: ${p.label || p.id}`
        : `Change permissions for ${p.label || p.id}`),
    async run({ id, owner, permissions: perms, revoke }, actor) {
      if (id === actor.user.id) throw bad('You cannot change your own admin access', 400);
      const target = await prisma.user.findUnique({ where: { id }, include: { admin: true, driver: true } });
      if (!target || !permissions.ADMIN_ROLES.includes(target.role)) throw bad('Admin not found', 404);
      const targetIsOwner = permissions.isOwner(target);
      if ((targetIsOwner || owner) && !permissions.isOwner(actor.user)) throw bad('Only an owner can change an owner', 403);
      if (targetIsOwner && (revoke || owner === false) && (await ownerCount()) <= 1) {
        throw bad('There must always be at least one owner', 400);
      }
      const before = { role: target.role, permissions: target.admin?.permissions || [] };
      let role = target.role;
      let nextPerms = before.permissions;
      if (revoke) {
        role = target.driver ? 'DRIVER' : 'CUSTOMER';
        nextPerms = [];
      } else {
        if (owner !== undefined) role = owner ? 'SUPER_ADMIN' : 'ADMIN';
        if (perms) {
          assertCanGrant(actor, perms, false);
          nextPerms = perms;
        }
        if (role === 'SUPER_ADMIN') nextPerms = [];
      }
      const user = await prisma.user.update({ where: { id }, data: { role }, select: PUBLIC_USER });
      await prisma.adminUser.upsert({
        where: { userId: id },
        create: { userId: id, permissions: nextPerms },
        update: { permissions: nextPerms },
      });
      if (revoke) {
        await prisma.adminSession.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: actor.user.id } });
      }
      await authCache.forgetUser(id);
      await auditService.record(actor, {
        action: revoke ? 'ADMIN_REVOKE' : 'ADMIN_UPDATE',
        entity: 'User',
        entityId: id,
        before,
        after: { role, permissions: role === 'SUPER_ADMIN' ? ['ALL'] : nextPerms },
        meta: actor.meta,
      });
      return user;
    },
  },
};

module.exports = { ACTIONS, PUBLIC_USER, FARE_FIELDS };
