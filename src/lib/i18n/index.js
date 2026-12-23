/**
 * API i18n — long-term model:
 * - UI labels / screens → passenger app catalogs
 * - Push / inbox / SMS templates → notify.* keys (Customer.locale)
 * - API errors → stable `code` + client maps code → t(); server message is localized fallback
 *
 * Locale resolution order: Customer.locale → Accept-Language → en
 */
const prisma = require('../../config/db');
const notify = require('./catalogs/notify');
const errors = require('./catalogs/errors');

const SUPPORTED = new Set(['en', 'hi']);

const STRINGS = {
  en: { ...notify.en, ...errors.en },
  hi: { ...notify.hi, ...errors.hi },
};

/** Legacy notifyI18n keys → namespaced keys */
const LEGACY_NOTIFY = {
  'ride.completed.title': 'notify.ride.completed.title',
  'ride.completed.body': 'notify.ride.completed.body',
  'ride.cancelled.title': 'notify.ride.cancelled.title',
  'ride.cancelled.body': 'notify.ride.cancelled.body',
  'ride.cancelled.bodyReason': 'notify.ride.cancelled.bodyReason',
  'ride.cancelledByPassenger.title': 'notify.ride.cancelledByPassenger.title',
  'ride.cancelledByPassenger.body': 'notify.ride.cancelledByPassenger.body',
  'ride.cancelledPartnerFault.title': 'notify.ride.cancelledPartnerFault.title',
  'ride.cancelledPartnerFault.body': 'notify.ride.cancelledPartnerFault.body',
  'ride.nearby.title': 'notify.ride.nearby.title',
  'ride.nearby.body': 'notify.ride.nearby.body',
  'payment.ok.title': 'notify.payment.ok.title',
  'payment.ok.body': 'notify.payment.ok.body',
  'payment.received.title': 'notify.payment.received.title',
  'payment.received.body': 'notify.payment.received.body',
  'wallet.topup.title': 'notify.wallet.topup.title',
  'wallet.topup.body': 'notify.wallet.topup.body',
  'sms.line': 'notify.sms.line',
  'sms.share': 'notify.sms.share',
  'sms.contactFallback': 'notify.sms.contactFallback',
  'place.pickup': 'notify.place.pickup',
};

function normalizeLocale(code) {
  const raw = String(code || '')
    .trim()
    .toLowerCase()
    .slice(0, 12);
  if (!raw) return 'en';
  const base = raw.split(/[-_,]/)[0];
  return SUPPORTED.has(base) ? base : 'en';
}

/** Parse Accept-Language: "hi-IN,hi;q=0.9,en;q=0.8" → hi */
function localeFromAcceptLanguage(header) {
  const raw = String(header || '');
  if (!raw) return 'en';
  const parts = raw.split(',').map((p) => {
    const [tag, ...params] = p.trim().split(';');
    let q = 1;
    for (const param of params) {
      const m = /q\s*=\s*([0-9.]+)/i.exec(param);
      if (m) q = Number(m[1]) || 0;
    }
    return { tag: String(tag || '').trim(), q };
  });
  parts.sort((a, b) => b.q - a.q);
  for (const { tag } of parts) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    if (SUPPORTED.has(base)) return base;
  }
  return 'en';
}

function interpolate(template, vars = {}) {
  return String(template || '').replace(/\{\{(\w+)\}\}/g, (_, k) =>
    vars[k] != null && vars[k] !== '' ? String(vars[k]) : ''
  );
}

function resolveKey(key) {
  return LEGACY_NOTIFY[key] || key;
}

function hasKey(locale, key) {
  const k = resolveKey(key);
  const loc = normalizeLocale(locale);
  return Boolean((STRINGS[loc] && STRINGS[loc][k]) || STRINGS.en[k]);
}

function t(locale, key, vars = {}) {
  const loc = normalizeLocale(locale);
  const k = resolveKey(key);
  const table = STRINGS[loc] || STRINGS.en;
  const template = table[k] || STRINGS.en[k] || key;
  return interpolate(template, vars);
}

/** Load passenger preferred locale (defaults to en). */
async function getUserLocale(userId) {
  if (!userId) return 'en';
  const row = await prisma.customer.findUnique({
    where: { userId },
    select: { locale: true },
  });
  return normalizeLocale(row?.locale);
}

/**
 * Resolve locale for an HTTP request.
 * Prefer authenticated passenger Customer.locale, else Accept-Language.
 */
function localeFromReq(req) {
  const fromUser = req?.user?.customer?.locale;
  if (fromUser) return normalizeLocale(fromUser);
  if (req?.locale) return normalizeLocale(req.locale);
  return localeFromAcceptLanguage(req?.headers?.['accept-language']);
}

/**
 * Throw a coded error. Client maps `code`; message is English fallback (handler may localize).
 * @example throw appError('INSUFFICIENT_BALANCE', 400)
 */
function appError(code, status = 400, vars = null, message) {
  const err = new Error(message || code);
  err.status = status;
  err.code = String(code);
  if (vars && typeof vars === 'object') err.vars = vars;
  return err;
}

module.exports = {
  SUPPORTED,
  STRINGS,
  normalizeLocale,
  localeFromAcceptLanguage,
  localeFromReq,
  getUserLocale,
  t,
  hasKey,
  appError,
};
