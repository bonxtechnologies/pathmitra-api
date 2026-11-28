const express = require('express');
const placesService = require('../services/placesService');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

/** Whether the server key is present (no secrets leaked). */
router.get('/status', authenticate, async (_req, res) => {
  return success(res, {
    googleMapsConfigured: placesService.mapsConfigured(),
    providers: placesService.mapsConfigured()
      ? ['google-places-new', 'google-geocoding', 'demo-fallback']
      : ['demo'],
  });
});

/** Start a Places session (Autocomplete → Details billing grouping). */
router.post('/session', authenticate, async (_req, res) => {
  return success(res, { sessionToken: placesService.newSessionToken() });
});

/** Autocomplete pickup / drop — session-friendly list */
router.get('/autocomplete', authenticate, async (req, res, next) => {
  try {
    const q = req.query.q || req.query.input || '';
    const lat = req.query.lat != null ? Number(req.query.lat) : undefined;
    const lng = req.query.lng != null ? Number(req.query.lng) : undefined;
    const limit = Number(req.query.limit) || 8;
    const sessionToken = req.query.sessionToken || undefined;
    const results = await placesService.autocomplete(q, { lat, lng, limit, sessionToken });
    return success(res, { results, query: q, source: results[0]?.source || 'demo' });
  } catch (e) {
    next(e);
  }
});

/** Resolve placeId → lat/lng/address */
router.get('/details', authenticate, async (req, res, next) => {
  try {
    const placeId = req.query.placeId;
    if (!placeId) return fail(res, 'placeId required', 400);
    const place = await placesService.details(placeId, {
      sessionToken: req.query.sessionToken || undefined,
    });
    if (!place) return fail(res, 'Place not found', 404);
    return success(res, place);
  } catch (e) {
    next(e);
  }
});

/** Map pin → address */
router.get('/reverse', authenticate, async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return fail(res, 'lat and lng required', 400);
    }
    const place = await placesService.reverseGeocode(lat, lng);
    return success(res, place);
  } catch (e) {
    next(e);
  }
});

/**
 * Passenger client calls /api/places/:placeId — keep this after static paths.
 * Encoded place ids (ChIJ…) are fine; reject reserved segment names.
 */
router.get('/:placeId', authenticate, async (req, res, next) => {
  try {
    const reserved = new Set(['autocomplete', 'details', 'reverse', 'status', 'session']);
    if (reserved.has(req.params.placeId)) return fail(res, 'Not found', 404);
    const place = await placesService.details(req.params.placeId, {
      sessionToken: req.query.sessionToken || undefined,
    });
    if (!place) return fail(res, 'Place not found', 404);
    return success(res, place);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
