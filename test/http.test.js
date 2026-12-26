/**
 * HTTP-level tests with Prisma stubbed — no database required.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-http-tests-only-0123456789';
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
process.env.REDIS_URL = '';
process.env.AWS_S3_BUCKET = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const prisma = require('../src/config/db');
const { signToken } = require('../src/utils/jwt');

const users = {
  cust: { id: 'u-cust', role: 'CUSTOMER', isActive: true, customer: { id: 'c-1' }, driver: null, admin: null },
  other: { id: 'u-other', role: 'CUSTOMER', isActive: true, customer: { id: 'c-2' }, driver: null, admin: null },
  drv: { id: 'u-drv', role: 'DRIVER', isActive: true, customer: null, driver: { id: 'd-1', kycStatus: 'APPROVED' }, admin: null },
  plain: { id: 'u-plain', phone: '9000000001', role: 'CUSTOMER', isActive: true, customer: { id: 'c-3' }, driver: null, admin: null, wallet: {} },
  admin: { id: 'u-admin', phone: '9000000002', role: 'ADMIN', isActive: true, customer: null, driver: null, admin: { id: 'a-1', permissions: ['pricing.edit'] }, wallet: {} },
  blocked: { id: 'u-blocked', phone: '9000000003', role: 'CUSTOMER', isActive: false, customer: { id: 'c-4' }, driver: null, admin: null },
  busy: { id: 'u-busy', phone: '9000000004', role: 'CUSTOMER', isActive: true, customer: { id: 'c-busy' }, driver: null, admin: null, wallet: { balance: 0 } },
  rich: { id: 'u-rich', phone: '9000000005', role: 'CUSTOMER', isActive: true, customer: { id: 'c-rich' }, driver: null, admin: null, wallet: { balance: 150 } },
  gone: { id: 'u-gone', phone: '9000000006', role: 'CUSTOMER', isActive: true, customer: { id: 'c-gone' }, driver: null, admin: null, wallet: { balance: 0 } },
};
const created = [];
const ride = {
  id: 'r-1', status: 'ASSIGNED', customerId: 'c-1', driverId: 'd-1',
  customer: { userId: 'u-cust' }, driver: { userId: 'u-drv' },
};

prisma.user.findUnique = async ({ where }) =>
  Object.values(users).find((u) => (where.id ? u.id === where.id : u.phone === where.phone)) || null;
prisma.user.create = async ({ data }) => {
  const u = { id: `u-new-${created.length}`, isActive: true, customer: { id: 'c-new' }, driver: null, admin: null, wallet: {}, ...data };
  created.push(u);
  users[u.id] = u;
  return u;
};
prisma.ride.findUnique = async ({ where }) => (where.id === ride.id ? { ...ride } : null);
prisma.ride.count = async ({ where }) => (where.OR?.some((o) => o.customerId === 'c-busy') ? 1 : 0);
const deletions = [];
const audits = [];
prisma.$transaction = async (fn) =>
  fn({
    $executeRaw: async () => 1,
    user: { update: async (args) => deletions.push(['user', args]) },
    customer: { update: async (args) => deletions.push(['customer', args]) },
    driver: { update: async (args) => deletions.push(['driver', args]) },
    driverBankAccount: { deleteMany: async (args) => deletions.push(['bank', args]) },
    kycDocument: { deleteMany: async (args) => deletions.push(['kyc', args]) },
    notification: { deleteMany: async (args) => deletions.push(['notification', args]) },
    emergencyContact: { deleteMany: async (args) => deletions.push(['contacts', args]) },
    auditLog: {
      findFirst: async () => audits.at(-1)?.data || null,
      create: async (args) => audits.push(args),
    },
  });
prisma.routeBooking.count = async () => 0;
prisma.routeTrip.count = async () => 0;
const sessions = { 's-admin': { id: 's-admin', userId: 'u-admin', revokedAt: null, lastSeenAt: new Date() } };
prisma.adminSession.create = async ({ data }) => {
  const s = { id: `s-${Object.keys(sessions).length}`, revokedAt: null, lastSeenAt: new Date(), ...data };
  sessions[s.id] = s;
  return s;
};
prisma.adminSession.findUnique = async ({ where }) => sessions[where.id] || null;
const deviceSessions = {};
prisma.deviceSession.create = async ({ data }) => {
  const s = { id: `ds-${Object.keys(deviceSessions).length}`, revokedAt: null, ...data };
  deviceSessions[s.id] = s;
  return s;
};
prisma.deviceSession.findUnique = async ({ where }) => deviceSessions[where.id] || null;
prisma.deviceSession.findMany = async ({ where }) =>
  Object.values(deviceSessions).filter((s) => s.userId === where.userId && !s.revokedAt);
prisma.deviceSession.updateMany = async ({ where, data }) => {
  const hit = Object.values(deviceSessions).filter((s) => (where.id?.in ? where.id.in.includes(s.id) : s.id === where.id));
  hit.forEach((s) => Object.assign(s, data));
  return { count: hit.length };
};
prisma.adminSession.update = async ({ where, data }) => Object.assign(sessions[where.id], data);
prisma.adminSession.updateMany = async ({ where, data }) => {
  const row = sessions[where.id];
  if (!row || row.revokedAt) return { count: 0 };
  if (where.refreshHash && row.refreshHash !== where.refreshHash) return { count: 0 };
  if (where.prevHash && row.prevHash !== where.prevHash) return { count: 0 };
  Object.assign(row, data);
  return { count: 1 };
};
prisma.systemSetting.findUnique = async ({ where }) =>
  where.key === 'brand' ? { key: 'brand', value: { supportPhone: '1800-111-222', injected: 'nope' } } : null;
prisma.systemSetting.findMany = async () => [
  { key: 'brand', value: { supportPhone: '1800-111-222', injected: 'nope' }, updatedAt: new Date() },
  { key: 'announcement', value: { active: true, text: 'Monsoon offer live', places: ['web', 'hack'] }, updatedAt: new Date() },
];
prisma.vehicleCategory.findMany = async () => [
  { slug: 'bike', name: 'Bike', minFare: 30, perKmRate: 9, waitFreeMin: 3, waitPerMin: 1, outstationSlabs: [{ upToKm: 100, fare: 900 }], commissionPct: 4, isActive: true, updatedAt: new Date() },
];
prisma.pickupPoint.findMany = async () => [{ city: 'Raipur' }];
prisma.driver.findMany = async () => [{ city: 'Bilaspur' }];
const soon = new Date(Date.now() + 86400000);
prisma.coupon.findMany = async () => [
  { code: 'LIVE10', description: 'Ten off', discountType: 'FLAT', discountValue: 10, maxDiscount: null, minFare: 0, validTo: soon, usageLimit: 5, usedCount: 1 },
  { code: 'USEDUP', description: '', discountType: 'FLAT', discountValue: 10, maxDiscount: null, minFare: 0, validTo: soon, usageLimit: 3, usedCount: 3 },
];
require('../src/services/otpStore').verify = async (phone) => ({
  ok: true,
  role: String(phone) === '9000000002' ? 'ADMIN' : 'CUSTOMER',
});

const { app } = require('../src/server');
const auth = (u) => {
  const dsid = `ds-${u.id}`;
  deviceSessions[dsid] = {
    id: dsid,
    userId: u.id,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 86400000),
  };
  return { Authorization: `Bearer ${signToken({ sub: u.id, role: u.role, dsid })}` };
};
/** Admin panel token (carries an AdminSession id) */
const panel = (u, sid = 's-admin') => ({ Authorization: `Bearer ${signToken({ sub: u.id, role: u.role, sid })}` });

test('GET /health responds without auth', async () => {
  const res = await request(app).get('/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.service, 'pathmitra-api');
  assert.ok(res.headers['x-request-id']);
});

test('GET /health hides internals from public clients', async () => {
  const res = await request(app).get('/health').set('X-Forwarded-For', '8.8.8.8');
  assert.equal(res.status, 200);
  assert.equal(res.body.service, 'pathmitra-api');
  assert.equal(res.body.pid, undefined);
  assert.equal(res.body.redis, undefined);
  assert.equal(res.body.env, undefined);
});

test('unknown API route returns JSON 404', async () => {
  const res = await request(app).get('/api/does-not-exist');
  assert.equal(res.status, 404);
  assert.equal(res.body.success, false);
});

test('protected routes require a token', async () => {
  const res = await request(app).post('/api/uploads/presign').send({ contentType: 'image/jpeg' });
  assert.equal(res.status, 401);
});

test('webhook rejects a bad signature', async () => {
  const res = await request(app)
    .post('/api/payments/razorpay/webhook')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', 'nope')
    .send('{"event":"payment.captured"}');
  assert.equal(res.status, 400);
});

test('a stranger cannot read or change someone else\'s ride', async () => {
  const read = await request(app).get('/api/rides/r-1').set(auth(users.other));
  assert.equal(read.status, 403);
  const change = await request(app).post('/api/rides/r-1/status').set(auth(users.other)).send({ status: 'CANCELLED' });
  assert.equal(change.status, 403);
});

test('a passenger can only cancel, not complete, their ride', async () => {
  const res = await request(app).post('/api/rides/r-1/status').set(auth(users.cust)).send({ status: 'COMPLETED' });
  assert.equal(res.status, 403);
});

test('admins can view a ride but never start, complete or cancel it', async () => {
  users.viewer = { id: 'u-viewer', phone: '9000000077', role: 'ADMIN', isActive: true, customer: null, driver: null, admin: { id: 'a-v', permissions: ['rides.view'] } };
  sessions['s-viewer'] = { id: 's-viewer', userId: 'u-viewer', revokedAt: null, lastSeenAt: new Date() };
  const view = await request(app).get('/api/rides/r-1').set(panel(users.viewer, 's-viewer'));
  assert.notEqual(view.status, 403);
  for (const status of ['IN_PROGRESS', 'COMPLETED', 'CANCELLED']) {
    const res = await request(app).post('/api/rides/r-1/status').set(panel(users.viewer, 's-viewer')).send({ status });
    assert.equal(res.status, 403, status);
  }
});

test('OTP requests reject numbers that are not Indian mobiles', async () => {
  const res = await request(app).post('/api/auth/otp/send').send({ phone: '12345' });
  assert.equal(res.status, 400);
});

test('partner presign issues a local upload URL scoped to their driver id', async () => {
  const res = await request(app)
    .post('/api/uploads/presign')
    .set(auth(users.drv))
    .send({ purpose: 'KYC', docType: 'PAN', contentType: 'image/webp', size: 1234 });
  assert.equal(res.status, 200);
  assert.ok(res.body.data.fileUrl.startsWith('local://kyc/d-1/PAN/'));
});

test('admin login refuses phones that are not admin accounts', async () => {
  const res = await request(app).post('/api/auth/admin/otp/verify').send({ phone: '9000000001', code: '111111' });
  assert.equal(res.status, 400);
  const unknown = await request(app).post('/api/auth/admin/otp/verify').send({ phone: '9000000099', code: '111111' });
  assert.equal(unknown.status, 400);
});

test('existing admins can log in to the admin panel', async () => {
  const res = await request(app).post('/api/auth/admin/otp/verify').send({ phone: '9000000002', code: '111111' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.user.role, 'ADMIN');
  assert.deepEqual(res.body.data.user.permissions, ['pricing.edit']);
  assert.equal(res.body.data.user.isOwner, false);
  assert.ok(res.body.data.token);
  assert.match(res.body.data.refreshToken, /^s-.+\..+/);
  assert.ok(res.body.data.expiresIn > 0);
  assert.ok(audits.some((a) => a.data.action === 'ADMIN_LOGIN' && a.data.hash));

  const refreshed = await request(app).post('/api/auth/admin/refresh').send({ refreshToken: res.body.data.refreshToken });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.body.data.token);
  assert.notEqual(refreshed.body.data.refreshToken, res.body.data.refreshToken);

  const panelAgain = await request(app)
    .get('/api/admin/categories')
    .set({ Authorization: `Bearer ${refreshed.body.data.token}` });
  assert.equal(panelAgain.status, 200);
});

test('admin routes need an admin panel session, not just an admin role', async () => {
  const appToken = await request(app).get('/api/admin/categories').set(auth(users.admin));
  assert.equal(appToken.status, 403);
  sessions['s-old'] = { id: 's-old', userId: 'u-admin', revokedAt: new Date(), lastSeenAt: new Date() };
  const revoked = await request(app).get('/api/admin/categories').set(panel(users.admin, 's-old'));
  assert.equal(revoked.status, 401);
  sessions['s-idle'] = { id: 's-idle', userId: 'u-admin', revokedAt: null, lastSeenAt: new Date(Date.now() - 48 * 3600 * 1000) };
  const idle = await request(app).get('/api/admin/categories').set(panel(users.admin, 's-idle'));
  assert.equal(idle.status, 401);
});

test('audit entries are hash-chained', async () => {
  const before = audits.length;
  const auditService = require('../src/services/auditService');
  await auditService.record({ userId: 'u-admin', role: 'ADMIN' }, { action: 'A', entity: 'X' });
  await auditService.record({ userId: 'u-admin', role: 'ADMIN' }, { action: 'B', entity: 'X' });
  const [a, b] = audits.slice(before).map((x) => x.data);
  assert.ok(a.hash && b.hash);
  assert.equal(b.prevHash, a.hash);
  assert.ok(b.createdAt > a.createdAt);
});

test('app login cannot self-assign an admin role', async () => {
  const res = await request(app).post('/api/auth/otp/verify').send({ phone: '9000000050', code: '111111', role: 'SUPER_ADMIN' });
  assert.equal(res.status, 200);
  assert.equal(created.at(-1).role, 'CUSTOMER');
});

test('app login returns a short access token bound to a device, refreshable once per token', async () => {
  const res = await request(app)
    .post('/api/auth/otp/verify')
    .send({ phone: '9000000051', code: '111111', deviceName: 'Pixel 8', platform: 'android' });
  assert.equal(res.status, 200);
  const { token, refreshToken, sessionId } = res.body.data;
  assert.ok(refreshToken.startsWith(`${sessionId}.`));
  const claims = require('../src/utils/jwt').verifyToken(token);
  assert.equal(claims.dsid, sessionId);
  assert.ok(claims.exp - claims.iat <= 15 * 60);
  assert.equal(deviceSessions[sessionId].deviceName, 'Pixel 8');

  const me = await request(app).get('/api/auth/me').set({ Authorization: `Bearer ${token}` });
  assert.equal(me.status, 200);

  const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.body.data.refreshToken, refreshToken);

  const junk = await request(app).post('/api/auth/refresh').send({ refreshToken: 'nope.nope' });
  assert.equal(junk.status, 401);
  assert.equal(junk.body.code, 'REFRESH_INVALID');

  // Signing out this device kills its access token straight away
  await request(app).post('/api/auth/logout').set({ Authorization: `Bearer ${refreshed.body.data.token}` });
  const after = await request(app).get('/api/auth/me').set({ Authorization: `Bearer ${refreshed.body.data.token}` });
  assert.equal(after.status, 401);
});

test('expired access tokens get a TOKEN_EXPIRED code so apps know to refresh', async () => {
  const jwt = require('jsonwebtoken');
  const old = jwt.sign({ sub: users.cust.id, role: 'CUSTOMER', exp: Math.floor(Date.now() / 1000) - 5 }, process.env.JWT_SECRET);
  const res = await request(app).get('/api/auth/me').set({ Authorization: `Bearer ${old}` });
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'TOKEN_EXPIRED');
});

test('/metrics is not served to public addresses', async () => {
  const spoofed = await request(app).get('/metrics').set('X-Forwarded-For', '10.0.0.8');
  const local = await request(app).get('/metrics');
  const publicClient = await request(app).get('/metrics').set('X-Forwarded-For', '8.8.8.8');
  assert.equal(local.status, 200);
  assert.match(local.text, /http_requests_total/);
  assert.equal(spoofed.status, 200);
  assert.equal(publicClient.status, 404);
});

test('suspended users cannot log in', async () => {
  const res = await request(app).post('/api/auth/otp/verify').send({ phone: '9000000003', code: '111111' });
  assert.equal(res.status, 403);
});

test('/api/rides/mine returns nothing for accounts without a rider/partner profile', async () => {
  const res = await request(app).get('/api/rides/mine').set(auth(users.admin));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, []);
});

test('admins without the permission cannot grant admin access or change settings', async () => {
  const grant = await request(app).post('/api/admin/admins').set(panel(users.admin)).send({ phone: '9876543210', owner: true });
  assert.equal(grant.status, 403);
  const setting = await request(app).put('/api/admin/settings/fees').set(panel(users.admin)).send({ value: {} });
  assert.equal(setting.status, 403);
  const kyc = await request(app).post('/api/admin/drivers/d-1/kyc').set(panel(users.admin)).send({ status: 'APPROVED' });
  assert.equal(kyc.status, 403);
  const asCustomer = await request(app).get('/api/admin/admins').set(auth(users.cust));
  assert.equal(asCustomer.status, 403);
});

test('app-config is public and only exposes known brand keys', async () => {
  const res = await request(app).get('/api/app-config');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.supportPhone, '1800-111-222');
  assert.equal(res.body.data.injected, undefined);
  assert.ok(res.body.data.termsUrl);
  assert.equal(typeof res.body.data.minWithdrawal, 'number');
  assert.deepEqual(res.body.data.cities, ['Bilaspur', 'Raipur']);
  assert.deepEqual(res.body.data.announcement.places, ['web']);
  assert.equal(res.body.data.services[0].commissionPct, undefined);
  assert.deepEqual(res.body.data.services[0].waiting, { freeMin: 3, perMin: 1 });
  assert.ok(res.body.data.version);
});

test('coupon list hides exhausted coupons and usage counters', async () => {
  const unauth = await request(app).get('/api/coupons');
  assert.equal(unauth.status, 401);
  const res = await request(app).get('/api/coupons').set(auth(users.cust));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.map((c) => c.code), ['LIVE10']);
  assert.equal(res.body.data[0].usedCount, undefined);
});

test('account deletion is refused for admins, open rides and unrefunded wallets', async () => {
  const admin = await request(app).delete('/api/auth/me').set(auth(users.admin));
  assert.equal(admin.status, 403);
  const busy = await request(app).delete('/api/auth/me').set(auth(users.busy));
  assert.equal(busy.status, 409);
  const rich = await request(app).delete('/api/auth/me').set(auth(users.rich));
  assert.equal(rich.status, 409);
  assert.equal(deletions.length, 0);
});

test('deleting an account anonymises the user and revokes the token', async () => {
  const headers = auth(users.gone);
  const res = await request(app).delete('/api/auth/me').set(headers);
  assert.equal(res.status, 200);
  const userUpdate = deletions.find(([kind]) => kind === 'user')[1];
  assert.equal(userUpdate.data.phone, null);
  assert.equal(userUpdate.data.isActive, false);
  assert.ok(audits.some((a) => a.data.action === 'ACCOUNT_DELETED'));
  const after = await request(app).get('/api/auth/me').set(headers);
  assert.equal(after.status, 401);
});

test('only partners can read partner ratings', async () => {
  const res = await request(app).get('/api/drivers/ratings').set(auth(users.cust));
  assert.equal(res.status, 403);
});

test('commission must be a number between 0 and 50', async () => {
  for (const commissionPct of ['', 'abc', -1, 75]) {
    const res = await request(app).patch('/api/admin/categories/cat-1/commission').set(panel(users.admin)).send({ commissionPct });
    assert.equal(res.status, 400, `commissionPct=${commissionPct}`);
  }
});

test('partners cannot register a vehicle with an unknown category', async () => {
  prisma.vehicleCategory.findUnique = async () => null;
  const res = await request(app).post('/api/drivers/vehicle').set(auth(users.drv)).send({ categoryId: 'bike', plateNumber: 'DL1AB1234' });
  assert.equal(res.status, 400);
});

test('job offers are filtered by vehicle type and distance and hide passenger phone numbers', async () => {
  prisma.driver.findUnique = async () => ({
    id: 'd-1', kycStatus: 'APPROVED', currentLat: 28.61, currentLng: 77.21,
    vehicles: [{ id: 'v-1', categoryId: 'cat-bike' }],
  });
  let queried;
  prisma.ride.findMany = async (args) => {
    queried = args;
    return [
      { id: 'near', type: 'CITY_RIDE', pickupLat: 28.62, pickupLng: 77.22, customer: { user: { name: 'Asha' } } },
      { id: 'far', type: 'CITY_RIDE', pickupLat: 19.07, pickupLng: 72.87, customer: { user: { name: 'Ravi' } } },
    ];
  };
  require('../src/services/dispatchService').hasExclusiveOffer = async (rideId) => rideId === 'near';
  const res = await request(app).get('/api/drivers/nearby-requests').set(auth(users.drv));
  assert.equal(res.status, 200);
  assert.equal(queried.where.categoryId, 'cat-bike');
  assert.equal(queried.include.customer.select.user.select.phone, undefined);
  assert.deepEqual(res.body.data.map((r) => r.id), ['near']);
});

test('passengers cannot request KYC upload URLs', async () => {
  const res = await request(app)
    .post('/api/uploads/presign')
    .set(auth(users.cust))
    .send({ purpose: 'KYC', contentType: 'image/jpeg' });
  assert.equal(res.status, 403);
});
