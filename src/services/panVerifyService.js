/**
 * Government PAN verification via Surepass / Income Tax records.
 * PAN has no UIDAI-style OTP. Path Mitra SMS is not proof that the PAN is real.
 *
 * Live: POST /api/v1/pan/pan with id_number (+ optional name match).
 * Dev / demo without token: mock VALID for a well-formed PAN.
 * Production without token: fail closed.
 *
 * Store only panNumber + panVerifiedAt. Provider payloads are discarded.
 */
const config = require('../config');
const breaker = require('../lib/breaker');
const { appError } = require('../lib/i18n');

const isLive = () => Boolean(config.aadhaarKyc.token);

function surepassUrl(path) {
  const base = String(config.aadhaarKyc.baseUrl || 'https://kyc-api.surepass.io').replace(/\/$/, '');
  if (base.endsWith('/api/v1')) return `${base}${path}`;
  return `${base}/api/v1${path}`;
}

function kycUnavailable() {
  return appError('PAN_KYC_UNAVAILABLE', 503, null, 'PAN verification is unavailable right now');
}

function normalizeName(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function namesMatch(entered, registered) {
  const a = normalizeName(entered);
  const b = normalizeName(registered);
  if (!a || !b) return false;
  if (a === b) return true;
  const aParts = a.split(' ');
  const bParts = b.split(' ');
  const [short, long] = aParts.length <= bParts.length ? [aParts, bParts] : [bParts, aParts];
  return short.every((part) => long.includes(part));
}

function isIndividualPan(pan, category) {
  const kind = String(category || '').toLowerCase();
  if (kind && !['person', 'individual', 'p'].includes(kind)) return false;
  return String(pan || '')[3] === 'P';
}

async function surepassPost(path, body) {
  let res;
  try {
    res = await breaker.fetch(
      'pan-kyc',
      surepassUrl(path),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.aadhaarKyc.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      },
      12000
    );
  } catch {
    throw kycUnavailable();
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { res, json };
}

function mapFailure(res, json) {
  const msg = String(json?.message || json?.data?.message || '').toLowerCase();
  if (res.status === 429) return appError('RATE_LIMITED', 429, null, 'Too many requests. Please slow down.');
  if (res.status === 401 || res.status === 403 || res.status >= 500) return kycUnavailable();
  if (/invalid|not found|does not exist|inactive/.test(msg) || res.status === 400 || res.status === 422) {
    return appError('PAN_INVALID', 400, null, 'This PAN could not be verified');
  }
  return kycUnavailable();
}

async function lookupLive(pan) {
  const { res, json } = await surepassPost('/pan/pan', { id_number: pan });
  const data = json?.data || {};
  const ok = res.ok && json?.success !== false && (data.full_name || data.name || data.pan_number || data.valid);
  if (!ok) throw mapFailure(res, json);
  const status = String(data.status || data.pan_status || 'VALID').toUpperCase();
  if (data.valid === false || (status && !['VALID', 'ACTIVE', 'EXISTING AND VALID'].includes(status))) {
    throw appError('PAN_INVALID', 400, null, 'This PAN could not be verified');
  }
  return {
    fullName: data.full_name || data.name || '',
    category: data.category || data.pan_type || '',
  };
}

/**
 * @param {string} pan
 * @param {string} [name] Name as printed on PAN. Required for partner registration verify.
 */
async function verify(pan, name) {
  if (isLive()) {
    const live = await lookupLive(pan);
    if (!isIndividualPan(pan, live.category)) {
      throw appError('PAN_NOT_INDIVIDUAL', 400, null, 'Enter an individual PAN');
    }
    if (name && live.fullName && !namesMatch(name, live.fullName)) {
      throw appError('PAN_NAME_MISMATCH', 400, null, 'Name does not match this PAN');
    }
    return { verified: true, provider: 'surepass' };
  }

  if (config.isProd) throw kycUnavailable();
  if (!isIndividualPan(pan, 'person')) {
    throw appError('PAN_NOT_INDIVIDUAL', 400, null, 'Enter an individual PAN');
  }
  return { verified: true, provider: 'mock' };
}

module.exports = { verify, namesMatch, isLive };
