/**
 * OTP store — Redis first (TTL + rate limits), Prisma audit optional.
 */

const crypto = require('crypto');
const config = require('../config');
const redis = require('../config/redis');
const prisma = require('../config/db');
const { generateOtp, testPhoneCode } = require('../utils/otp');
const smsService = require('./smsService');
const queue = require('../lib/queue');

const OTP_TTL_SEC = () => config.otp.expiryMinutes * 60;
const SEND_LIMIT = 5; // per window
const SEND_WINDOW_SEC = 15 * 60;
const VERIFY_MAX_ATTEMPTS = 5;

async function saveAndSend(phone, role = 'CUSTOMER') {
  // Limit per phone + purpose so Aadhaar OTP does not block PAN (and vice versa)
  const rlKey = `otp:rl:${phone}:${role || 'CUSTOMER'}`;
  const sends = await redis.incr(rlKey, SEND_WINDOW_SEC);
  if (sends > SEND_LIMIT) {
    const wait = Math.max(await redis.ttl(rlKey), 1);
    const err = Object.assign(
      new Error(`Too many OTP requests. Try again in ${wait}s`),
      { status: 429, code: 'RATE_LIMITED', vars: { seconds: wait } }
    );
    throw err;
  }

  const code = generateOtp(phone);
  const isTestPhone = !!testPhoneCode(phone);
  // Only a hash is stored anywhere — a leaked Redis dump or DB backup cannot be used to log in
  const payload = {
    codeHash: hashCode(phone, code),
    role,
    createdAt: new Date().toISOString(),
  };

  if (config.redisUrl && !redis.commandsHealthy()) {
    const err = new Error('Could not send OTP right now. Please try again.');
    err.status = 503;
    throw err;
  }

  await redis.setJson(`otp:${phone}`, payload, OTP_TTL_SEC());
  // A fresh code gets fresh attempts (sends are already capped above)
  await redis.del(`otp:attempts:${phone}`);

  // Hashed audit row. Also the verify fallback when Redis cannot return the code.
  let persisted = false;
  try {
    await prisma.otpCode.create({
      data: {
        phone,
        code: payload.codeHash,
        purpose: role || 'CUSTOMER',
        expiresAt: new Date(Date.now() + OTP_TTL_SEC() * 1000),
      },
    });
    persisted = true;
  } catch (e) {
    console.warn('[otpStore] prisma write skipped:', e.message);
  }
  if (!persisted && !redis.commandsHealthy()) {
    const err = new Error('Could not send OTP right now. Please try again.');
    err.status = 503;
    throw err;
  }

  if (config.otp.devMode) {
    console.info(`[otp] ${role || 'CUSTOMER'} code for ${phone}: ${code}`);
  }

  if (!isTestPhone) {
    try {
      // Handed to the worker so a slow SMS provider never holds the login request
      await queue.enqueue('sms.otp', { phone, sealed: seal(code), expiresAt: Date.now() + OTP_TTL_SEC() * 1000 });
    } catch (e) {
      console.error('[otpStore] could not queue SMS:', e.message);
      if (!config.otp.devMode) {
        await redis.del(`otp:${phone}`);
        const err = new Error('Could not send OTP right now. Please try again.');
        err.status = 503;
        throw err;
      }
    }
  }

  return {
    phone,
    expiresInMinutes: config.otp.expiryMinutes,
    // OTP is never returned over HTTP. Local OTP_DEV_MODE still logs to the server console.
  };
}

async function verify(phone, code) {
  if (config.redisUrl && !redis.commandsHealthy()) {
    const err = new Error('Could not verify OTP right now. Please try again.');
    err.status = 503;
    throw err;
  }
  const attemptsKey = `otp:attempts:${phone}`;
  const attempts = await redis.incr(attemptsKey, OTP_TTL_SEC());
  if (attempts > VERIFY_MAX_ATTEMPTS) {
    const err = new Error('Too many invalid OTP attempts. Request a new code.');
    err.status = 429;
    throw err;
  }

  // Latest code for this number. Redis is preferred; the hashed DB row covers a Redis miss.
  const stored = await loadStoredOtp(phone);
  if (!stored?.codeHash || !stored.role || !safeEqual(stored.codeHash, hashCode(phone, code))) {
    throw require('../lib/i18n').appError('INVALID_OTP', 400);
  }

  await redis.del(`otp:${phone}`);
  await redis.del(attemptsKey);
  prisma.otpCode
    .updateMany({ where: { phone, code: stored.codeHash, verified: false }, data: { verified: true } })
    .catch(() => {});
  return { ok: true, role: stored.role };
}

/**
 * The queued SMS job must carry the code, but plain codes never sit in Redis:
 * AES-256-GCM with a key derived from JWT_SECRET (shared by API and worker).
 */
const sealKey = () => crypto.createHash('sha256').update(`otp-sms:${config.jwt.secret}`).digest();

function seal(code) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const data = Buffer.concat([c.update(String(code), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function unseal(sealed) {
  const [iv, tag, data] = String(sealed).split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

queue.define('sms.otp', async ({ phone, sealed, expiresAt }) => {
  // A code that expired while queued is useless; the user will ask for a new one
  if (expiresAt && Date.now() > expiresAt) return;
  await smsService.sendOtp(phone, unseal(sealed));
});

async function loadStoredOtp(phone) {
  const stored = await redis.getJson(`otp:${phone}`);
  if (stored?.codeHash) return stored;
  try {
    const row = await prisma.otpCode.findFirst({
      where: { phone: String(phone), verified: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { code: true, purpose: true },
    });
    if (row?.code && row.purpose) return { codeHash: row.code, role: row.purpose };
  } catch (e) {
    console.warn('[otpStore] db fallback skipped:', e.message);
  }
  return stored;
}

function hashCode(phone, code) {
  return crypto.createHmac('sha256', config.jwt.secret).update(`${phone}:${String(code).trim()}`).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { saveAndSend, verify, seal, unseal, SEND_LIMIT, VERIFY_MAX_ATTEMPTS };
