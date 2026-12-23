#!/usr/bin/env node
require('../src/config/loadEnv');
const otpStore = require('../src/services/otpStore');
const authService = require('../src/services/authService');
const redis = require('../src/config/redis');

(async () => {
  // Wait for redis connect (same as server boot)
  if (typeof redis.connectRedis === 'function') {
    await redis.connectRedis().catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 500));

  const phone = process.argv[2] || '9999999999';
  console.log('redis mode', redis.getMode?.() || '?', 'ready', redis.isReady?.());

  const sent = await authService.sendOtp(phone, 'ADMIN');
  console.log('sendOtp', sent);

  const stored = await redis.getJson(`otp:${phone}`);
  console.log('stored', stored ? { hasHash: !!stored.codeHash, role: stored.role } : null);

  const code = sent.otp || '123456';
  try {
    const login = await authService.adminLogin(phone, code, { ip: '127.0.0.1' });
    console.log('adminLogin OK', { userId: login.user?.id, role: login.user?.role, phone: login.user?.phone });
  } catch (e) {
    console.error('adminLogin FAIL', e.message, e.status);
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
