/**
 * Scale / resilience pieces: circuit breaker, refresh-token rotation, queued OTP sealing, metrics.
 * Prisma is stubbed and Redis runs in memory — no services needed.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-scale-tests-only-0123456789';
process.env.REDIS_URL = '';
process.env.REDIS_CACHE_URL = '';
process.env.PARTNER_SINGLE_DEVICE = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/config/db');
const breaker = require('../src/lib/breaker');
const { toSeconds } = require('../src/utils/duration');
const { verifyToken } = require('../src/utils/jwt');

// --- in-memory DeviceSession table ---
const rows = new Map();
let seq = 0;
const matches = (r, where = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('not' in v) return r[k] !== v.not;
      if ('in' in v) return v.in.includes(r[k]);
      if ('gt' in v) return r[k] > v.gt;
      return true;
    }
    return r[k] === v;
  });
prisma.deviceSession.create = async ({ data }) => {
  const row = { id: `ds-${++seq}`, createdAt: new Date(), lastUsedAt: new Date(), revokedAt: null, prevHash: null, ...data };
  rows.set(row.id, row);
  return { ...row };
};
prisma.deviceSession.findUnique = async ({ where }) => (rows.has(where.id) ? { ...rows.get(where.id) } : null);
prisma.deviceSession.findMany = async ({ where }) => [...rows.values()].filter((r) => matches(r, where)).map((r) => ({ ...r }));
prisma.deviceSession.updateMany = async ({ where, data }) => {
  const hit = [...rows.values()].filter((r) => matches(r, where));
  hit.forEach((r) => Object.assign(r, data));
  return { count: hit.length };
};
prisma.user.findUnique = async ({ where }) => ({ id: where.id, role: 'DRIVER', isActive: true });

const devices = require('../src/services/deviceSessionService');
const { seal, unseal } = require('../src/services/otpStore');

test('durations parse to seconds', () => {
  assert.equal(toSeconds('15m'), 900);
  assert.equal(toSeconds('7d'), 604800);
  assert.equal(toSeconds('90'), 90);
  assert.equal(toSeconds('soon', 42), 42);
});

test('breaker opens after repeated failures, then lets one trial call through', async () => {
  breaker.reset();
  const boom = () => Promise.reject(new Error('down'));
  for (let i = 0; i < 5; i++) await assert.rejects(breaker.run('t', boom, 1000, { failures: 5, openMs: 50 }));
  await assert.rejects(breaker.run('t', () => Promise.resolve('ok'), 1000), breaker.BreakerOpenError);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await breaker.run('t', () => Promise.resolve('ok'), 1000), 'ok');
  assert.equal(breaker.stats().find((c) => c.name === 't').state, 'closed');
});

test('breaker times out slow calls and does not count 4xx-style errors', async () => {
  breaker.reset();
  await assert.rejects(breaker.run('slow', () => new Promise((r) => setTimeout(r, 200)), 20), /timed out/);
  const clientError = () => Promise.reject(Object.assign(new Error('bad request'), { countsAsFailure: false }));
  for (let i = 0; i < 10; i++) await assert.rejects(breaker.run('c', clientError, 1000, { failures: 2 }));
  assert.equal(breaker.stats().find((c) => c.name === 'c').state, 'closed');
});

test('queued OTP codes are sealed, not plain, and round-trip', () => {
  const sealed = seal('482913');
  assert.ok(!sealed.includes('482913'));
  assert.equal(unseal(sealed), '482913');
  assert.throws(() => unseal(sealed.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))));
});

test('refresh rotates the token; replaying an old one after the grace window revokes the device', async () => {
  const user = { id: 'u-1', role: 'CUSTOMER' };
  const first = await devices.start(user, 'CUSTOMER', { deviceName: 'Pixel', platform: 'android' });
  assert.equal(verifyToken(first.token).dsid, first.sessionId);
  assert.ok(first.expiresIn <= 900);

  const second = await devices.refresh(first.refreshToken);
  assert.notEqual(second.refreshToken, first.refreshToken);

  // Same old token within the grace window (parallel requests): identical answer, no revoke
  const again = await devices.refresh(first.refreshToken);
  assert.equal(again.refreshToken, second.refreshToken);

  // After the grace window the old token is a stolen copy
  const redis = require('../src/config/redis');
  const hash = require('crypto').createHash('sha256').update(first.refreshToken.split('.')[1]).digest('hex');
  await redis.del(`auth:rt-grace:${first.sessionId}:${hash}`);
  rows.get(first.sessionId).lastUsedAt = new Date(Date.now() - 301 * 1000);
  await assert.rejects(devices.refresh(first.refreshToken), /Sign in again/);
  assert.ok(rows.get(first.sessionId).revokedAt, 'device session revoked');
  await assert.rejects(devices.refresh(second.refreshToken), /Sign in again/);
});

test('a partner signing in on a new phone signs out the old one', async () => {
  const user = { id: 'u-drv', role: 'DRIVER' };
  const a = await devices.start(user, 'DRIVER', { deviceName: 'Old phone' });
  const b = await devices.start(user, 'DRIVER', { deviceName: 'New phone' });
  assert.equal(rows.get(a.sessionId).revokedReason, 'NEW_DEVICE');
  assert.equal(rows.get(b.sessionId).revokedAt, null);
  await assert.rejects(devices.refresh(a.refreshToken), /Sign in again/);
});

test('metrics render request counts and latency buckets', async () => {
  const metrics = require('../src/lib/metrics');
  const EventEmitter = require('events');
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  const req = { method: 'GET', baseUrl: '/api/rides', route: { path: '/:id' }, id: 'rid-1' };
  metrics.middleware(req, res, () => {});
  res.emit('finish');
  const text = metrics.render({ sockets: 3, queues: { 'push.user': 2 }, breakers: breaker.stats() });
  assert.match(text, /http_requests_total\{method="GET",route="\/api\/rides\/:id",status="200"\} 1/);
  assert.match(text, /http_request_duration_seconds_count\{route="\/api\/rides\/:id"\} 1/);
  assert.match(text, /socketio_connected 3/);
  assert.match(text, /queue_depth\{queue="push.user"\} 2/);
});
