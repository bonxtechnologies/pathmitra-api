/**
 * Idempotency for book / wallet — Redis-backed with NX lock to prevent double-exec.
 * Client sends header: Idempotency-Key: <uuid>
 */

const redis = require('../config/redis');
const cacheService = require('../services/cacheService');

function idempotency(required = false) {
  return async function idempotencyMiddleware(req, res, next) {
    const rawKey = req.get('Idempotency-Key') || req.get('idempotency-key');
    const key = rawKey ? `${req.user?.id || 'anon'}:${req.method}:${req.baseUrl}${req.path}:${String(rawKey).slice(0, 100)}` : null;
    if (!key) {
      if (required) {
        return res.status(400).json({
          success: false,
          message: 'Idempotency-Key header required',
        });
      }
      return next();
    }

    const cached = await cacheService.getIdempotent(key);
    if (cached) {
      return res.status(cached.status || 200).json(cached.body);
    }

    // Claim in-flight lock so parallel duplicates wait / reject
    const lockKey = `idem:lock:${key}`;
    const gotLock = await redis.setNx(lockKey, '1', 30);
    if (!gotLock) {
      // Another request is processing — brief poll for cached response
      for (let i = 0; i < 8; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        const again = await cacheService.getIdempotent(key);
        if (again) return res.status(again.status || 200).json(again.body);
      }
      return res.status(409).json({
        success: false,
        message: 'Request already in progress for this Idempotency-Key',
      });
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const status = res.statusCode || 200;
      if (status >= 200 && status < 300) {
        cacheService.setIdempotent(key, { status, body }).catch(() => {});
      }
      redis.del(lockKey).catch(() => {});
      return originalJson(body);
    };

    const originalEnd = res.end.bind(res);
    res.end = (...args) => {
      redis.del(lockKey).catch(() => {});
      return originalEnd(...args);
    };

    return next();
  };
}

module.exports = { idempotency };
