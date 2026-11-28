/**
 * Peak-hour scenarios against the load-balanced stack (docker-compose.scale.yml, nginx on :8080).
 *
 *   k6 run -e BASE=http://localhost:8080 scripts/load/k6-scenarios.js
 *   k6 run -e BASE=http://localhost:8080 -e SCENARIO=login scripts/load/k6-scenarios.js
 *
 *   login    — morning burst: OTP send + verify, then token refreshes (new phone numbers each time)
 *   booking  — booking ramp: estimate → book (cash) → cancel, so dispatch sees real SEARCHING rides
 *   browse   — app opens: app-config + categories (should be X-Cache: HIT at nginx)
 *
 * Needs OTP_DEV_MODE=true (code 123456). For one-machine runs set RATE_LIMIT_DISABLED=true,
 * since every virtual user shares your IP.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE || 'http://localhost:8080';
const only = __ENV.SCENARIO;
const json = { headers: { 'Content-Type': 'application/json' } };
const microCacheHits = new Counter('nginx_micro_cache_hits');

const all = {
  login: {
    executor: 'ramping-arrival-rate',
    exec: 'login',
    startRate: 5,
    timeUnit: '1s',
    preAllocatedVUs: 100,
    maxVUs: 1000,
    stages: [
      { duration: '30s', target: Number(__ENV.LOGIN_RATE || 50) },
      { duration: '1m', target: Number(__ENV.LOGIN_RATE || 50) },
      { duration: '15s', target: 0 },
    ],
  },
  booking: {
    executor: 'ramping-arrival-rate',
    exec: 'booking',
    startRate: 1,
    timeUnit: '1s',
    preAllocatedVUs: 100,
    maxVUs: 1000,
    stages: [
      { duration: '30s', target: Number(__ENV.BOOK_RATE || 45) },
      { duration: '2m', target: Number(__ENV.BOOK_RATE || 45) },
      { duration: '15s', target: 0 },
    ],
  },
  browse: {
    executor: 'constant-arrival-rate',
    exec: 'browse',
    rate: Number(__ENV.BROWSE_RATE || 500),
    timeUnit: '1s',
    duration: '2m',
    preAllocatedVUs: 200,
    maxVUs: 2000,
  },
};

export const options = {
  scenarios: only ? { [only]: all[only] } : all,
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{scenario:browse}': ['p(95)<50'],
    'http_req_duration{scenario:booking}': ['p(95)<400'],
    'http_req_duration{scenario:login}': ['p(95)<400'],
  },
};

const PICKUP = { lat: 21.2514, lng: 81.6296 };
const DROP = { lat: 21.2165, lng: 81.6431 };

function phoneFor() {
  return `9${String(Date.now() * 1000 + __VU * 37 + __ITER).slice(-9)}`;
}

function signIn() {
  const phone = phoneFor();
  http.post(`${BASE}/api/auth/otp/send`, JSON.stringify({ phone, role: 'CUSTOMER' }), json);
  const res = http.post(
    `${BASE}/api/auth/otp/verify`,
    JSON.stringify({ phone, code: '123456', role: 'CUSTOMER', deviceName: 'k6', platform: 'load' }),
    json
  );
  check(res, { 'verify 200': (r) => r.status === 200 });
  return res.json('data');
}

export function login() {
  const session = signIn();
  if (!session?.refreshToken) return;
  let refreshToken = session.refreshToken;
  for (let i = 0; i < 3; i++) {
    const r = http.post(`${BASE}/api/auth/refresh`, JSON.stringify({ refreshToken }), json);
    check(r, { 'refresh 200': (x) => x.status === 200 });
    refreshToken = r.json('data.refreshToken') || refreshToken;
  }
}

let token = null;
let categoryId = null;

export function booking() {
  if (!token) token = signIn()?.token;
  if (!token) return;
  const auth = { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
  if (!categoryId) categoryId = http.get(`${BASE}/api/categories`).json('data.0.id');
  const trip = { type: 'CITY_RIDE', categoryId, pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, dropLat: DROP.lat, dropLng: DROP.lng };

  check(http.post(`${BASE}/api/rides/estimate`, JSON.stringify(trip), auth), { 'estimate 200': (r) => r.status === 200 });
  const book = http.post(
    `${BASE}/api/rides`,
    JSON.stringify({ ...trip, paymentMethod: 'CASH', pickupAddress: 'k6 pickup', dropAddress: 'k6 drop' }),
    { headers: { ...auth.headers, 'Idempotency-Key': `k6-${__VU}-${__ITER}-${Date.now()}` } }
  );
  check(book, { 'book 201/200': (r) => r.status === 201 || r.status === 200 });
  const rideId = book.json('data.id');
  sleep(1);
  if (rideId) {
    http.post(`${BASE}/api/rides/${rideId}/status`, JSON.stringify({ status: 'CANCELLED', cancelReason: 'load test' }), auth);
  }
}

export function browse() {
  const cfg = http.get(`${BASE}/api/app-config`);
  check(cfg, { 'app-config 200': (r) => r.status === 200 });
  if (cfg.headers['X-Cache'] === 'HIT') microCacheHits.add(1);
  check(http.get(`${BASE}/api/categories`), { 'categories 200': (r) => r.status === 200 });
}
