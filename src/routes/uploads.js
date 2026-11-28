const express = require('express');
const fs = require('fs');
const storage = require('../services/storageService');
const config = require('../config');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

function ownerFor(user, purpose) {
  if (purpose === 'KYC' || purpose === 'VEHICLE') return user.driver?.id || null;
  // AVATAR + RIDE_SELFIE + RIDE_VOICE: any signed-in user (passenger or partner)
  return user.id;
}

/** Step 1: app asks for a presigned PUT URL, then uploads bytes directly to S3 */
router.post('/presign', authenticate, async (req, res, next) => {
  try {
    const { purpose = 'KYC', docType, contentType, size } = req.body || {};
    const ownerId = ownerFor(req.user, purpose);
    if (!ownerId) {
      return fail(
        res,
        purpose === 'KYC' || purpose === 'VEHICLE' ? 'Partner profile required for this upload' : 'Sign in to upload',
        403
      );
    }
    const upload = await storage.createUpload({ purpose, ownerId, docType, contentType, size });
    return success(res, upload, 'Upload URL issued');
  } catch (e) {
    next(e);
  }
});

/** Short-lived signed GET link for a stored reference the caller owns (or admin) */
router.post('/view-url', authenticate, async (req, res, next) => {
  try {
    const { fileUrl, purpose = 'KYC' } = req.body || {};
    const isAdmin = req.can('kyc.documents');
    const ownerId = ownerFor(req.user, purpose);
    if (!isAdmin && !storage.isOwnedReference(fileUrl, { purpose, ownerId })) {
      return fail(res, 'Forbidden', 403);
    }
    return success(res, { url: await storage.signViewUrl(fileUrl), expiresIn: config.aws.viewUrlTtlSec });
  } catch (e) {
    next(e);
  }
});

/** Dev-only local disk target that mimics S3 presigned PUT/GET */
router.put(
  '/local',
  express.raw({ type: () => true, limit: config.aws.maxUploadBytes }),
  async (req, res, next) => {
    try {
      if (storage.useS3()) return fail(res, 'Local uploads disabled', 404);
      const { key, ct } = storage.verifyLocalToken(String(req.query.token || ''), 'put');
      if (ct && req.headers['content-type'] !== ct) return fail(res, 'Content-Type mismatch', 400);
      if (!req.body?.length) return fail(res, 'Empty file', 400);
      await storage.writeLocal(key, req.body);
      return res.status(200).end();
    } catch (e) {
      next(e);
    }
  }
);

router.get('/local', async (req, res, next) => {
  try {
    if (storage.useS3()) return fail(res, 'Local uploads disabled', 404);
    const { key } = storage.verifyLocalToken(String(req.query.token || ''), 'get');
    // Ride selfies must not be fetched via token URL (that would allow download/share).
    // Use authenticated GET /api/rides/:id/selfie/:side instead.
    if (String(key).startsWith('ride_selfie/')) {
      return fail(res, 'Safety selfies can only be viewed in the secure viewer', 403);
    }
    const full = storage.localPath(key);
    if (!fs.existsSync(full)) return fail(res, 'Not found', 404);
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', 'inline');
    return res.sendFile(full);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
