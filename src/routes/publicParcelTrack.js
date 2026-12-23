/**
 * Unauthenticated parcel track API — token is the credential.
 * Strict IP rate limit; no OTP / payment / PII beyond coarse track snapshot.
 */
const express = require('express');
const parcelTrackLinkService = require('../services/parcelTrackLinkService');
const { success, fail } = require('../utils/response');
const { redisRateLimit } = require('../middleware/rateLimitRedis');

const router = express.Router();

const trackLimiter = redisRateLimit({
  prefix: 'rl:parcel-track',
  windowSec: 60,
  max: Number(process.env.PARCEL_TRACK_RATE_PER_IP_MIN) || 60,
  keyFn: (req) => req.ip || 'unknown',
});

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e.status) return fail(res, e.message, e.status);
    next(e);
  }
};

function last4Of(req) {
  return (
    req.query.last4 ||
    req.headers['x-track-verify'] ||
    req.body?.last4 ||
    ''
  );
}

router.use(trackLimiter);

router.get(
  '/:token',
  wrap(async (req, res) => {
    const data = await parcelTrackLinkService.publicSnapshot(req.params.token, {
      last4: last4Of(req),
    });
    // Discourage caching of live track payloads
    res.set('Cache-Control', 'no-store');
    success(res, data);
  })
);

router.get(
  '/:token/live',
  wrap(async (req, res) => {
    const data = await parcelTrackLinkService.publicLive(req.params.token, {
      last4: last4Of(req),
    });
    res.set('Cache-Control', 'no-store');
    success(res, data);
  })
);

module.exports = router;
