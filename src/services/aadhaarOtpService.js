/**
 * UIDAI-linked Aadhaar OTP.
 *
 * Live: Surepass generate-otp / submit-otp. UIDAI sends the code to the mobile
 * linked with that Aadhaar, which may differ from the Path Mitra account phone.
 * Path Mitra SMS OTP is never used for Aadhaar.
 *
 * Dev / demo (no Surepass token, NODE_ENV !== production): local mock that
 * still does not SMS the Path Mitra number. OTP_DEV_MODE returns 123456.
 *
 * We store only hash + last4 after success. Provider eKYC payloads are discarded.
 */
const crypto = require('crypto');
const config = require('../config');
const redis = require('../config/redis');
const breaker = require('../lib/breaker');
const { appError } = require('../lib/i18n');
const { generateOtp } = require('../utils/otp');

const SEND_LIMIT = 5;
const SEND_WINDOW_SEC = 15 * 60;
const VERIFY_MAX_ATTEMPTS = 5;

const isLive = () => Boolean(config.aadhaarKyc.token);

function pendingKey(userId) {
  return `aadhaar:pending:${userId}`;
}

function sendLimitKey(userId) {
  return `aadhaar:otp:rl:${userId}`;
}

function attemptsKey(userId) {
  return `aadhaar:otp:attempts:${userId}`;
}

function hashCode(userId, code) {
  return crypto
    .createHmac('sha256', config.jwt.secret)
    .update(`aadhaar-otp:${userId}:${String(code).trim()}`)
    .digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function surepassUrl(path) {
  const base = String(config.aadhaarKyc.baseUrl || 'https://kyc-api.surepass.io').replace(/\/$/, '');
  if (base.endsWith('/api/v1')) return `${base}${path}`;
  return `${base}/api/v1${path}`;
}

function kycUnavailable() {
  return appError('AADHAAR_KYC_UNAVAILABLE', 503, null, 'Aadhaar verification is unavailable right now');
}

function noMobile() {
  return appError('AADHAAR_NO_MOBILE', 400, null, 'This Aadhaar has no linked mobile number');
}

async function surepassPost(path, body) {
  let res;
  try {
    res = await breaker.fetch(
      'aadhaar-kyc',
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
  } catch (e) {
    if (e?.name === 'BreakerOpenError' || e?.status === 504) throw kycUnavailable();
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

function providerMessage(json) {
  return String(json?.message || json?.data?.message || json?.error || '').toLowerCase();
}

function mapGenerateFailure(res, json) {
  const msg = providerMessage(json);
  if (res.status === 429) {
    return appError('RATE_LIMITED', 429, null, 'Too many OTP requests. Please slow down.');
  }
  if (/mobile|phone/.test(msg) && /(not|no|unlinked|missing)/.test(msg)) return noMobile();
  if (res.status === 401 || res.status === 403 || res.status >= 500) return kycUnavailable();
  if (res.status === 422 || res.status === 400) {
    return appError('VALIDATION', 400, null, 'Enter a valid 12-digit Aadhaar number');
  }
  return kycUnavailable();
}

function mapVerifyFailure(res, json) {
  const msg = providerMessage(json);
  if (res.status === 429) {
    return appError('RATE_LIMITED', 429, null, 'Too many OTP requests. Please slow down.');
  }
  if (res.status === 401 || res.status === 403 || res.status >= 500) return kycUnavailable();
  if (/otp|invalid|expired|mismatch/.test(msg) || res.status === 400 || res.status === 422) {
    return appError('INVALID_OTP', 400, null, 'Invalid or expired OTP');
  }
  return appError('INVALID_OTP', 400, null, 'Invalid or expired OTP');
}

async function generateLive(aadhaar) {
  const { res, json } = await surepassPost('/aadhaar-v2/generate-otp', { id_number: aadhaar });
  const data = json?.data || {};
  const ok = res.ok && json?.success !== false && data.client_id;
  if (!ok) throw mapGenerateFailure(res, json);
  if (data.otp_sent === false) throw noMobile();
  return {
    referenceId: String(data.client_id),
    maskedMobile: data.mobile_number || data.if_number || null,
  };
}

async function verifyLive(referenceId, code) {
  const { res, json } = await surepassPost('/aadhaar-v2/submit-otp', {
    client_id: referenceId,
    otp: String(code).trim(),
  });
  const data = json?.data || {};
  const ok = res.ok && json?.success === true;
  if (!ok) throw mapVerifyFailure(res, json);
  return { ok: true };
}

async function assertSendLimit(userId) {
  const sends = await redis.incr(sendLimitKey(userId), SEND_WINDOW_SEC);
  if (sends > SEND_LIMIT) {
    const wait = Math.max(await redis.ttl(sendLimitKey(userId)), 1);
    throw Object.assign(new Error(`Too many OTP requests. Try again in ${wait}s`), {
      status: 429,
      code: 'RATE_LIMITED',
      vars: { seconds: wait },
    });
  }
}

/**
 * @returns {{ provider: 'surepass'|'mock', referenceId: string, otp?: string, expiresInMinutes: number }}
 */
async function send(userId, aadhaar) {
  await assertSendLimit(userId);
  const ttl = config.otp.expiryMinutes * 60;

  if (isLive()) {
    const live = await generateLive(aadhaar);
    await redis.del(attemptsKey(userId));
    return {
      provider: 'surepass',
      referenceId: live.referenceId,
      expiresInMinutes: config.otp.expiryMinutes,
    };
  }

  if (config.isProd) throw kycUnavailable();

  const code = config.otp.devMode ? '123456' : generateOtp(userId);
  if (config.sms.provider === 'console' || config.otp.devMode) {
    console.info(`[aadhaar-otp] mock UIDAI OTP for user ${userId}: ${code}`);
  }
  await redis.del(attemptsKey(userId));
  return {
    provider: 'mock',
    referenceId: 'mock',
    mockCodeHash: hashCode(userId, code),
    expiresInMinutes: config.otp.expiryMinutes,
    ...(config.otp.devMode ? { otp: code, hint: 'OTP_DEV_MODE enabled · mock UIDAI OTP' } : {}),
    ttl,
  };
}

async function verify(userId, pending, code) {
  if (!pending?.provider) throw appError('INVALID_OTP', 400, null, 'Invalid or expired OTP');
  const attempts = await redis.incr(attemptsKey(userId), config.otp.expiryMinutes * 60);
  if (attempts > VERIFY_MAX_ATTEMPTS) {
    throw Object.assign(new Error('Too many invalid OTP attempts. Request a new code.'), {
      status: 429,
      code: 'RATE_LIMITED',
    });
  }

  if (pending.provider === 'surepass') {
    if (!isLive()) throw kycUnavailable();
    await verifyLive(pending.referenceId, code);
  } else if (pending.provider === 'mock') {
    if (config.isProd) throw kycUnavailable();
    if (!pending.mockCodeHash || !safeEqual(pending.mockCodeHash, hashCode(userId, code))) {
      throw appError('INVALID_OTP', 400, null, 'Invalid or expired OTP');
    }
  } else {
    throw appError('INVALID_OTP', 400, null, 'Invalid or expired OTP');
  }

  await redis.del(attemptsKey(userId));
  return { ok: true };
}

module.exports = { send, verify, isLive, pendingKey };
