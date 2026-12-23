/**
 * Schedule board API — passenger wants + partner trips · either side ask · accept/reject.
 * Mounted at /api/corridor
 */
const express = require('express');
const corridorMatchService = require('../services/corridorMatchService');
const { success } = require('../utils/response');
const { authenticate, requireRoles } = require('../middleware/auth');
const { idempotency } = require('../middleware/idempotency');

const router = express.Router();
router.use(authenticate);

const partner = requireRoles('DRIVER');
const passenger = requireRoles('CUSTOMER');

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    next(e);
  }
};

router.get('/match', passenger, wrap(async (req, res) => {
  success(res, await corridorMatchService.matchTrips(req.user, req.query));
}));

router.post('/intents', passenger, idempotency(false), wrap(async (req, res) => {
  success(res, await corridorMatchService.createIntent(req.user, req.body || {}), 'Travel intent posted', 201);
}));

router.get('/intents/mine', passenger, wrap(async (req, res) => {
  success(res, await corridorMatchService.myIntents(req.user));
}));

router.post('/intents/:id/cancel', passenger, wrap(async (req, res) => {
  success(res, await corridorMatchService.cancelIntent(req.user, req.params.id), 'Intent cancelled');
}));

router.post('/requests', passenger, idempotency(false), wrap(async (req, res) => {
  success(res, await corridorMatchService.createRequest(req.user, req.body || {}), 'Request sent to partner', 201);
}));

router.get('/requests/mine', wrap(async (req, res) => {
  const role = req.user.role === 'DRIVER' ? 'partner' : 'passenger';
  success(res, await corridorMatchService.myRequests(req.user, { role }));
}));

router.get('/requests/:id', wrap(async (req, res) => {
  success(res, await corridorMatchService.requestView(req.params.id, req.user));
}));

router.post('/requests/:id/accept', partner, idempotency(false), wrap(async (req, res) => {
  success(res, await corridorMatchService.respond(req.user, req.params.id, { accept: true }), 'Request accepted — contacts unlocked');
}));

router.post('/requests/:id/reject', partner, wrap(async (req, res) => {
  success(
    res,
    await corridorMatchService.respond(req.user, req.params.id, {
      accept: false,
      reason: req.body?.reason,
      rejectCode: req.body?.rejectCode,
    }),
    'Request declined'
  );
}));

router.post('/requests/:id/passenger-accept', passenger, idempotency(false), wrap(async (req, res) => {
  success(
    res,
    await corridorMatchService.passengerRespond(req.user, req.params.id, {
      accept: true,
      paymentMethod: req.body?.paymentMethod,
    }),
    'Invite accepted — trip confirmed'
  );
}));

router.post('/requests/:id/passenger-reject', passenger, wrap(async (req, res) => {
  success(res, await corridorMatchService.passengerRespond(req.user, req.params.id, { accept: false, reason: req.body?.reason }), 'Invite declined');
}));

router.post('/requests/:id/cancel', passenger, wrap(async (req, res) => {
  success(res, await corridorMatchService.cancelRequest(req.user, req.params.id), 'Request cancelled');
}));

router.post('/invites', partner, idempotency(false), wrap(async (req, res) => {
  success(res, await corridorMatchService.inviteFromIntent(req.user, req.body || {}), 'Invite sent to passenger', 201);
}));

router.get('/trips/:tripId/demand', partner, wrap(async (req, res) => {
  success(res, await corridorMatchService.demandNearTrip(req.user, req.params.tripId));
}));

module.exports = router;
