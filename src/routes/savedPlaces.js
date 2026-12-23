/** Passenger saved places (Home / Work / custom) */
const express = require('express');
const savedPlaceService = require('../services/savedPlaceService');
const { success } = require('../utils/response');
const { authenticate, requireRoles } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate, requireRoles('CUSTOMER'));

router.get('/', async (req, res, next) => {
  try {
    return success(res, await savedPlaceService.list(req.user.id));
  } catch (e) {
    next(e);
  }
});

router.post('/', async (req, res, next) => {
  try {
    return success(res, await savedPlaceService.create(req.user.id, req.body || {}), 'Place saved', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/replace', async (req, res, next) => {
  try {
    return success(res, await savedPlaceService.replaceAll(req.user.id, req.body?.places || req.body), 'Places updated');
  } catch (e) {
    next(e);
  }
});

router.patch('/:id', async (req, res, next) => {
  try {
    return success(res, await savedPlaceService.update(req.user.id, req.params.id, req.body || {}), 'Place updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    return success(res, await savedPlaceService.remove(req.user.id, req.params.id), 'Place removed');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
