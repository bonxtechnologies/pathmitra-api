/**
 * Permission-gated admin actions. Whoever holds the action's permission executes it immediately.
 * Staff roles (KYC, Support, Accountant, …) are the control — no second-admin queue.
 * Legacy decide/list helpers remain for any old PENDING rows in the DB.
 */
const prisma = require('../config/db');
const auditService = require('./auditService');
const permissions = require('../lib/permissions');
const { ACTIONS } = require('./adminActions');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

function actorFrom(req, meta) {
  return { user: req.user, ip: req.ip, headers: req.headers, meta };
}

/**
 * Runs the action now when the caller has permission.
 * Resolves { executed: true, result }.
 */
async function run(req, action, payload, { reason } = {}) {
  const def = ACTIONS[action];
  if (!def) throw bad(`Unknown action ${action}`, 500);
  if (!req.can(def.permission)) throw bad('You do not have permission to do this. Ask the owner to grant it.', 403);
  const result = await def.run(payload, actorFrom(req));
  if (reason) {
    await auditService.record(req, {
      action: `ACTION_${action}`,
      entity: action,
      meta: { summary: def.summary?.(payload) },
      reason,
    }).catch(() => {});
  }
  return { executed: true, result };
}

function canDecide(user, approval) {
  if (approval.requestedBy === user.id) return false;
  if (permissions.isOwner(user)) return true;
  return permissions.can(user, 'approvals.decide') && permissions.can(user, approval.permission);
}

async function decide(req, id, { approve, note }) {
  const approval = await prisma.approvalRequest.findUnique({ where: { id } });
  if (!approval) throw bad('Request not found', 404);
  if (approval.status !== 'PENDING') throw bad('This request was already decided', 409);
  if (approval.requestedBy === req.user.id) throw bad('Someone else has to approve your request', 403);
  if (!canDecide(req.user, approval)) throw bad('You cannot approve this kind of request', 403);

  // Claim it first so two approvers cannot both execute it
  const claimed = await prisma.approvalRequest.updateMany({
    where: { id, status: 'PENDING' },
    data: { status: approve ? 'EXECUTED' : 'REJECTED', decidedBy: req.user.id, decidedAt: new Date(), decisionNote: note || null },
  });
  if (!claimed.count) throw bad('This request was already decided', 409);

  if (!approve) {
    await auditService.record(req, { action: 'APPROVAL_REJECTED', entity: 'ApprovalRequest', entityId: id, meta: { for: approval.action }, reason: note });
    return prisma.approvalRequest.findUnique({ where: { id } });
  }

  const def = ACTIONS[approval.action];
  try {
    if (!def) throw new Error('This kind of request is no longer allowed');
    const result = await def.run(approval.payload, actorFrom(req, { approvalId: id, requestedBy: approval.requestedBy }));
    await auditService.record(req, { action: 'APPROVAL_APPROVED', entity: 'ApprovalRequest', entityId: id, meta: { for: approval.action }, reason: note });
    return prisma.approvalRequest.update({
      where: { id },
      data: { result: result ? JSON.parse(JSON.stringify(result)) : null },
    });
  } catch (e) {
    await auditService.record(req, { action: 'APPROVAL_FAILED', entity: 'ApprovalRequest', entityId: id, meta: { for: approval.action, error: e.message } });
    return prisma.approvalRequest.update({ where: { id }, data: { status: 'FAILED', error: e.message.slice(0, 500) } });
  }
}

async function cancel(req, id) {
  const approval = await prisma.approvalRequest.findUnique({ where: { id } });
  if (!approval) throw bad('Request not found', 404);
  if (approval.requestedBy !== req.user.id && !permissions.isOwner(req.user)) throw bad('Only the requester can withdraw this', 403);
  const done = await prisma.approvalRequest.updateMany({
    where: { id, status: 'PENDING' },
    data: { status: 'CANCELLED', decidedBy: req.user.id, decidedAt: new Date() },
  });
  if (!done.count) throw bad('This request was already decided', 409);
  await auditService.record(req, { action: 'APPROVAL_CANCELLED', entity: 'ApprovalRequest', entityId: id, meta: { for: approval.action } });
  return { cancelled: true };
}

async function list(req, { status } = {}) {
  const rows = await prisma.approvalRequest.findMany({
    where: status ? { status } : {},
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const ids = [...new Set(rows.flatMap((r) => [r.requestedBy, r.decidedBy]).filter(Boolean))];
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true } });
  const byId = Object.fromEntries(users.map((u) => [u.id, u]));
  return rows.map((r) => ({
    ...r,
    requester: byId[r.requestedBy] || null,
    decider: r.decidedBy ? byId[r.decidedBy] || null : null,
    canDecide: r.status === 'PENDING' && canDecide(req.user, r),
    mine: r.requestedBy === req.user.id,
  }));
}

/** Express helper: 200 with result, or 202 when queued for approval */
function respond(res, outcome, doneMessage) {
  if (outcome.pending) {
    return res.status(202).json({
      success: true,
      message: 'Sent for approval. Another admin must approve this before it takes effect.',
      data: { pendingApproval: true, approvalId: outcome.approval.id },
    });
  }
  return res.json({ success: true, message: doneMessage, data: outcome.result });
}

module.exports = { run, decide, cancel, list, respond };
