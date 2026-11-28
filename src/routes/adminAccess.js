/** Admin users, sessions and approvals. Mounted inside routes/admin.js (already authenticated). */
const express = require('express');
const prisma = require('../config/db');
const { success, fail } = require('../utils/response');
const auditService = require('../services/auditService');
const approvalService = require('../services/approvalService');
const authCache = require('../services/authCache');
const permissions = require('../lib/permissions');
const { requirePermission: need } = require('../middleware/auth');

const router = express.Router();

// ---------- Admin users ----------

router.get('/admins', need('admins.manage'), async (req, res, next) => {
  try {
    const admins = await prisma.user.findMany({
      where: { role: { in: permissions.ADMIN_ROLES } },
      select: {
        id: true, name: true, phone: true, email: true, role: true, isActive: true, createdAt: true,
        admin: { select: { permissions: true, regions: true } },
        adminSessions: {
          where: { revokedAt: null },
          orderBy: { lastSeenAt: 'desc' },
          select: { id: true, lastSeenAt: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return success(
      res,
      admins.map(({ admin, adminSessions, ...u }) => ({
        ...u,
        isOwner: u.role === permissions.OWNER_ROLE,
        permissions: u.role === permissions.OWNER_ROLE ? permissions.ALL : permissions.clean(admin?.permissions),
        regions: admin?.regions || [],
        activeSessions: adminSessions.length,
        lastSeenAt: adminSessions[0]?.lastSeenAt || null,
      }))
    );
  } catch (e) {
    next(e);
  }
});

router.post('/admins', need('admins.manage'), async (req, res, next) => {
  try {
    const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
    const name = String(req.body?.name || '').trim().slice(0, 80) || null;
    const owner = req.body?.owner === true;
    const perms = permissions.clean(req.body?.permissions);
    if (!/^[6-9]\d{9}$/.test(phone)) return fail(res, 'Enter a valid 10-digit mobile number');
    if (!owner && !perms.length) return fail(res, 'Tick at least one permission');
    if (owner && !permissions.isOwner(req.user)) return fail(res, 'Only an owner can add another owner', 403);
    const outcome = await approvalService.run(req, 'ADMIN_GRANT', { phone, name, owner, permissions: perms }, { reason: req.body?.reason });
    return approvalService.respond(res, outcome, 'Admin access granted');
  } catch (e) {
    next(e);
  }
});

router.patch('/admins/:id', need('admins.manage'), async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) return fail(res, 'You cannot change your own admin access');
    const target = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, name: true, phone: true, role: true } });
    if (!target || !permissions.ADMIN_ROLES.includes(target.role)) return fail(res, 'Admin not found', 404);
    const payload = { id: target.id, label: target.name || target.phone };
    if (req.body?.revoke) payload.revoke = true;
    else {
      if (typeof req.body?.owner === 'boolean') payload.owner = req.body.owner;
      if (Array.isArray(req.body?.permissions)) payload.permissions = permissions.clean(req.body.permissions);
      if (payload.owner === undefined && !payload.permissions) return fail(res, 'Nothing to change');
    }
    const outcome = await approvalService.run(req, 'ADMIN_UPDATE', payload, { reason: req.body?.reason });
    return approvalService.respond(res, outcome, 'Admin updated');
  } catch (e) {
    next(e);
  }
});

// ---------- Sessions ----------

/** My sessions, or everyone's for admins.manage */
router.get('/sessions', async (req, res, next) => {
  try {
    const all = req.can('admins.manage') && req.query.all === 'true';
    const rows = await prisma.adminSession.findMany({
      where: { revokedAt: null, ...(all ? {} : { userId: req.user.id }) },
      orderBy: { lastSeenAt: 'desc' },
      take: 200,
      include: { user: { select: { id: true, name: true, phone: true, role: true } } },
    });
    return success(res, rows.map((s) => ({ ...s, current: s.id === req.adminSession.id })));
  } catch (e) {
    next(e);
  }
});

router.post('/sessions/:id/revoke', async (req, res, next) => {
  try {
    const session = await prisma.adminSession.findUnique({ where: { id: req.params.id }, include: { user: { select: { role: true } } } });
    if (!session || session.revokedAt) return fail(res, 'Session not found', 404);
    const own = session.userId === req.user.id;
    if (!own) {
      if (!req.can('admins.manage')) return fail(res, 'You can only sign out your own devices', 403);
      if (session.user.role === permissions.OWNER_ROLE && !permissions.isOwner(req.user)) {
        return fail(res, 'Only an owner can sign out an owner', 403);
      }
    }
    await prisma.adminSession.update({ where: { id: session.id }, data: { revokedAt: new Date(), revokedBy: req.user.id } });
    await authCache.forgetSession(session.id);
    await auditService.record(req, { action: 'ADMIN_SESSION_REVOKE', entity: 'AdminSession', entityId: session.id, meta: { userId: session.userId } });
    return success(res, { revoked: true }, 'Signed out');
  } catch (e) {
    next(e);
  }
});

// ---------- Approvals ----------

router.get('/approvals', async (req, res, next) => {
  try {
    const status = ['PENDING', 'EXECUTED', 'REJECTED', 'FAILED', 'CANCELLED'].includes(req.query.status) ? req.query.status : undefined;
    const rows = await approvalService.list(req, { status });
    const visible = permissions.isOwner(req.user) ? rows : rows.filter((r) => r.mine || r.canDecide || r.decidedBy === req.user.id);
    return success(res, visible);
  } catch (e) {
    next(e);
  }
});

router.post('/approvals/:id/approve', async (req, res, next) => {
  try {
    const out = await approvalService.decide(req, req.params.id, { approve: true, note: req.body?.note });
    return success(res, out, out.status === 'FAILED' ? `Approved, but it failed: ${out.error}` : 'Approved and applied');
  } catch (e) {
    next(e);
  }
});

router.post('/approvals/:id/reject', async (req, res, next) => {
  try {
    return success(res, await approvalService.decide(req, req.params.id, { approve: false, note: req.body?.note }), 'Rejected');
  } catch (e) {
    next(e);
  }
});

router.post('/approvals/:id/cancel', async (req, res, next) => {
  try {
    return success(res, await approvalService.cancel(req, req.params.id), 'Request withdrawn');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
