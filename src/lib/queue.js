/**
 * Minimal durable job queue on Redis lists (LPUSH / BRPOP).
 *
 *   queue.define('push.user', async (payload) => { ... })   // at module load, in the service
 *   await queue.enqueue('push.user', { userId, title })        // from a request: returns at once
 *
 * Worker processes (APP_ROLE=worker or all) call startConsumers(); API processes only enqueue.
 * Without Redis (local dev / tests) jobs run in this process right after the request.
 * Failed jobs are retried with backoff up to QUEUE_MAX_ATTEMPTS, then logged and dropped.
 */
const crypto = require('crypto');
const redis = require('../config/redis');
const config = require('../config');

const handlers = new Map();
const keyOf = (name) => redis.k(`q:${name}`);

let consumer = null;
let stopping = false;
let inflight = 0;

function define(name, handler) {
  handlers.set(name, handler);
}

async function push(job) {
  if (redis.isReady()) {
    await redis.getClient().lpush(keyOf(job.name), JSON.stringify(job));
    return;
  }
  setImmediate(() => run(job));
}

async function enqueue(name, payload = {}) {
  if (!handlers.has(name)) throw new Error(`Unknown job type: ${name}`);
  await push({ id: crypto.randomUUID(), name, payload, attempts: 0, queuedAt: Date.now() });
}

async function run(job) {
  const handler = handlers.get(job.name);
  if (!handler) return console.warn(`[queue] no handler for ${job.name}`);
  inflight += 1;
  try {
    await handler(job.payload);
  } catch (e) {
    const attempts = (job.attempts || 0) + 1;
    if (attempts < config.queue.maxAttempts) {
      const delay = Math.min(30000, 1000 * 2 ** attempts);
      setTimeout(() => push({ ...job, attempts }).catch(() => {}), delay).unref?.();
    } else {
      console.error(`[queue] ${job.name} failed after ${attempts} attempts:`, e.message);
    }
  } finally {
    inflight -= 1;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pull jobs for every defined type; keeps at most QUEUE_CONCURRENCY running at once */
async function startConsumers() {
  if (!redis.isReady() || consumer) return;
  // BRPOP blocks its connection, so it gets its own
  consumer = redis.getClient().duplicate();
  const keys = [...handlers.keys()].map(keyOf);
  if (!keys.length) return;
  console.log(`[queue] consuming ${[...handlers.keys()].join(', ')} (concurrency ${config.queue.concurrency})`);
  (async function loop() {
    while (!stopping) {
      if (inflight >= config.queue.concurrency) {
        await sleep(20);
        continue;
      }
      try {
        const hit = await consumer.brpop(...keys, 5);
        if (!hit) continue;
        const job = JSON.parse(hit[1]);
        run(job);
      } catch (e) {
        if (stopping) break;
        console.warn('[queue] consumer error:', e.message);
        await sleep(1000);
      }
    }
  })();
}

async function stopConsumers() {
  stopping = true;
  const deadline = Date.now() + 10000;
  while (inflight > 0 && Date.now() < deadline) await sleep(50);
  await consumer?.quit().catch(() => {});
  consumer = null;
}

async function depth() {
  if (!redis.isReady()) return {};
  const out = {};
  for (const name of handlers.keys()) out[name] = await redis.getClient().llen(keyOf(name));
  return out;
}

module.exports = { define, enqueue, startConsumers, stopConsumers, depth };
