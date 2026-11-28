/**
 * Firebase Admin (FCM) for Android / iOS / web device tokens.
 * Set either FIREBASE_SERVICE_ACCOUNT_JSON (full JSON string) or
 * FIREBASE_SERVICE_ACCOUNT_PATH (path to the service-account .json file).
 */
const fs = require('fs');
const path = require('path');
const config = require('./index');

let app = null;
let messaging = null;
let initError = null;

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  if (raw.trim()) {
    return JSON.parse(raw);
  }
  const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '';
  if (!filePath.trim()) return null;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`FIREBASE_SERVICE_ACCOUNT_PATH not found: ${abs}`);
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function init() {
  if (app || initError) return messaging;
  try {
    const sa = loadServiceAccount();
    if (!sa) {
      initError = new Error('Firebase service account not configured');
      return null;
    }
    // Lazy require so local dev without firebase-admin still boots if unused
    const admin = require('firebase-admin');
    app = admin.apps.length
      ? admin.app()
      : admin.initializeApp({ credential: admin.credential.cert(sa) });
    messaging = admin.messaging(app);
    if (!config.isProd) console.log('[firebase] Admin SDK ready');
    return messaging;
  } catch (e) {
    initError = e;
    console.warn('[firebase] init skipped:', e.message);
    return null;
  }
}

function isReady() {
  return Boolean(init() || messaging);
}

function getMessaging() {
  return init();
}

module.exports = { init, isReady, getMessaging };
