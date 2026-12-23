/**
 * Shared Redis client for Path Mitra API.
 * Reconnects when REDIS_URL is set; soft-fails commands to memory when Redis blips.
 *
 * Keys (prefix pm:):
 *  otp:{phone} · otp:rl · otp:attempts · bl:jwt · route: · cfg:categories
 *  geo:partners:{cat} · partner:loc:{id} · h3:{cell} · ride:loc:{id}
 *  idem:{key} · idem:lock:{key} · lock:dispatch · presence:{driverId}
 */

const config = require('./index');

const PREFIX = 'pm:';

/** @type {import('ioredis').Redis | null} */
let client = null;
/** @type {import('ioredis').Redis | null} */
let subClient = null;
let mode = 'memory'; // 'redis' | 'memory'
let lastError = null;
let reconnecting = false;

const memory = {
  kv: new Map(),
};

function k(key) {
  return key.startsWith(PREFIX) ? key : `${PREFIX}${key}`;
}

function memGet(key) {
  const row = memory.kv.get(key);
  if (!row) return null;
  if (row.expiresAt && Date.now() > row.expiresAt) {
    memory.kv.delete(key);
    return null;
  }
  return row.value;
}

function memSet(key, value, ttlSec) {
  memory.kv.set(key, {
    value,
    expiresAt: ttlSec ? Date.now() + ttlSec * 1000 : null,
  });
}

function memDel(key) {
  memory.kv.delete(key);
}

function attachHandlers(c, label) {
  c.on('error', (err) => {
    lastError = err.message;
  });
  c.on('close', () => {
    if (mode === 'redis') {
      console.warn(`[redis] ${label} connection closed`);
    }
  });
  c.on('reconnecting', () => {
    reconnecting = true;
  });
  c.on('ready', () => {
    reconnecting = false;
    mode = 'redis';
    lastError = null;
  });
}

async function connectRedis() {
  if (!config.redisUrl) {
    mode = 'memory';
    console.log('[redis] REDIS_URL empty — using in-memory fallback (single-node only)');
    return { mode };
  }

  try {
    const Redis = require('ioredis');
    const opts = {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true,
      keyPrefix: '',
      connectTimeout: 5000,
      retryStrategy(times) {
        if (times > 20) return null;
        return Math.min(times * 200, 3000);
      },
    };

    client = new Redis(config.redisUrl, opts);
    attachHandlers(client, 'cmd');
    await client.connect();
    await client.ping();

    subClient = client.duplicate();
    attachHandlers(subClient, 'sub');
    await subClient.connect();

    mode = 'redis';
    lastError = null;
    console.log('[redis] connected (reconnect enabled)');
    return { mode };
  } catch (e) {
    lastError = e.message;
    try {
      client?.disconnect();
      subClient?.disconnect();
    } catch {
      /* ignore */
    }
    client = null;
    subClient = null;
    if (config.isProd) {
      // Memory fallback would split sockets/dispatch across instances — fail the health check instead
      throw new Error(`Redis unavailable in production: ${e.message}`);
    }
    mode = 'memory';
    console.warn('[redis] unavailable, memory fallback:', e.message);
    return { mode, error: e.message };
  }
}

function isReady() {
  return mode === 'redis' && client != null && client.status === 'ready';
}

function getClient() {
  return client;
}

function getSubClient() {
  return subClient;
}

function getMode() {
  return mode;
}

async function safeRedis(fn, fallback) {
  if (!isReady()) return typeof fallback === 'function' ? fallback() : fallback;
  try {
    return await fn(client);
  } catch (e) {
    lastError = e.message;
    return typeof fallback === 'function' ? fallback() : fallback;
  }
}

async function get(key) {
  const keyFull = k(key);
  return safeRedis(
    (c) => c.get(keyFull),
    () => memGet(keyFull)
  );
}

async function set(key, value, ttlSec) {
  const keyFull = k(key);
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return safeRedis(
    async (c) => {
      if (ttlSec) return c.set(keyFull, str, 'EX', ttlSec);
      return c.set(keyFull, str);
    },
    () => {
      memSet(keyFull, str, ttlSec);
      return 'OK';
    }
  );
}

/** SET key NX EX — returns true if lock acquired */
async function setNx(key, value, ttlSec) {
  const keyFull = k(key);
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return safeRedis(
    async (c) => {
      const r = ttlSec
        ? await c.set(keyFull, str, 'EX', ttlSec, 'NX')
        : await c.set(keyFull, str, 'NX');
      return r === 'OK';
    },
    () => {
      if (memGet(keyFull) != null) return false;
      memSet(keyFull, str, ttlSec);
      return true;
    }
  );
}

async function getJson(key) {
  const raw = await get(key);
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function setJson(key, obj, ttlSec) {
  return set(key, JSON.stringify(obj), ttlSec);
}

async function del(key) {
  const keyFull = k(key);
  return safeRedis(
    (c) => c.del(keyFull),
    () => {
      memDel(keyFull);
      return 1;
    }
  );
}

async function incr(key, ttlSec) {
  const keyFull = k(key);
  return safeRedis(
    async (c) => {
      const n = await c.incr(keyFull);
      if (n === 1 && ttlSec) await c.expire(keyFull, ttlSec);
      return n;
    },
    () => {
      // Match Redis: only set TTL on first incr so the window does not slide forever
      const existing = memory.kv.get(keyFull);
      const alive = existing && (!existing.expiresAt || existing.expiresAt > Date.now());
      const cur = (alive ? Number(existing.value || 0) : 0) + 1;
      if (!alive) {
        memSet(keyFull, String(cur), ttlSec);
      } else {
        existing.value = String(cur);
      }
      return cur;
    }
  );
}

async function ttl(key) {
  const keyFull = k(key);
  return safeRedis(
    (c) => c.ttl(keyFull),
    () => {
      const row = memory.kv.get(keyFull);
      if (!row || !row.expiresAt) return -1;
      return Math.max(0, Math.ceil((row.expiresAt - Date.now()) / 1000));
    }
  );
}

async function exists(key) {
  const keyFull = k(key);
  return safeRedis(
    async (c) => (await c.exists(keyFull)) === 1,
    () => memGet(keyFull) != null
  );
}

async function geoAdd(geoKey, lng, lat, member) {
  return safeRedis((c) => c.geoadd(k(geoKey), lng, lat, member), 0);
}

async function geoDel(geoKey, member) {
  return safeRedis((c) => c.zrem(k(geoKey), member), 0);
}

async function geoRadius(geoKey, lng, lat, radiusKm, count = 30) {
  return safeRedis(
    (c) =>
      c.georadius(k(geoKey), lng, lat, radiusKm, 'km', 'WITHDIST', 'ASC', 'COUNT', count),
    []
  );
}

async function sAdd(setKey, member, ttlSec) {
  return safeRedis(
    async (c) => {
      const keyFull = k(setKey);
      const n = await c.sadd(keyFull, member);
      if (ttlSec) await c.expire(keyFull, ttlSec);
      return n;
    },
    0
  );
}

async function sRem(setKey, member) {
  return safeRedis((c) => c.srem(k(setKey), member), 0);
}

async function sMembers(setKey) {
  return safeRedis((c) => c.smembers(k(setKey)), []);
}

/**
 * Distributed lock. Returns token if acquired, else null.
 * releaseLock(key, token) only deletes if token matches.
 */
async function acquireLock(lockKey, ttlSec = 5) {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const ok = await setNx(lockKey, token, ttlSec);
  return ok ? token : null;
}

async function releaseLock(lockKey, token) {
  const keyFull = k(lockKey);
  if (isReady()) {
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end`;
    return safeRedis((c) => c.eval(script, 1, keyFull, token), 0);
  }
  if (memGet(keyFull) === token) {
    memDel(keyFull);
    return 1;
  }
  return 0;
}

function stats() {
  return {
    mode,
    ready: isReady(),
    reconnecting,
    lastError,
    memoryKeys: memory.kv.size,
    urlConfigured: Boolean(config.redisUrl),
  };
}

module.exports = {
  PREFIX,
  connectRedis,
  isReady,
  getClient,
  getSubClient,
  getMode,
  get,
  set,
  setNx,
  getJson,
  setJson,
  del,
  incr,
  ttl,
  exists,
  geoAdd,
  geoDel,
  geoRadius,
  sAdd,
  sRem,
  sMembers,
  acquireLock,
  releaseLock,
  stats,
  k,
};
