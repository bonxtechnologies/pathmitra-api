/**
 * Periodic housekeeping (one instance at a time via Redis lock):
 * - expire SEARCHING rides with no partner (searchTimeoutMin)
 * - route trips: create trips from repeating schedules, cancel never-started trips, finish stuck ones
 * - ride GPS partitions: keep months ahead; once a day archive + drop months past retention
 * - retention: idle admin sessions, long-ended device sessions, notifications older than 30 days, delivered outbox rows
 * - reconciliation: yesterday's Razorpay / wallet / ledger check, once, after RECONCILIATION_HOUR_IST
 */
const prisma = require('../config/db');
const redis = require('../config/redis');
const routeTripService = require('../services/routeTripService');
const rideService = require('../services/rideService');
const settingsService = require('../services/settingsService');
const partitions = require('./partitions');

const EVERY_MS = 10 * 60 * 1000;
/** City / parcel search ends after 1 min — expire unmatched rides faster than the 10 min sweep. */
const SEARCH_EXPIRE_MS = 20 * 1000;
const LOCK_KEY = 'lock:maintenance';
const SEARCH_LOCK_KEY = 'lock:search-expire';
let timer = null;
let searchTimer = null;
let lastRetention = 0;
let appRef = null;

async function retention() {
  const r = await settingsService.get('retention');
  const days = Math.max(30, Number(r.rideLocationDays) || 180);
  const cutoff = new Date(Date.now() - days * 86400000);
  const held = await prisma.incident.findMany({ where: { legalHold: true, rideId: { not: null } }, select: { rideId: true } });
  const keep = held.map((h) => h.rideId);

  let rideLocations;
  if (await partitions.isPartitioned()) {
    rideLocations = await partitions.dropExpiredMonths(days, keep);
  } else {
    const removed = await prisma.rideLocation.deleteMany({
      where: { recordedAt: { lt: cutoff }, ...(keep.length && { rideId: { notIn: keep } }) },
    });
    rideLocations = removed.count;
  }

  const idle = new Date(Date.now() - (Number(r.adminSessionIdleHours) || 12) * 3600000);
  const sessions = await prisma.adminSession.updateMany({
    where: { revokedAt: null, lastSeenAt: { lt: idle } },
    data: { revokedAt: new Date(), revokedBy: 'IDLE' },
  });
  // App sign-ins that ended over 30 days ago (kept that long for support questions)
  const old = new Date(Date.now() - 30 * 86400000);
  const devices = await prisma.deviceSession.deleteMany({
    where: { OR: [{ revokedAt: { lt: old } }, { expiresAt: { lt: old } }] },
  });
  const notifyDays = Math.min(30, Math.max(1, Number(r.notificationDays) || 30));
  const notifications = await partitions.trimNotifications(notifyDays);
  const outbox = await require('../services/outboxService').purgeDelivered();
  return { rideLocations, sessions: sessions.count, deviceSessions: devices.count, notifications, outbox: outbox.count };
}

async function tick() {
  const token = await redis.acquireLock(LOCK_KEY, 300);
  if (!token) return;
  try {
    const unmatched = await rideService.expireUnmatchedSearches(appRef?.get?.('io'));
    if (unmatched.cancelled) console.log('[maintenance] unmatched searches', unmatched);
    const silent = await require('../services/rideReliabilityService').expireSilentPartners(appRef?.get?.('io'));
    if (silent.cancelled) console.log('[maintenance] silent partners', silent);
    const trips = await routeTripService.housekeeping();
    if (trips.created || trips.cancelled || trips.finished) console.log('[maintenance] route trips', trips);
    const corridor = await require('../services/corridorMatchService').expireStale();
    if (corridor.requests || corridor.intents) console.log('[maintenance] corridor expired', corridor);
    const selfies = await require('../services/rideSelfieService').purgeEnded(50);
    if (selfies.rides) console.log('[maintenance] selfie purge', selfies);
    const parts = await partitions.ensurePartitions();
    if (parts.created?.length) console.log('[maintenance] partitions created', parts.created);
  } catch (e) {
    console.warn('[maintenance] error:', e.message);
  } finally {
    await redis.releaseLock(LOCK_KEY, token);
  }
  // Long jobs (archive exports, Razorpay paging) run under their own longer locks
  await longJob('lock:reconciliation', 1800, async () => {
    const recon = await require('../services/reconciliationService').runScheduledIfDue();
    if (recon) console.log(`[maintenance] reconciliation ${recon.day}: ${recon.status} (${recon.issueCount} issues)`);
  });
  if (Date.now() - lastRetention > 24 * 3600 * 1000) {
    await longJob('lock:retention', 7200, async () => {
      lastRetention = Date.now();
      console.log('[maintenance] retention', JSON.stringify(await retention()));
    });
  }
}

async function longJob(key, ttlSec, fn) {
  const token = await redis.acquireLock(key, ttlSec);
  if (!token) return;
  try {
    await fn();
  } catch (e) {
    console.warn(`[maintenance] ${key} error:`, e.message);
  } finally {
    await redis.releaseLock(key, token);
  }
}

async function expireSearches() {
  const token = await redis.acquireLock(SEARCH_LOCK_KEY, 15);
  if (!token) return;
  try {
    const unmatched = await rideService.expireUnmatchedSearches(appRef?.get?.('io'));
    if (unmatched.cancelled) console.log('[maintenance] unmatched searches', unmatched);
  } catch (e) {
    console.warn('[maintenance] search expire', e.message);
  } finally {
    await redis.releaseLock(SEARCH_LOCK_KEY, token);
  }
}

function startMaintenance(app) {
  appRef = app || null;
  if (timer) clearInterval(timer);
  if (searchTimer) clearInterval(searchTimer);
  setTimeout(tick, 15000).unref?.();
  timer = setInterval(tick, EVERY_MS);
  timer.unref?.();
  setTimeout(expireSearches, 8000).unref?.();
  searchTimer = setInterval(expireSearches, SEARCH_EXPIRE_MS);
  searchTimer.unref?.();
}

function stopMaintenance() {
  if (timer) clearInterval(timer);
  if (searchTimer) clearInterval(searchTimer);
  timer = null;
  searchTimer = null;
}

module.exports = { startMaintenance, stopMaintenance, retention, tick };
