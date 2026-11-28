/**
 * Firebase Admin (FCM) for Android / iOS / web device tokens.
 * Set either FIREBASE_SERVICE_ACCOUNT_JSON (full JSON string) or
 * FIREBASE_SERVICE_ACCOUNT_PATH (path to the service-account .json file).
 *
 * Uses the modular firebase-admin v14 API (getApps / cert / getMessaging).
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
  if (messaging) return messaging;
  if (initError) return null;
  try {
    const sa = loadServiceAccount();
    if (!sa) {
      initError = new Error('Firebase service account not configured');
      console.warn('[firebase] init skipped: service account not configured');
      return null;
    }
    // Lazy require so local boot without the package still works when unused
    const { initializeApp, getApps, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    const existing = getApps();
    app = existing.length ? existing[0] : initializeApp({ credential: cert(sa) });
    messaging = getMessaging(app);
    console.log('[firebase] Admin SDK ready', { projectId: sa.project_id || null });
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

function getMessagingInstance() {
  return init();
}

module.exports = { init, isReady, getMessaging: getMessagingInstance };
