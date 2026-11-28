/** Safety desk. Mounted inside routes/admin.js (already authenticated). */
const express = require('express');
const safetyService = require('../services/safetyService');
const auditService = require('../services/auditService');
const { success } = require('../utils/response');
const { requirePermission: need } = require('../middleware/auth');

const router = express.Router();
const viewed = new Map();

router.get('/incidents', need('safety.view'), async (req, res, next) => {
  try {
    return success(res, await safetyService.listIncidents({ status: req.query.status || undefined }));
  } catch (e) {
    next(e);
  }
});

router.get('/incidents/:id', need('safety.view'), async (req, res, next) => {
  try {
    const detail = await safetyService.incidentDetail(req.params.id);
    const key = `${req.user.id}:${detail.id}`;
    if (Date.now() - (viewed.get(key) || 0) > 30 * 60 * 1000) {
      viewed.set(key, Date.now());
      if (viewed.size > 5000) viewed.clear();
      await auditService.record(req, { action: 'INCIDENT_VIEWED', entity: 'Incident', entityId: detail.id });
    }
    return success(res, detail);
  } catch (e) {
    next(e);
  }
});

router.post('/incidents/:id/ack', need('safety.handle'), async (req, res, next) => {
  try {
    return success(res, await safetyService.acknowledge(req, req.params.id), 'Acknowledged');
  } catch (e) {
    next(e);
  }
});

router.post('/incidents/:id/note', need('safety.handle'), async (req, res, next) => {
  try {
    return success(res, await safetyService.addNote(req, req.params.id, req.body?.note), 'Note added');
  } catch (e) {
    next(e);
  }
});

router.post('/incidents/:id/call', need('safety.handle'), async (req, res, next) => {
  try {
    return success(res, await safetyService.logCall(req, req.params.id, req.body || {}), 'Call logged');
  } catch (e) {
    next(e);
  }
});

router.post('/incidents/:id/resolve', need('safety.handle'), async (req, res, next) => {
  try {
    return success(res, await safetyService.resolve(req, req.params.id, req.body || {}), 'Incident closed');
  } catch (e) {
    next(e);
  }
});

/** Full record for the printable police / legal report (always logged) */
router.get('/incidents/:id/report', need('safety.handle'), async (req, res, next) => {
  try {
    const detail = await safetyService.incidentDetail(req.params.id);
    await auditService.record(req, { action: 'INCIDENT_REPORT_EXPORTED', entity: 'Incident', entityId: detail.id });
    return success(res, detail);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
