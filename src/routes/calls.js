const express = require('express');
const { authenticate, requireRoles } = require('../middleware/auth');
const { success } = require('../utils/response');
const callService = require('../services/callService');

const router = express.Router();
router.use(authenticate, requireRoles('CUSTOMER', 'DRIVER'));

router.post('/start', async (req, res, next) => {
  try {
    const io = req.app.get('io');
    return success(res, await callService.start(req.user, req.body || {}, io), 'Call started');
  } catch (e) {
    next(e);
  }
});

router.post('/:id/join', async (req, res, next) => {
  try {
    const io = req.app.get('io');
    return success(res, await callService.join(req.user, req.params.id, io), 'Joined');
  } catch (e) {
    next(e);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    return success(res, await callService.get(req.user, req.params.id, req.app.get('io')));
  } catch (e) {
    next(e);
  }
});

router.post('/:id/heartbeat', async (req, res, next) => {
  try {
    return success(res, await callService.heartbeat(req.user, req.params.id, req.app.get('io')));
  } catch (e) {
    next(e);
  }
});

router.post('/:id/end', async (req, res, next) => {
  try {
    const io = req.app.get('io');
    return success(res, await callService.end(req.user, req.params.id, io), 'Ended');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
