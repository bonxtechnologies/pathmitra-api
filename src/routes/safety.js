/** Passenger + partner safety: SOS and emergency contacts */
const express = require('express');
const safetyService = require('../services/safetyService');
const { success } = require('../utils/response');
const { authenticate, requireRoles } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate, requireRoles('CUSTOMER', 'DRIVER'));

router.get('/contacts', async (req, res, next) => {
  try {
    return success(res, await safetyService.listContacts(req.user));
  } catch (e) {
    next(e);
  }
});

router.post('/contacts', async (req, res, next) => {
  try {
    return success(res, await safetyService.addContact(req.user, req.body || {}), 'Contact saved', 201);
  } catch (e) {
    next(e);
  }
});

router.patch('/contacts/:id', async (req, res, next) => {
  try {
    return success(res, await safetyService.updateContact(req.user, req.params.id, req.body || {}), 'Contact updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/contacts/:id', async (req, res, next) => {
  try {
    return success(res, await safetyService.removeContact(req.user, req.params.id), 'Contact removed');
  } catch (e) {
    next(e);
  }
});

router.get('/sos/active', async (req, res, next) => {
  try {
    return success(res, await safetyService.activeFor(req.user));
  } catch (e) {
    next(e);
  }
});

router.post('/sos', async (req, res, next) => {
  try {
    const incident = await safetyService.raise(req.user, req.body || {});
    return success(res, await safetyService.activeFor(req.user) || { id: incident.id, number: incident.number }, 'Safety team alerted', 201);
  } catch (e) {
    next(e);
  }
});

router.post('/sos/:id/location', async (req, res, next) => {
  try {
    return success(res, await safetyService.addLocation(req.user, req.params.id, req.body || {}));
  } catch (e) {
    next(e);
  }
});

router.post('/sos/:id/safe', async (req, res, next) => {
  try {
    await safetyService.markSafe(req.user, req.params.id);
    return success(res, await safetyService.activeFor(req.user), 'Thanks. The safety team will confirm with you.');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
