/**
 * Public (no-auth) promo push images for FCM / shade / inbox.
 * Keys must live under notify_image/ — see storageService.createUpload(NOTIFY_IMAGE).
 */
const express = require('express');
const storage = require('../services/storageService');
const { fail } = require('../utils/response');

const router = express.Router();

async function serveNotifyImage(req, res, next) {
  try {
    // Mounted at /api/public/notify-images → path like /notify_image/<owner>/<id>.webp
    const key = String(req.path || req.url || '')
      .split('?')[0]
      .replace(/^\/+/, '');
    if (!key) return fail(res, 'Not found', 404);

    const ref = storage.notifyImageRefFromKey(key);
    const opened = await storage.openReadStream(ref);
    if (!opened?.stream) return fail(res, 'Not found', 404);

    res.set('Content-Type', opened.contentType || 'image/webp');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Content-Disposition', 'inline');
    if (req.method === 'HEAD') return res.end();
    opened.stream.on('error', (e) => next(e));
    return opened.stream.pipe(res);
  } catch (e) {
    next(e);
  }
}

router.get(/.*/, serveNotifyImage);
router.head(/.*/, serveNotifyImage);

module.exports = router;
