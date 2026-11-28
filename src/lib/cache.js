/**
 * Cache-aside on Redis with stampede protection and TTL jitter.
 *
 *   const user = await cache.wrap('auth:user:42', 60, () => prisma.user.findUnique(...))
 *
 * - Values (including null) are stored as { v } so a missing row is cached too.
 * - Only one process rebuilds an expired key; the others wait briefly for it.
 * - ISO date strings come back as Date objects, matching what Prisma returns.
 * - Optional per-process L1 (l1Sec) for very hot, rarely-changing keys such as settings.
 * - Entries go to the cache Redis (REDIS_CACHE_URL) when set; rebuild locks always use the core Redis.
 */
const redis = require('../config/redis');
const store = require('../config/redisCache');

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const L1_MAX = 2000;
const l1 = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const revive = (key, value) => (typeof value === 'string' && ISO_DATE.test(value) ? new Date(value) : value);

function l1Get(key) {
  const row = l1.get(key);
  if (!row) return undefined;
  if (row.exp < Date.now()) {
    l1.delete(key);
    return undefined;
  }
  return row.v;
}

function l1Set(key, v, sec) {
  if (l1.size >= L1_MAX) l1.delete(l1.keys().next().value);
  l1.set(key, { v, exp: Date.now() + sec * 1000 });
}

async function read(key) {
  const raw = await store.get(key);
  if (raw == null) return undefined;
  try {
    const box = JSON.parse(raw, revive);
    return box && typeof box === 'object' && 'v' in box ? box.v : undefined;
  } catch {
    return undefined;
  }
}

function withJitter(ttlSec, jitter) {
  const spread = Math.floor(ttlSec * jitter);
  return Math.max(1, ttlSec - spread + Math.floor(Math.random() * (spread * 2 + 1)));
}

async function write(key, value, ttlSec, jitter = 0.1) {
  await store.set(key, JSON.stringify({ v: value ?? null }), withJitter(ttlSec, jitter));
}

/**
 * @param {string} key
 * @param {number} ttlSec  0 = bypass cache entirely
 * @param {() => Promise<any>} loader
 * @param {{ l1Sec?: number, jitter?: number }} [opts]
 */
async function wrap(key, ttlSec, loader, { l1Sec = 0, jitter = 0.1 } = {}) {
  if (!ttlSec) return loader();

  if (l1Sec) {
    const hit = l1Get(key);
    if (hit !== undefined) return hit;
  }

  let value = await read(key);
  if (value === undefined) {
    const token = await redis.acquireLock(`lock:fill:${key}`, 5);
    if (!token) {
      // Someone else is rebuilding — give them a moment, then load ourselves if still empty
      await sleep(40);
      value = await read(key);
      if (value === undefined) value = await loader();
    } else {
      try {
        value = await loader();
        await write(key, value, ttlSec, jitter);
      } finally {
        await redis.releaseLock(`lock:fill:${key}`, token);
      }
    }
  }

  if (l1Sec) l1Set(key, value, l1Sec);
  return value;
}

async function forget(...keys) {
  for (const key of keys) {
    l1.delete(key);
    await store.del(key);
  }
}

/** Store a value directly (e.g. after an update, so the next read does not hit the database) */
async function put(key, value, ttlSec) {
  if (!ttlSec) return;
  l1.delete(key);
  await write(key, value, ttlSec, 0);
}

module.exports = { wrap, forget, put };
