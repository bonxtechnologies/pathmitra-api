/**
 * Express rate limiter backed by Redis INCR (memory fallback via redis.js).
 */

const redis = require('../config/redis');
const { verifyToken } = require('../utils/jwt');

function redisRateLimit({
  prefix = 'rl:api',
  windowSec = 60,
  max = 120,
  keyFn = (req) => req.ip || 'unknown',
} = {}) {
  return async function rateLimitMiddleware(req, res, next) {
    try {
      const id = keyFn(req);
      const key = `${prefix}:${id}`;
      const count = await redis.incr(key, windowSec);
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));
      if (count > max) {
        const retry = await redis.ttl(key);
        res.setHeader('Retry-After', String(Math.max(retry, 1)));
        return res.status(429).json({
          success: false,
          message: 'Too many requests. Please slow down.',
        });
      }
      return next();
    } catch (e) {
      // Fail open if Redis path errors unexpectedly
      return next();
    }
  };
}

/** Stricter limiter for OTP endpoints */
const otpSendLimiter = redisRateLimit({
  prefix: 'rl:otp-send',
  windowSec: 60,
  max: 8,
  keyFn: (req) => req.body?.phone || req.ip,
});

/**
 * Stops one source spraying OTP SMS across many numbers (cost + harassment).
 * Kept generous because mobile carriers share one IP between many real users.
 */
const otpSendIpLimiter = redisRateLimit({
  prefix: 'rl:otp-send-ip',
  windowSec: 60 * 60,
  max: Number(process.env.OTP_SENDS_PER_IP_HOUR) || 200,
});

const authLimiter = redisRateLimit({
  prefix: 'rl:auth',
  windowSec: 60,
  max: 30,
  keyFn: (req) => req.body?.phone || req.ip,
});

/** Per device session (the id half of the refresh token), so one shared IP can't block others */
const refreshLimiter = redisRateLimit({
  prefix: 'rl:refresh',
  windowSec: 60,
  max: 20,
  keyFn: (req) => String(req.body?.refreshToken || '').split('.')[0].slice(0, 64) || req.ip,
});

/**
 * Signed-in traffic is limited per user, anonymous traffic per IP. Mobile carriers put thousands
 * of phones behind one IP (CGNAT), so an IP-only limit would block real users at scale.
 */
const userLimiter = redisRateLimit({
  prefix: 'rl:api:u',
  windowSec: 60,
  max: Number(process.env.API_RATE_PER_USER_MIN) || 300,
  keyFn: (req) => req.rateUser,
});
const ipLimiter = redisRateLimit({
  prefix: 'rl:api:ip',
  windowSec: 60,
  max: Number(process.env.API_RATE_PER_IP_MIN) || 1200,
});

function bearerSubject(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    return verifyToken(header.slice(7)).sub || null;
  } catch {
    return null;
  }
}

function apiLimiter(req, res, next) {
  if (process.env.RATE_LIMIT_DISABLED === 'true' && process.env.NODE_ENV !== 'production') return next();
  const sub = bearerSubject(req);
  if (sub) {
    req.rateUser = sub;
    return userLimiter(req, res, next);
  }
  return ipLimiter(req, res, next);
}

module.exports = {
  redisRateLimit,
  otpSendLimiter,
  otpSendIpLimiter,
  authLimiter,
  refreshLimiter,
  apiLimiter,
};
