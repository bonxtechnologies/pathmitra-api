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

/**
 * Images are WebP-only (smaller storage). PDF remains for KYC docs; audio for ride voice.
 * Clients convert camera/gallery picks to image/webp before presign.
 */
const ALLOWED_TYPES = {
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/3gpp': '3gp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

const PURPOSES = new Set([
  'KYC',
  'AVATAR',
  'VEHICLE',
  'RIDE_SELFIE',
  'RIDE_VOICE',
  'CHAT_IMAGE',
  /** Sender parcel photos + short video — sender / receiver / admin only */
  'PARCEL_MEDIA',
  /** Admin promo push banners — served via permanent public URL for FCM */
  'NOTIFY_IMAGE',
]);
const IMAGE_PURPOSES = new Set(['AVATAR', 'VEHICLE', 'RIDE_SELFIE', 'CHAT_IMAGE', 'NOTIFY_IMAGE']);
/** FCM-friendly cap for shade images (well under the 1MB platform limit). */
const NOTIFY_IMAGE_MAX_BYTES = 200 * 1024;
/** 15s parcel clip — keep above default 8 MB image cap */
const PARCEL_VIDEO_MAX_BYTES = 25 * 1024 * 1024;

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
  const ct = String(contentType || '').toLowerCase();
  if (IMAGE_PURPOSES.has(purpose) && ct !== 'image/webp') {
    throw badRequest('Images must be uploaded as WebP (image/webp)');
  }
  if (purpose === 'KYC' && ct.startsWith('image/') && ct !== 'image/webp') {
    throw badRequest('KYC images must be uploaded as WebP (image/webp)');
  }
  if (purpose === 'PARCEL_MEDIA') {
    const imageOk = ct === 'image/webp';
    const videoOk = ct === 'video/mp4' || ct === 'video/quicktime';
    if (!imageOk && !videoOk) {
      throw badRequest('Parcel media must be a WebP photo or a short MP4 / MOV video');
    }
  }
  const ext = ALLOWED_TYPES[ct];
  if (!ext) {
    if (ct.startsWith('image/')) {
      throw badRequest('Images must be uploaded as WebP (image/webp)');
    }
    throw badRequest('Unsupported file type for this upload');
  }
  const isParcelVideo = purpose === 'PARCEL_MEDIA' && (ct === 'video/mp4' || ct === 'video/quicktime');
  const maxBytes =
    purpose === 'NOTIFY_IMAGE'
      ? NOTIFY_IMAGE_MAX_BYTES
      : isParcelVideo
        ? PARCEL_VIDEO_MAX_BYTES
        : config.aws.maxUploadBytes;
  if (size != null && Number(size) > maxBytes) {
    throw badRequest(
      purpose === 'NOTIFY_IMAGE'
        ? 'Notify image must be WebP under 200 KB'
        : `File too large (max ${Math.round(maxBytes / 1024 / 1024)} MB)`
    );
  }

  const key = buildKey({ purpose, ownerId, docType, ext });
  const expiresIn = config.aws.uploadUrlTtlSec;
  /** Permanent public HTTPS (or LAN http in dev) — FCM fetches this for shade images. */
  const publicUrl =
    purpose === 'NOTIFY_IMAGE'
      ? `${String(config.publicApiUrl).replace(/\/$/, '')}/api/public/notify-images/${key}`
      : null;

  if (useS3()) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const cmd = new PutObjectCommand({
      Bucket: config.aws.s3Bucket,
      Key: key,
      ContentType: ct,
      ServerSideEncryption: 'AES256',
      Metadata: { owner: String(ownerId), purpose },
    });
    const uploadUrl = await getSignedUrl(s3(), cmd, { expiresIn });
    return {
      mode: 's3',
      method: 'PUT',
      uploadUrl,
      headers: { 'Content-Type': ct, 'x-amz-server-side-encryption': 'AES256' },
      fileUrl: `s3://${config.aws.s3Bucket}/${key}`,
      publicUrl,
      key,
      expiresIn,
    };
  }

  const token = jwt.sign({ key, ct, op: 'put' }, config.jwt.secret, { expiresIn });
  return {
    mode: 'local',
    method: 'PUT',
    uploadUrl: `${config.publicApiUrl}/api/uploads/local?token=${encodeURIComponent(token)}`,
    headers: { 'Content-Type': ct },
    fileUrl: `local://${key}`,
    publicUrl,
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

/** Admin document viewer may sign only known private prefixes in our bucket. */
function isAdminViewableReference(fileUrl) {
  const s = String(fileUrl || '');
  let key = '';
  if (s.startsWith('local://')) key = s.slice('local://'.length);
  else if (s.startsWith(`s3://${config.aws.s3Bucket}/`)) key = s.slice(`s3://${config.aws.s3Bucket}/`.length);
  else return false;
  if (!key || key.includes('..')) return false;
  return /^(kyc|vehicle|avatar|notify_image|parcel_media)\//.test(key);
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
    if (!config.aws.s3Bucket || Bucket !== config.aws.s3Bucket) {
      throw Object.assign(new Error('Storage bucket not allowed'), { status: 403 });
    }
    if (!Key || Key.includes('..')) {
      throw Object.assign(new Error('Invalid storage key'), { status: 400 });
    }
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
 * S3 reads are restricted to our configured bucket only (no cross-bucket fetch).
 */
/** Stream an opaque storage ref to an Express response. Returns false if missing. */
async function pipeToResponse(res, fileUrl) {
  const opened = await openReadStream(fileUrl);
  if (!opened?.stream) return false;
  res.setHeader('Content-Type', opened.contentType || 'image/webp');
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (typeof opened.stream.pipe === 'function') {
    await new Promise((resolve, reject) => {
      opened.stream.on('error', reject);
      opened.stream.on('end', resolve);
      opened.stream.pipe(res);
    });
    return true;
  }
  const chunks = [];
  for await (const chunk of opened.stream) chunks.push(chunk);
  res.end(Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))));
  return true;
}

async function openReadStream(fileUrl) {
  const s = String(fileUrl || '');
  if (s.startsWith('s3://')) {
    const [, rest] = s.split('s3://');
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    const Bucket = rest.slice(0, slash);
    const Key = rest.slice(slash + 1);
    if (!config.aws.s3Bucket || Bucket !== config.aws.s3Bucket) {
      throw Object.assign(new Error('Storage bucket not allowed'), { status: 403 });
    }
    if (!Key || Key.includes('..')) {
      throw Object.assign(new Error('Invalid storage key'), { status: 400 });
    }
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const out = await s3().send(new GetObjectCommand({ Bucket, Key }));
    return { stream: out.Body, contentType: out.ContentType || 'image/jpeg' };
  }
  if (s.startsWith('local://')) {
    const key = s.slice('local://'.length);
    if (!key || key.includes('..')) {
      throw Object.assign(new Error('Invalid storage key'), { status: 400 });
    }
    const full = localPath(key);
    if (!fs.existsSync(full)) return null;
    const ext = path.extname(full).toLowerCase();
    const contentType =
      ext === '.png'
        ? 'image/png'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.mp4'
            ? 'video/mp4'
            : ext === '.mov'
              ? 'video/quicktime'
              : ext === '.pdf'
                ? 'application/pdf'
                : 'image/jpeg';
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

/**
 * Attach display hints while keeping opaque `avatarUrl` in DB.
 * `photoUrl` is a relative authenticated path — clients prefix with API_URL + Bearer.
 * (Signed absolute localhost URLs break on physical devices.)
 */
async function withPhotoUrl(user) {
  if (!user) return user;
  if (!user.avatarUrl) return { ...user, photoUrl: null };
  // Cache-bust when the stored ref changes
  const v = encodeURIComponent(String(user.avatarUrl).slice(-48));
  return { ...user, photoUrl: `/api/auth/me/avatar?v=${v}` };
}

/**
 * Resolve a public notify-image key to an opaque storage ref.
 * Only keys under notify_image/ are allowed (FCM / CDN fetch path).
 */
function notifyImageRefFromKey(key) {
  const k = String(key || '').replace(/^\/+/, '');
  if (!k.startsWith('notify_image/') || k.includes('..')) {
    throw Object.assign(new Error('Not found'), { status: 404 });
  }
  if (useS3()) return `s3://${config.aws.s3Bucket}/${k}`;
  return `local://${k}`;
}

module.exports = {
  ALLOWED_TYPES,
  NOTIFY_IMAGE_MAX_BYTES,
  PARCEL_VIDEO_MAX_BYTES,
  createUpload,
  isOwnedReference,
  isAdminViewableReference,
  signViewUrl,
  withPhotoUrl,
  openReadStream,
  pipeToResponse,
  verifyLocalToken,
  writeLocal,
  localPath,
  deleteFile,
  useS3,
  notifyImageRefFromKey,
};
