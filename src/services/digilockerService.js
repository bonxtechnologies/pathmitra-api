/**
 * DigiLocker (MeitY) OAuth 2.0 + PKCE.
 *
 * Live flow (DIGILOCKER_CLIENT_ID set):
 *   app → POST /kyc/digilocker/start → opens authorizeUrl in browser
 *   DigiLocker → GET /api/drivers/kyc/digilocker/callback?code&state (server exchanges code)
 *   server → redirects to DIGILOCKER_APP_RETURN_URL?sessionId=..&status=success
 *   app → POST /kyc/digilocker/confirm { sessionId } → verified doc saved
 *
 * Sample flow (no credentials): start + confirm return a mock verified document.
 * Sessions live in Redis (memory fallback) so any API instance can finish the flow.
 */
const crypto = require('crypto');
const config = require('../config');
const redis = require('../config/redis');
const breaker = require('../lib/breaker');

const DIGI_DOCS = new Set(['AADHAAR', 'DRIVING_LICENCE']);
const SESSION_TTL_SEC = 15 * 60;
const key = (id) => `digilocker:${id}`;

const isLive = () => !!(config.digilocker.clientId && config.digilocker.clientSecret && config.digilocker.redirectUri);

function err(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function startSession({ driverId, docType }) {
  if (!DIGI_DOCS.has(docType)) throw err('DigiLocker only supports Aadhaar and Driving Licence');
  const sessionId = `dlg_${crypto.randomBytes(12).toString('hex')}`;
  const demo = !isLive();
  const verifier = b64url(crypto.randomBytes(48));

  await redis.setJson(key(sessionId), { driverId, docType, demo, verifier, status: 'STARTED' }, SESSION_TTL_SEC);

  let authorizeUrl = null;
  if (!demo) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: config.digilocker.clientId,
      redirect_uri: config.digilocker.redirectUri,
      state: sessionId,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
    });
    authorizeUrl = `${config.digilocker.baseUrl}/1/authorize?${params}`;
  }

  return {
    sessionId,
    authorizeUrl,
    returnUrl: config.digilocker.appReturnUrl,
    demo,
    message: demo ? 'DigiLocker credentials not configured — using sample verify flow' : 'Open DigiLocker to consent',
  };
}

async function dlFetch(path, token) {
  const res = await breaker.fetch('digilocker', `${config.digilocker.baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  }, 10000);
  if (!res.ok) throw err(`DigiLocker ${path} failed (${res.status})`, 502);
  const type = res.headers.get('content-type') || '';
  return type.includes('json') ? res.json() : res.text();
}

function maskId(value, docType) {
  const s = String(value || '').replace(/\s/g, '');
  if (!s) return docType === 'AADHAAR' ? 'XXXX-XXXX-XXXX' : 'DL-XXXXXXXX';
  const tail = s.slice(-4);
  return docType === 'AADHAAR' ? `XXXX-XXXX-${tail}` : `DL-********${tail}`;
}

/** DigiLocker redirect target — exchanges the code and stores the verified result */
async function handleCallback({ code, state, error }) {
  const session = state ? await redis.getJson(key(state)) : null;
  if (!session) throw err('DigiLocker session expired. Start again.');
  if (error || !code) {
    await redis.setJson(key(state), { ...session, status: 'FAILED', error: error || 'consent_denied' }, SESSION_TTL_SEC);
    return { sessionId: state, status: 'failed' };
  }

  const tokenRes = await breaker.fetch('digilocker', `${config.digilocker.baseUrl}/1/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.digilocker.clientId,
      client_secret: config.digilocker.clientSecret,
      redirect_uri: config.digilocker.redirectUri,
      code_verifier: session.verifier,
    }),
  }, 10000);
  const token = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !token.access_token) {
    await redis.setJson(key(state), { ...session, status: 'FAILED', error: 'token_exchange' }, SESSION_TTL_SEC);
    return { sessionId: state, status: 'failed' };
  }

  const user = await dlFetch('/1/user', token.access_token).catch(() => ({}));
  let idValue = null;
  let docUri = null;
  if (session.docType === 'AADHAAR') {
    // eaadhaar_linked flag + masked number come back on the user profile / token response
    idValue = token.eaadhaar === 'Y' ? user.digilockerid || '' : '';
    if (token.eaadhaar !== 'Y' && user.eaadhaar !== 'Y') {
      await redis.setJson(key(state), { ...session, status: 'FAILED', error: 'aadhaar_not_linked' }, SESSION_TTL_SEC);
      return { sessionId: state, status: 'failed' };
    }
  } else {
    const issued = await dlFetch('/2/files/issued', token.access_token).catch(() => ({ items: [] }));
    const dl = (issued.items || []).find((i) => /DRVLC/i.test(i.doctype || '') || /driving/i.test(i.name || ''));
    if (!dl) {
      await redis.setJson(key(state), { ...session, status: 'FAILED', error: 'dl_not_found' }, SESSION_TTL_SEC);
      return { sessionId: state, status: 'failed' };
    }
    docUri = dl.uri;
    idValue = String(dl.uri || '').split('-').pop();
  }

  const result = {
    verified: true,
    digilockerVerified: true,
    source: 'DIGILOCKER',
    docType: session.docType,
    name: user.name || null,
    dob: user.dob || null,
    idMasked: maskId(idValue, session.docType),
    issuedAt: new Date().toISOString(),
    fileUrl: `digilocker://${session.docType.toLowerCase()}/${docUri || state}`,
    previewNote: `${session.docType} verified via DigiLocker`,
  };
  await redis.setJson(key(state), { ...session, status: 'VERIFIED', result, verifier: null }, SESSION_TTL_SEC);
  return { sessionId: state, status: 'success' };
}

function sampleResult(sessionId, type) {
  return {
    verified: true,
    digilockerVerified: true,
    source: 'DIGILOCKER',
    docType: type,
    name: type === 'DRIVING_LICENCE' ? 'Partner Driver' : 'PARTNER DRIVER',
    idMasked: type === 'DRIVING_LICENCE' ? 'DL-********0000' : 'XXXX-XXXX-0000',
    issuedAt: new Date().toISOString(),
    fileUrl: `digilocker://${type.toLowerCase()}/${sessionId}`,
    previewNote: `${type} fetched from DigiLocker (sample)`,
    sample: true,
  };
}

async function confirmSession({ sessionId, docType, driverId }) {
  const session = await redis.getJson(key(sessionId));
  if (!session) {
    if (!isLive() && !config.isProd && String(sessionId || '').startsWith('dlg_')) {
      return sampleResult(sessionId, docType || 'AADHAAR');
    }
    throw err('DigiLocker session expired. Start again.');
  }
  if (session.driverId !== driverId) throw err('Session mismatch', 403);

  if (session.demo) {
    if (config.isProd) throw err('DigiLocker is not configured', 503);
    await redis.del(key(sessionId));
    return sampleResult(sessionId, docType || session.docType);
  }
  if (session.status === 'FAILED') {
    await redis.del(key(sessionId));
    throw err(`DigiLocker verification failed (${session.error})`);
  }
  if (session.status !== 'VERIFIED') throw err('Complete consent in DigiLocker first', 409);
  await redis.del(key(sessionId));
  return session.result;
}

module.exports = { startSession, confirmSession, handleCallback, isLive, DIGI_DOCS };
