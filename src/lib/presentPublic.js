/**
 * Scrub tombstone / internal identifiers before JSON leaves the API.
 * Never expose deleted-{uuid} phones or "Deleted user" + raw backend ids to clients.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELETED_PHONE_RE = /^deleted-/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function isDeletedPhone(value) {
  return typeof value === 'string' && DELETED_PHONE_RE.test(value.trim());
}

function isDeletedUser(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.name === 'Deleted user') return true;
  if (isDeletedPhone(obj.phone)) return true;
  return false;
}

function deletedDisplayName(obj) {
  const role = String(obj?.role || '').toUpperCase();
  if (role === 'DRIVER') return 'Former partner';
  if (role === 'CUSTOMER') return 'Former passenger';
  return 'Deleted account';
}

/** Phone fields that must never leak tombstone / UUID placeholders */
const PHONE_KEYS = new Set([
  'phone',
  'receiverPhone',
  'driverPhone',
  'customerPhone',
  'mobile',
  'whatsappNumber',
]);

/**
 * Deep-clone scrub for API payloads.
 * - deleted-* phones → null
 * - Deleted user rows → friendly name, no phone/email/avatar
 * - Does not strip real entity `id` fields (clients need them for API calls)
 */
function scrubPublicPayload(value, depth = 0) {
  if (depth > 14 || value == null) return value;
  if (Array.isArray(value)) return value.map((v) => scrubPublicPayload(v, depth + 1));
  if (value instanceof Date || typeof value !== 'object') return value;

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (PHONE_KEYS.has(k) && typeof v === 'string' && (isDeletedPhone(v) || isUuid(v))) {
      out[k] = null;
      continue;
    }
    out[k] = scrubPublicPayload(v, depth + 1);
  }

  if (isDeletedUser(out)) {
    out.name = deletedDisplayName(out);
    out.phone = null;
    if ('email' in out) out.email = null;
    if ('avatarUrl' in out) out.avatarUrl = null;
  }

  return out;
}

module.exports = {
  isUuid,
  isDeletedPhone,
  isDeletedUser,
  deletedDisplayName,
  scrubPublicPayload,
};
