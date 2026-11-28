/**
 * Load test for the requests every passenger makes most often.
 *
 *   brew install k6
 *   # .env.dev: RATE_LIMIT_DISABLED=true, OTP_DEV_MODE=true; start the API
 *   k6 run scripts/load/k6-hot-paths.js
 *   k6 run -e BASE=http://localhost:4000 -e VUS=500 -e DURATION=2m scripts/load/k6-hot-paths.js
 *
 * Each virtual user signs in once (OTP dev code) and then loops: app config, profile,
 * categories, a fare estimate, nearby partners and a route-trip search.
 * Watch p(95) latency and the error rate; GET /health/ready shows queue depth.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.BASE || 'http://localhost:4000';
const VUS = Number(__ENV.VUS || 100);

export const options = {
  scenarios: {
    passengers: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: VUS },
        { duration: __ENV.DURATION || '1m', target: VUS },
        { duration: '15s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<300'],
  },
};

const json = { headers: { 'Content-Type': 'application/json' } };
// Around Raipur / Bilaspur, matching the seeded boarding points
const PICKUP = { lat: 21.2514, lng: 81.6296 };
const DROP = { lat: 21.2165, lng: 81.6431 };

function login(vu) {
  const phone = `98${String(10000000 + vu).slice(-8)}`;
  http.post(`${BASE}/api/auth/otp/send`, JSON.stringify({ phone, role: 'CUSTOMER' }), json);
  const res = http.post(`${BASE}/api/auth/otp/verify`, JSON.stringify({ phone, code: '123456', role: 'CUSTOMER' }), json);
  return res.json('data.token');
}

let token = null;
let categoryId = null;

export default function () {
  if (!token) {
    token = login(__VU);
    if (!token) {
      sleep(1);
      return;
    }
  }
  const auth = { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };

  check(http.get(`${BASE}/api/app-config`), { 'app-config 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/api/auth/me`, auth), { 'me 200': (r) => r.status === 200 });

  const cats = http.get(`${BASE}/api/categories`);
  check(cats, { 'categories 200': (r) => r.status === 200 });
  if (!categoryId) categoryId = cats.json('data.0.id');

  if (categoryId) {
    const est = http.post(
      `${BASE}/api/rides/estimate`,
      JSON.stringify({ type: 'CITY_RIDE', categoryId, pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, dropLat: DROP.lat, dropLng: DROP.lng }),
      auth
    );
    check(est, { 'estimate 200': (r) => r.status === 200 });
  }

  check(http.get(`${BASE}/api/rides/nearby?lat=${PICKUP.lat}&lng=${PICKUP.lng}`, auth), { 'nearby 200': (r) => r.status === 200 });

  const q = `fromLat=22.0797&fromLng=82.1409&toLat=21.2465&toLng=81.661&seats=1`;
  check(http.get(`${BASE}/api/route-trips/search?${q}`, auth), { 'route search 200': (r) => r.status === 200 });

  sleep(1 + Math.random());
}
