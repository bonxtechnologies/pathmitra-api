/**
 * Generic Redis cache helpers — routes, categories, idempotency, JWT blocklist.
 */

const crypto = require('crypto');
const config = require('../config');
const redis = require('../config/redis');

const ROUTE_TTL = () => Math.floor((config.routeCacheTtlMs || 1800000) / 1000);
const CATEGORIES_TTL = 300; // 5 min
const IDEMPOTENCY_TTL = 24 * 60 * 60;

async function getRoute(key) {
  return redis.getJson(key);
}

async function setRoute(key, value) {
  return redis.setJson(key, { ...value, cachedAt: Date.now() }, ROUTE_TTL());
}

async function getCategories() {
  return redis.getJson('cfg:categories');
}

async function setCategories(list) {
  return redis.setJson('cfg:categories', list, CATEGORIES_TTL);
}

/** Categories feed both the category list and the public app config (fares on the website) */
async function invalidateCategories() {
  await redis.del('cfg:app-config');
  return redis.del('cfg:categories');
}

const COUPONS_KEY = 'coupons:active:v1';
const COUPONS_TTL = 60; // passenger offer browse — short so usedCount stays fresh enough

async function getActiveCoupons() {
  return redis.getJson(COUPONS_KEY);
}

async function setActiveCoupons(list) {
  return redis.setJson(COUPONS_KEY, list, COUPONS_TTL);
}

async function invalidateActiveCoupons() {
  return redis.del(COUPONS_KEY);
}

/** Revoke JWT until natural expiry (hash of token). */
async function blockToken(token, ttlSec = 7 * 24 * 60 * 60) {
  const hash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
  return redis.set(`bl:jwt:${hash}`, '1', ttlSec);
}

async function isTokenBlocked(token) {
  if (!token) return false;
  const hash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
  return redis.exists(`bl:jwt:${hash}`);
}

async function getIdempotent(key) {
  return redis.getJson(`idem:${key}`);
}

async function setIdempotent(key, payload) {
  return redis.setJson(`idem:${key}`, payload, IDEMPOTENCY_TTL);
}

module.exports = {
  getRoute,
  setRoute,
  getCategories,
  setCategories,
  invalidateCategories,
  getActiveCoupons,
  setActiveCoupons,
  invalidateActiveCoupons,
  blockToken,
  isTokenBlocked,
  getIdempotent,
  setIdempotent,
  ROUTE_TTL,
};
