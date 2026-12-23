const { isDeletedPhone, isUuid } = require('./presentPublic');

const PHONE_KEYS = new Set(['phone', 'receiverPhone', 'driverPhone', 'customerPhone']);

function maskPhone(value) {
  const s = String(value || '');
  if (isDeletedPhone(s) || isUuid(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 6) return s;
  return `${digits.slice(0, 2)}${'X'.repeat(digits.length - 4)}${digits.slice(-2)}`;
}

/** Copy of `value` with every phone-like field masked (Dates kept as-is) */
function maskDeep(value, depth = 0) {
  if (depth > 12 || value == null) return value;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1));
  if (value instanceof Date || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = PHONE_KEYS.has(k) && typeof v === 'string' ? maskPhone(v) : maskDeep(v, depth + 1);
  }
  return out;
}

/** Express middleware: mask phones in JSON responses unless the admin may see contacts */
function maskContactsUnlessAllowed(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => json(req.can?.('contacts.view') ? body : maskDeep(body));
  next();
}

module.exports = { maskPhone, maskDeep, maskContactsUnlessAllowed };
