/**
 * Where cache entries live.
 *
 * REDIS_CACHE_URL set   → a dedicated cache Redis (allkeys-lru). If it is down, reads miss and
 *                         writes are skipped, so requests fall through to Postgres; nothing evictable
 *                         is ever pushed into the core Redis.
 * REDIS_CACHE_URL blank → the core Redis client (config/redis.js), with its memory fallback.
 */
const config = require('./index');
const core = require('./redis');

/** @type {import('ioredis').Redis | null} */
let client = null;
let lastError = null;
let hits = 0;
let misses = 0;

const dedicated = () => Boolean(config.redisCacheUrl) && config.redisCacheUrl !== config.redisUrl;
const ready = () => client != null && client.status === 'ready';

async function connectCacheRedis() {
  if (!dedicated()) return { mode: 'shared' };
  const Redis = require('ioredis');
  client = new Redis(config.redisCacheUrl, {
    lazyConnect: true,
    connectTimeout: 3000,
    maxRetriesPerRequest: 1,
    // Fail fast while disconnected instead of queueing commands behind a dead socket
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  });
  let wasDown = false;
  client.on('error', (e) => {
    lastError = e.message;
  });
  client.on('close', () => {
    wasDown = true;
  });
  client.on('ready', () => {
    lastError = null;
    // Deletes were skipped while it was unreachable, so anything still in it may be stale
    if (wasDown) client.flushdb().catch(() => {});
    wasDown = false;
  });
  try {
    await client.connect();
    console.log('[redis-cache] connected');
  } catch (e) {
    lastError = e.message;
    console.warn('[redis-cache] unavailable — cache misses go to the database until it is back:', e.message);
  }
  return { mode: 'dedicated', ready: ready() };
}

async function get(key) {
  if (!dedicated()) {
    const v = await core.get(key);
    v == null ? misses++ : hits++;
    return v;
  }
  if (!ready()) {
    misses++;
    return null;
  }
  try {
    const v = await client.get(core.k(key));
    v == null ? misses++ : hits++;
    return v;
  } catch (e) {
    lastError = e.message;
    misses++;
    return null;
  }
}

async function set(key, value, ttlSec) {
  if (!dedicated()) return core.set(key, value, ttlSec);
  if (!ready()) return null;
  try {
    return await client.set(core.k(key), value, 'EX', ttlSec);
  } catch (e) {
    lastError = e.message;
    return null;
  }
}

async function del(key) {
  if (!dedicated()) return core.del(key);
  if (!ready()) return 0;
  try {
    return await client.del(core.k(key));
  } catch (e) {
    lastError = e.message;
    return 0;
  }
}

function stats() {
  return { mode: dedicated() ? 'dedicated' : 'shared', ready: dedicated() ? ready() : core.isReady(), lastError, hits, misses };
}

async function close() {
  if (client) await client.quit().catch(() => client.disconnect());
}

module.exports = { connectCacheRedis, get, set, del, stats, close };
