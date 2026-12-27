const express = require('express');
const fs = require('fs');
const storage = require('../services/storageService');
const config = require('../config');
const { success, fail } = require('../utils/response');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

function ownerFor(user, purpose) {
  if (purpose === 'KYC' || purpose === 'VEHICLE') return user.driver?.id || null;
  // AVATAR + RIDE_SELFIE + RIDE_VOICE + CHAT_IMAGE + PARCEL_MEDIA + NOTIFY_IMAGE: signed-in user id
  return user.id;
}

/** Step 1: app asks for a presigned PUT URL, then uploads bytes directly to S3 */
router.post('/presign', authenticate, async (req, res, next) => {
  try {
    const { purpose = 'KYC', docType, contentType, size } = req.body || {};
    if (purpose === 'NOTIFY_IMAGE') {
      // Admin-only promo banners — passengers must not mint public notify keys
      if (!req.can('notifications.broadcast')) {
        return fail(res, 'Admin notify permission required', 403);
      }
    }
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
    if (isAdmin) {
      if (!storage.isAdminViewableReference(fileUrl)) return fail(res, 'Forbidden', 403);
    } else if (!storage.isOwnedReference(fileUrl, { purpose, ownerId })) {
      return fail(res, 'Forbidden', 403);
    }
    return success(res, { url: await storage.signViewUrl(fileUrl), expiresIn: config.aws.viewUrlTtlSec });
  } catch (e) {
    next(e);
  }
});

/** Dev-only local disk target that mimics S3 presigned PUT/GET.
 * Binary body is parsed in server.js (before express.json) when possible.
 */
router.put('/local', async (req, res, next) => {
  try {
    if (storage.useS3()) return fail(res, 'Local uploads disabled', 404);
    const { key, ct } = storage.verifyLocalToken(String(req.query.token || ''), 'put');
    const got = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct && got && got !== String(ct).toLowerCase()) return fail(res, 'Content-Type mismatch', 400);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
    const isNotifyWebp = String(key).startsWith('notify_image/') && String(ct).includes('webp');
    // Guard against broken clients that PUT error text (e.g. literal "File not found")
    // Notify WebP can be small; other uploads keep the 512B floor.
    if (body.length < (isNotifyWebp ? 32 : 512)) return fail(res, 'Empty or invalid file', 400);
    if (isNotifyWebp && body.length > storage.NOTIFY_IMAGE_MAX_BYTES) {
      return fail(res, 'Notify image must be WebP under 200 KB', 400);
    }
    const head = body.slice(0, 16).toString('utf8');
    if (/file not found|not found|unauthorized|error/i.test(head)) {
      return fail(res, 'Invalid upload payload', 400);
    }
    await storage.writeLocal(key, body);
    return res.status(200).end();
  } catch (e) {
    next(e);
  }
});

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
    const ext = String(full).split('.').pop()?.toLowerCase();
    const contentType =
      ext === 'webp'
        ? 'image/webp'
        : ext === 'png'
          ? 'image/png'
          : ext === 'pdf'
            ? 'application/pdf'
            : ext === 'mp4'
              ? 'video/mp4'
              : ext === 'mov'
                ? 'video/quicktime'
                : 'image/jpeg';
    res.set('Content-Type', contentType);
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', 'inline');
    return res.sendFile(full);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
