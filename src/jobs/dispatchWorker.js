/**
 * Background batch dispatch, sharded by zone (H3 cell of the pickup, about one city).
 *
 * Every interval each worker lists the zones with searching rides and dispatches those it can
 * lock (`pm:lock:dispatch:<zone>` via Redis key prefix). One worker can run many zones; add workers and the zones
 * spread across them. A partner is never double-assigned: assignDriver locks per partner.
 */
const config = require('../config');
const redis = require('../config/redis');
const { runDispatchBatch, searchingZones } = require('../services/dispatchService');

let timer = null;
let busy = false;
/** zone → { searching, assigned, ms, at } for /metrics */
const zoneStats = new Map();
/** Throttle timed-response expiry (~every 20s) — acceptResponseSec is ~90s */
let lastSilentCheck = 0;

const zoneKey = (zone) => `lock:dispatch:${zone || 'unzoned'}`;

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

async function dispatchZone(app, zone, lockTtlSec) {
  const token = await redis.acquireLock(zoneKey(zone), lockTtlSec);
  if (!token) return; // another worker owns this zone right now
  const started = Date.now();
  try {
    const result = await runDispatchBatch(app.get('io'), { zone });
    zoneStats.set(zone || 'unzoned', {
      searching: result.searching,
      assigned: result.assigned || 0,
      offered: result.offered || 0,
      ms: Date.now() - started,
      at: Date.now(),
    });
    if ((result.offered || 0) > 0 || (result.assigned || 0) > 0) {
      console.log(
        `[dispatch] zone=${zone || 'unzoned'} offered=${result.offered || 0} assigned=${result.assigned || 0} searching=${result.searching} edges=${result.edges}`
      );
    }
  } catch (e) {
    console.warn(`[dispatch] zone=${zone || 'unzoned'} error:`, e.message);
  } finally {
    await redis.releaseLock(zoneKey(zone), token);
  }
}

function startDispatchWorker(app) {
  const interval = config.dispatchIntervalMs || 2500;
  if (timer) clearInterval(timer);
  const lockTtlSec = Math.max(3, Math.ceil((interval / 1000) * 2));

  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const zones = shuffle(await searchingZones());
      const live = new Set(zones.map((z) => z.zone || 'unzoned'));
      for (const key of zoneStats.keys()) if (!live.has(key)) zoneStats.delete(key);
      // A few zones at once; random order so workers start on different zones
      for (let i = 0; i < zones.length; i += 4) {
        await Promise.all(zones.slice(i, i + 4).map((z) => dispatchZone(app, z.zone, lockTtlSec)));
      }
      if (Date.now() - lastSilentCheck > 20_000) {
        lastSilentCheck = Date.now();
        const silent = await require('../services/rideReliabilityService')
          .expireSilentPartners(app.get('io'))
          .catch((e) => {
            console.warn('[dispatch] silent partners', e.message);
            return null;
          });
        if (silent?.cancelled) console.log('[dispatch] silent partners', silent);
      }
    } catch (e) {
      console.warn('[dispatch] batch error:', e.message);
    } finally {
      busy = false;
    }
  }, interval);

  console.log(`[dispatch] zoned batch worker every ${interval}ms`);
  return timer;
}

function stopDispatchWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

function stats() {
  return [...zoneStats.entries()].map(([zone, s]) => ({ zone, ...s }));
}

module.exports = { startDispatchWorker, stopDispatchWorker, stats };
