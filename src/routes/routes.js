const express = require('express');
const routeService = require('../services/routeService');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

/**
 * On-road preview for maps (pickup→drop, partner→pickup, etc.).
 * Cached in Redis via routeService — safe to call from booking / active trip screens.
 */
router.post('/preview', authenticate, async (req, res, next) => {
  try {
    const fromLat = Number(req.body.fromLat ?? req.body.originLat);
    const fromLng = Number(req.body.fromLng ?? req.body.originLng);
    const toLat = Number(req.body.toLat ?? req.body.destLat);
    const toLng = Number(req.body.toLng ?? req.body.destLng);
    if (![fromLat, fromLng, toLat, toLng].every(Number.isFinite)) {
      return fail(res, 'fromLat, fromLng, toLat, toLng required', 400);
    }
    const road = await routeService.estimateTripRoute(
      { lat: fromLat, lng: fromLng },
      { lat: toLat, lng: toLng },
      req.body.rideType || 'CITY_RIDE'
    );
    return success(res, {
      distanceKm: road.distanceKm,
      etaMin: road.etaMin,
      straightKm: road.straightKm,
      source: road.source,
      polyline: road.polyline || null,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
