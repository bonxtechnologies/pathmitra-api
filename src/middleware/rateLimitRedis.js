/**
 * Express rate limiter backed by Redis INCR (memory fallback via redis.js).
 *
 * Security model:
 *  - OTP / auth / refresh stay on dedicated tight limiters (route-mounted).
 *  - Global /api traffic is split by method:
 *      GET/HEAD  → generous (smooth map polling / browsing)
 *      writes    → strict (abuse / credential stuffing / spam)
 *  - Signed-in traffic is keyed by user id; anonymous by IP (CGNAT-safe).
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
      return res.status(503).json({
        success: false,
        message: 'Too many requests. Please slow down.',
        code: 'RATE_LIMITED',
      });
    }
  };
}

/** Stricter limiter for OTP endpoints (login phone, or signed-in user for /me/* OTP) */
const otpSendLimiter = redisRateLimit({
  prefix: 'rl:otp-send',
  windowSec: 60,
  max: 8,
  keyFn: (req) => req.user?.id || req.body?.phone || req.ip,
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
 * Read vs write buckets — map/home polling is GET-heavy; mutations stay tight.
 * Env overrides keep load-test / prod tuning without code changes.
 */
const userReadLimiter = redisRateLimit({
  prefix: 'rl:api:u:r',
  windowSec: 60,
  max: Number(process.env.API_RATE_READ_PER_USER_MIN) || Number(process.env.API_RATE_PER_USER_MIN) || 480,
  keyFn: (req) => req.rateUser,
});
const userWriteLimiter = redisRateLimit({
  prefix: 'rl:api:u:w',
  windowSec: 60,
  max: Number(process.env.API_RATE_WRITE_PER_USER_MIN) || 90,
  keyFn: (req) => req.rateUser,
});
const ipReadLimiter = redisRateLimit({
  prefix: 'rl:api:ip:r',
  windowSec: 60,
  max: Number(process.env.API_RATE_READ_PER_IP_MIN) || Number(process.env.API_RATE_PER_IP_MIN) || 2000,
});
const ipWriteLimiter = redisRateLimit({
  prefix: 'rl:api:ip:w',
  windowSec: 60,
  max: Number(process.env.API_RATE_WRITE_PER_IP_MIN) || 300,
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

function isReadMethod(method) {
  const m = String(method || 'GET').toUpperCase();
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS';
}

function apiLimiter(req, res, next) {
  if (process.env.RATE_LIMIT_DISABLED === 'true' && process.env.NODE_ENV !== 'production') return next();
  const sub = bearerSubject(req);
  const read = isReadMethod(req.method);
  if (sub) {
    req.rateUser = sub;
    return (read ? userReadLimiter : userWriteLimiter)(req, res, next);
  }
  return (read ? ipReadLimiter : ipWriteLimiter)(req, res, next);
}

module.exports = {
  redisRateLimit,
  otpSendLimiter,
  otpSendIpLimiter,
  authLimiter,
  refreshLimiter,
  apiLimiter,
};
