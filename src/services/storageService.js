/**
 * File storage — private S3 bucket in production, local disk in dev.
 *
 * Stored references (KycDocument.fileUrl etc.) are opaque:
 *   s3://<bucket>/<key>   production
 *   local://<key>         dev (files under ./uploads)
 *   digilocker://...      verified via DigiLocker, no file
 * Clients never get a permanent public URL; use signViewUrl() per request.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const config = require('../config');

const LOCAL_DIR = path.resolve(__dirname, '../../uploads');

const ALLOWED_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/3gpp': '3gp',
};

const PURPOSES = new Set(['KYC', 'AVATAR', 'VEHICLE', 'RIDE_SELFIE', 'RIDE_VOICE']);

let s3Client = null;
function s3() {
  if (!s3Client) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3Client = new S3Client({ region: config.aws.region });
  }
  return s3Client;
}

const useS3 = () => !!config.aws.s3Bucket;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function sanitizeSegment(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 40) || 'FILE';
}

function buildKey({ purpose, ownerId, docType, ext }) {
  const id = crypto.randomUUID();
  const p = purpose.toLowerCase();
  return docType
    ? `${p}/${ownerId}/${sanitizeSegment(docType)}/${id}.${ext}`
    : `${p}/${ownerId}/${id}.${ext}`;
}

/**
 * Returns a short-lived URL the app PUTs the raw file bytes to.
 * The app must send the same Content-Type header.
 */
async function createUpload({ purpose, ownerId, docType, contentType, size }) {
  if (!PURPOSES.has(purpose)) throw badRequest('Invalid upload purpose');
  const ext = ALLOWED_TYPES[contentType];
  if (!ext) throw badRequest('Unsupported file type for this upload');
  if (size != null && Number(size) > config.aws.maxUploadBytes) {
    throw badRequest(`File too large (max ${Math.round(config.aws.maxUploadBytes / 1024 / 1024)} MB)`);
  }

  const key = buildKey({ purpose, ownerId, docType, ext });
  const expiresIn = config.aws.uploadUrlTtlSec;

  if (useS3()) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const cmd = new PutObjectCommand({
      Bucket: config.aws.s3Bucket,
      Key: key,
      ContentType: contentType,
      ServerSideEncryption: 'AES256',
      Metadata: { owner: String(ownerId), purpose },
    });
    const uploadUrl = await getSignedUrl(s3(), cmd, { expiresIn });
    return {
      mode: 's3',
      method: 'PUT',
      uploadUrl,
      headers: { 'Content-Type': contentType, 'x-amz-server-side-encryption': 'AES256' },
      fileUrl: `s3://${config.aws.s3Bucket}/${key}`,
      key,
      expiresIn,
    };
  }

  const token = jwt.sign({ key, ct: contentType, op: 'put' }, config.jwt.secret, { expiresIn });
  return {
    mode: 'local',
    method: 'PUT',
    uploadUrl: `${config.publicApiUrl}/api/uploads/local?token=${encodeURIComponent(token)}`,
    headers: { 'Content-Type': contentType },
    fileUrl: `local://${key}`,
    key,
    expiresIn,
  };
}

/** True when fileUrl was issued for this owner by createUpload (DigiLocker refs are checked in kycService) */
function isOwnedReference(fileUrl, { purpose, ownerId }) {
  const s = String(fileUrl || '');
  const prefix = `${purpose.toLowerCase()}/${ownerId}/`;
  if (s.startsWith('local://')) return s.slice('local://'.length).startsWith(prefix);
  if (useS3() && s.startsWith(`s3://${config.aws.s3Bucket}/`)) {
    return s.slice(`s3://${config.aws.s3Bucket}/`.length).startsWith(prefix);
  }
  return false;
}

async function signViewUrl(fileUrl) {
  const s = String(fileUrl || '');
  // Ride selfies / voice clips must never get a shareable signed URL — use authenticated stream only
  if (
    s.includes('/ride_selfie/')
    || s.includes('ride_selfie/')
    || s.includes('/ride_voice/')
    || s.includes('ride_voice/')
  ) {
    throw Object.assign(new Error('Safety media can only be viewed through the secure viewer — not downloaded'), { status: 403 });
  }
  if (s.startsWith('s3://')) {
    const [, rest] = s.split('s3://');
    const slash = rest.indexOf('/');
    const Bucket = rest.slice(0, slash);
    const Key = rest.slice(slash + 1);
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    return getSignedUrl(
      s3(),
      new GetObjectCommand({
        Bucket,
        Key,
        ResponseCacheControl: 'private, no-store',
        ResponseContentDisposition: 'inline',
      }),
      { expiresIn: config.aws.viewUrlTtlSec }
    );
  }
  if (s.startsWith('local://')) {
    const key = s.slice('local://'.length);
    const token = jwt.sign({ key, op: 'get' }, config.jwt.secret, { expiresIn: config.aws.viewUrlTtlSec });
    return `${config.publicApiUrl}/api/uploads/local?token=${encodeURIComponent(token)}`;
  }
  if (/^https?:\/\//.test(s)) return s;
  return null;
}

/**
 * Open a readable stream for an opaque storage ref (for authenticated inline viewers).
 * Returns { stream, contentType } or null if missing.
 */
async function openReadStream(fileUrl) {
  const s = String(fileUrl || '');
  if (s.startsWith('s3://')) {
    const [, rest] = s.split('s3://');
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    const Bucket = rest.slice(0, slash);
    const Key = rest.slice(slash + 1);
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const out = await s3().send(new GetObjectCommand({ Bucket, Key }));
    return { stream: out.Body, contentType: out.ContentType || 'image/jpeg' };
  }
  if (s.startsWith('local://')) {
    const full = localPath(s.slice('local://'.length));
    if (!fs.existsSync(full)) return null;
    const ext = path.extname(full).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return { stream: fs.createReadStream(full), contentType };
  }
  return null;
}

function localPath(key) {
  const full = path.resolve(LOCAL_DIR, key);
  if (!full.startsWith(LOCAL_DIR + path.sep)) throw badRequest('Invalid key');
  return full;
}

function verifyLocalToken(token, op) {
  try {
    const payload = jwt.verify(token, config.jwt.secret);
    if (payload.op !== op) throw new Error('op');
    return payload;
  } catch {
    throw Object.assign(new Error('Upload link expired'), { status: 401 });
  }
}

async function writeLocal(key, buffer) {
  const full = localPath(key);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, buffer);
}

/** Best-effort delete of an opaque storage ref (s3://… or local://…). Ignores missing files. */
async function deleteFile(fileUrl) {
  const s = String(fileUrl || '');
  if (!s) return false;
  try {
    if (s.startsWith('s3://')) {
      const [, rest] = s.split('s3://');
      const slash = rest.indexOf('/');
      if (slash < 0) return false;
      const Bucket = rest.slice(0, slash);
      const Key = rest.slice(slash + 1);
      const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
      await s3().send(new DeleteObjectCommand({ Bucket, Key }));
      return true;
    }
    if (s.startsWith('local://')) {
      const full = localPath(s.slice('local://'.length));
      await fs.promises.unlink(full).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      return true;
    }
  } catch (e) {
    console.warn('[storage] delete failed', s, e.message);
  }
  return false;
}

module.exports = {
  ALLOWED_TYPES,
  createUpload,
  isOwnedReference,
  signViewUrl,
  openReadStream,
  verifyLocalToken,
  writeLocal,
  localPath,
  deleteFile,
  useS3,
};
