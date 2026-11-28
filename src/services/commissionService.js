const prisma = require('../config/db');

/** actor: Express req or { userId, role } of the admin */
async function updateCommission(categoryId, rawPct, actor, reason) {
  const adminId = typeof actor === 'string' ? actor : actor?.user?.id || actor?.userId;
  const newPct = Number(rawPct);
  if (rawPct === '' || rawPct == null || !Number.isFinite(newPct) || newPct < 0 || newPct > 50) {
    throw Object.assign(new Error('Commission must be a number between 0 and 50'), { status: 400 });
  }
  const category = await prisma.vehicleCategory.findUnique({ where: { id: categoryId } });
  if (!category) throw Object.assign(new Error('Category not found'), { status: 404 });

  const updated = await prisma.vehicleCategory.update({
    where: { id: categoryId },
    data: { commissionPct: newPct },
  });

  await prisma.commissionAudit.create({
    data: {
      categoryId,
      oldPct: category.commissionPct,
      newPct,
      changedBy: adminId,
      reason,
    },
  });

  await require('./auditService').record(typeof actor === 'string' ? { userId: actor } : actor, {
    action: 'COMMISSION_UPDATE',
    entity: 'VehicleCategory',
    entityId: categoryId,
    before: { commissionPct: category.commissionPct },
    after: { commissionPct: newPct },
    meta: { category: category.name },
    reason,
  });

  return updated;
}

module.exports = { updateCommission };
