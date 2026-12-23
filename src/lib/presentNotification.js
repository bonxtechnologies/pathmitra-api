/**
 * Inbox presentation for the current passenger locale.
 *
 * Fast path: data.i18nTitleKey / i18nBodyKey / i18nVars → O(1) interpolate.
 * Legacy rows without keys are left as stored; the app matches once and caches keys.
 * Push language is always chosen at send time (Customer.locale) — not here.
 */
const { t, normalizeLocale } = require('./i18n');

function iso(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x.toISOString();
}

function withIsoDates(row) {
  if (!row) return row;
  return {
    ...row,
    createdAt: iso(row.createdAt) || row.createdAt,
    updatedAt: row.updatedAt != null ? iso(row.updatedAt) || row.updatedAt : row.updatedAt,
  };
}

function presentNotification(row, locale) {
  if (!row) return row;
  const base = withIsoDates(row);
  const data = base.data && typeof base.data === 'object' && !Array.isArray(base.data) ? base.data : null;
  if (!data || (!data.i18nTitleKey && !data.i18nBodyKey)) return base;

  const loc = normalizeLocale(locale);
  const vars = data.i18nVars && typeof data.i18nVars === 'object' ? data.i18nVars : {};
  return {
    ...base,
    title: data.i18nTitleKey ? t(loc, data.i18nTitleKey, vars) : base.title,
    body: data.i18nBodyKey ? t(loc, data.i18nBodyKey, vars) : base.body,
  };
}

function presentNotifications(rows, locale) {
  if (!rows || !rows.length) return rows || [];
  const loc = normalizeLocale(locale);
  let any = false;
  const out = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const next = presentNotification(row, loc);
    if (next !== row) any = true;
    out[i] = next;
  }
  return any ? out : rows;
}

module.exports = {
  presentNotification,
  presentNotifications,
};
