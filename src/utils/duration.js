/** "15m" / "12h" / "7d" / "90s" / 3600 → seconds */
function toSeconds(value, fallbackSec) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const m = String(value || '').trim().match(/^(\d+)\s*([dhms]?)$/);
  if (!m) return fallbackSec;
  const n = Number(m[1]);
  return { d: 86400, h: 3600, m: 60, s: 1, '': 1 }[m[2]] * n;
}

module.exports = { toSeconds };
