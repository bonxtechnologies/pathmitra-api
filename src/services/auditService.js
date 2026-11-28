/**
 * Append-only audit trail. Rows are chained: hash = sha256(prevHash + row), written under an
 * advisory lock so the chain stays linear across API instances. The DB trigger added in the
 * 20261019 migration rejects UPDATE/DELETE on "AuditLog".
 */
const crypto = require('crypto');
const prisma = require('../config/db');

const CHAIN_LOCK = 724019;

function canonical(value) {
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

function hashRow(prevHash, row) {
  return crypto
    .createHash('sha256')
    .update(`${prevHash || ''}|${JSON.stringify(canonical(row))}`)
    .digest('hex');
}

/** Plain JSON copy (Dates → ISO) so Prisma Json columns accept it */
function json(value) {
  if (value === undefined || value === null) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Record one entry. `actor` is an Express req (user, ip, user-agent are read from it) or
 * { userId, role, ip, userAgent }. Never throws — a failed write is logged loudly instead.
 */
async function record(actor, { action, entity, entityId = null, before, after, meta, reason } = {}) {
  const user = actor?.user;
  const base = {
    userId: user?.id ?? actor?.userId ?? null,
    role: user?.role ?? actor?.role ?? null,
    action: String(action),
    entity: String(entity || 'System'),
    entityId: entityId == null ? null : String(entityId),
    before: json(before),
    after: json(after),
    meta: json(meta),
    reason: reason ? String(reason).slice(0, 500) : null,
    ip: actor?.ip ?? null,
    userAgent: (actor?.headers?.['user-agent'] ?? actor?.userAgent ?? '').slice(0, 300) || null,
  };
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
      const last = await tx.auditLog.findFirst({
        where: { hash: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { hash: true, createdAt: true },
      });
      // Strictly increasing timestamps keep the chain order unambiguous
      const now = Date.now();
      const createdAt = new Date(last && last.createdAt.getTime() >= now ? last.createdAt.getTime() + 1 : now);
      const prevHash = last?.hash || null;
      const hash = hashRow(prevHash, { ...base, createdAt });
      return tx.auditLog.create({ data: { ...base, createdAt, prevHash, hash } });
    });
  } catch (e) {
    console.error('[audit] FAILED to write audit entry', base.action, base.entity, base.entityId, e.message);
    return null;
  }
}

/** Fields that changed between two plain objects (for compact before/after) */
function diff(before = {}, after = {}) {
  const b = {};
  const a = {};
  for (const key of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const x = canonical(before?.[key]);
    const y = canonical(after?.[key]);
    if (JSON.stringify(x) !== JSON.stringify(y)) {
      b[key] = x;
      a[key] = y;
    }
  }
  return { before: b, after: a };
}

/** Re-computes the chain; returns the first broken row (or null when intact) */
async function verifyChain({ limit = 5000 } = {}) {
  const rows = await prisma.auditLog.findMany({
    where: { hash: { not: null } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  let prev = rows[0]?.prevHash || null;
  for (const r of rows) {
    const { id, hash, prevHash, user, ...rest } = r;
    void id;
    void user;
    const expected = hashRow(prevHash, rest);
    if (prevHash !== prev || expected !== hash) {
      return { ok: false, checked: rows.length, brokenAt: { id: r.id, createdAt: r.createdAt, action: r.action } };
    }
    prev = hash;
  }
  return { ok: true, checked: rows.length };
}

module.exports = { record, diff, verifyChain };
