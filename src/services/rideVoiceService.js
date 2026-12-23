/**
 * In-trip voice recording — car only, while the ride is IN_PROGRESS.
 * Both passenger and partner may attach short clips (opaque RIDE_VOICE uploads).
 * Clips are purged when the ride completes or is cancelled (see maintenance).
 */
const prisma = require('../config/db');
const settingsService = require('./settingsService');
const storage = require('./storageService');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const DEFAULT_ALLOW = ['car', 'taxi', 'cab'];
const CAR_SLUGS = new Set(['car', 'taxi', 'cab']);

function slugOf(ride) {
  return String(ride?.category?.slug || ride?.vehicle?.category?.slug || '').toLowerCase();
}

async function safetyCfg() {
  return settingsService.get('safety');
}

function voiceAllowed(ride, safety) {
  if (!ride || ride.status !== 'IN_PROGRESS') return false;
  if (safety?.voiceRecordingEnabled === false) return false;
  const allow = Array.isArray(safety?.voiceRecordingAllowSlugs) && safety.voiceRecordingAllowSlugs.length
    ? safety.voiceRecordingAllowSlugs.map((s) => String(s).toLowerCase())
    : DEFAULT_ALLOW;
  const slug = slugOf(ride);
  if (!CAR_SLUGS.has(slug)) return false;
  return allow.some((s) => CAR_SLUGS.has(s));
}

function gate(ride, safety) {
  const allowed = voiceAllowed(ride, safety);
  return {
    allowed,
    reason: !ride
      ? 'missing'
      : ride.status !== 'IN_PROGRESS'
        ? 'not_in_progress'
        : safety?.voiceRecordingEnabled === false
          ? 'disabled'
          : !allowed
            ? 'category'
            : null,
  };
}

async function loadRide(rideId) {
  return prisma.ride.findUnique({
    where: { id: rideId },
    include: {
      category: { select: { slug: true, name: true } },
      vehicle: { include: { category: { select: { slug: true } } } },
      customer: { select: { userId: true } },
      driver: { select: { userId: true } },
    },
  });
}

function assertParty(user, ride) {
  const isCustomer = ride.customer?.userId === user.id;
  const isDriver = ride.driver?.userId === user.id;
  if (!isCustomer && !isDriver) throw bad('Not your ride', 403);
  return isCustomer ? 'CUSTOMER' : 'DRIVER';
}

async function getGate(user, rideId) {
  const ride = await loadRide(rideId);
  if (!ride) throw bad('Ride not found', 404);
  assertParty(user, ride);
  const safety = await safetyCfg();
  return gate(ride, safety);
}

async function addClip(user, rideId, { fileUrl, durationSec, startedAt, endedAt } = {}) {
  const ride = await loadRide(rideId);
  if (!ride) throw bad('Ride not found', 404);
  const role = assertParty(user, ride);
  const safety = await safetyCfg();
  if (!voiceAllowed(ride, safety)) {
    throw bad('Voice recording is only available on car trips while travelling', 403);
  }
  if (!fileUrl || !storage.isOwnedReference(fileUrl, { purpose: 'RIDE_VOICE', ownerId: user.id })) {
    throw bad('Upload the clip first, then submit the file reference');
  }
  const clip = await prisma.rideVoiceClip.create({
    data: {
      rideId,
      userId: user.id,
      role,
      fileUrl,
      durationSec: Number.isFinite(Number(durationSec)) ? Number(durationSec) : null,
      startedAt: startedAt ? new Date(startedAt) : undefined,
      endedAt: endedAt ? new Date(endedAt) : new Date(),
    },
  });
  return {
    id: clip.id,
    role: clip.role,
    durationSec: clip.durationSec,
    startedAt: clip.startedAt,
    endedAt: clip.endedAt,
    createdAt: clip.createdAt,
  };
}

async function listMine(user, rideId) {
  const ride = await loadRide(rideId);
  if (!ride) throw bad('Ride not found', 404);
  assertParty(user, ride);
  const clips = await prisma.rideVoiceClip.findMany({
    where: { rideId, userId: user.id },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  return clips.map((c) => ({
    id: c.id,
    role: c.role,
    durationSec: c.durationSec,
    startedAt: c.startedAt,
    endedAt: c.endedAt,
    createdAt: c.createdAt,
  }));
}

/** Delete storage + rows for a finished ride */
async function purgeForRide(rideId) {
  const clips = await prisma.rideVoiceClip.findMany({ where: { rideId }, select: { id: true, fileUrl: true } });
  for (const c of clips) {
    try {
      await storage.deleteFile(c.fileUrl);
    } catch {
      /* best-effort */
    }
  }
  if (clips.length) await prisma.rideVoiceClip.deleteMany({ where: { rideId } });
  return clips.length;
}

module.exports = {
  getGate,
  addClip,
  listMine,
  purgeForRide,
  voiceAllowed,
  gate,
};
