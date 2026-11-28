/**
 * Transactional outbox.
 *
 *   await prisma.$transaction(async (tx) => {
 *     ...change money / ride...
 *     await outbox.add(tx, 'notify.user', { userId, title, body, data })
 *   })
 *
 * The event row commits or rolls back with the change, so a crash can never lose a
 * notification for money that moved (or send one for money that didn't). Worker processes
 * deliver events at least once; several workers can run (rows are claimed with SKIP LOCKED).
 */
const prisma = require('../config/db');
const config = require('../config');

const handlers = new Map();
const BATCH = 100;
const LOCK_SEC = 30;
const MAX_ATTEMPTS = 10;

let timer = null;
let running = false;
let app = null;
const stats = { delivered: 0, failed: 0, dead: 0 };

function define(type, handler) {
  handlers.set(type, handler);
}

/** `client` is the Prisma transaction the change runs in */
function add(client, type, payload, { delaySec = 0 } = {}) {
  return client.outboxEvent.create({
    data: { type, payload, ...(delaySec ? { availableAt: new Date(Date.now() + delaySec * 1000) } : {}) },
  });
}

async function claim() {
  return prisma.$queryRaw`
    UPDATE "OutboxEvent" SET "lockedUntil" = NOW() + make_interval(secs => ${LOCK_SEC}), "attempts" = "attempts" + 1
    WHERE "id" IN (
      SELECT "id" FROM "OutboxEvent"
      WHERE "sentAt" IS NULL AND "deadAt" IS NULL AND "availableAt" <= NOW()
        AND ("lockedUntil" IS NULL OR "lockedUntil" < NOW())
      ORDER BY "createdAt"
      LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id", "type", "payload", "attempts"`;
}

async function deliver(event) {
  const handler = handlers.get(event.type);
  try {
    if (!handler) throw new Error(`No handler for ${event.type}`);
    await handler(event.payload, { app, eventId: event.id });
    await prisma.outboxEvent.update({ where: { id: event.id }, data: { sentAt: new Date(), lockedUntil: null, lastError: null } });
    stats.delivered += 1;
  } catch (e) {
    const dead = event.attempts >= MAX_ATTEMPTS;
    const backoffSec = Math.min(600, 2 ** event.attempts);
    await prisma.outboxEvent
      .update({
        where: { id: event.id },
        data: {
          lockedUntil: null,
          lastError: String(e.message || e).slice(0, 500),
          ...(dead ? { deadAt: new Date() } : { availableAt: new Date(Date.now() + backoffSec * 1000) }),
        },
      })
      .catch(() => {});
    if (dead) {
      stats.dead += 1;
      console.error(`[outbox] ${event.type} ${event.id} gave up after ${event.attempts} attempts: ${e.message}`);
    } else {
      stats.failed += 1;
    }
  }
}

/** Delivers one batch; returns how many events were handled */
async function relayOnce() {
  const events = await claim();
  for (const e of events) await deliver(e);
  return events.length;
}

function startRelay(expressApp) {
  app = expressApp;
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // Drain quickly while there is a backlog, then idle at the poll interval
      while ((await relayOnce()) === BATCH);
    } catch (e) {
      console.warn('[outbox] relay error:', e.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, config.outbox.pollMs);
  timer.unref?.();
  console.log(`[outbox] relay every ${config.outbox.pollMs}ms`);
}

function stopRelay() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function pending() {
  const [waiting, dead] = await Promise.all([
    prisma.outboxEvent.count({ where: { sentAt: null, deadAt: null } }),
    prisma.outboxEvent.count({ where: { deadAt: { not: null }, sentAt: null } }),
  ]);
  return { waiting, dead, ...stats };
}

/** Housekeeping: delivered events are kept a week for debugging */
function purgeDelivered(days = 7) {
  return prisma.outboxEvent.deleteMany({ where: { sentAt: { lt: new Date(Date.now() - days * 86400000) } } });
}

// ---------- Built-in event types ----------

define('notify.user', ({ userId, title, body, data, opts }) =>
  require('./notificationService').notifyUser(userId, title, body, data || {}, opts || {})
);

/** Live update to every device of a user (e.g. wallet:updated), across realtime nodes via the Redis adapter */
define('socket.user', ({ userId, event, data }, { app: a }) => {
  const io = a?.get?.('io');
  if (io) io.to(`user:${userId}`).emit(event, data);
});

module.exports = { define, add, relayOnce, startRelay, stopRelay, pending, purgeDelivered, handlers };
