const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePhone } = require('../src/utils/phone');
const { validateSetting, isSafeLink } = require('../src/lib/settingsValidation');
const { RIDE_PUBLIC_INCLUDE, PARTY_USER } = require('../src/lib/publicShapes');

test('every spelling of a mobile number becomes the same 10 digits', () => {
  for (const v of ['9876543210', '+91 98765 43210', '919876543210', '098765-43210', ' 98765.43210 ']) {
    assert.equal(normalizePhone(v), '9876543210', v);
  }
  for (const v of ['12345', '1234567890', '+1 415 555 0100', '', null, 'abc']) {
    assert.equal(normalizePhone(v), null, String(v));
  }
});

test('settings links must be https or a site path', () => {
  assert.ok(isSafeLink('https://pathmitraindia.com/offer'));
  assert.ok(isSafeLink('/services'));
  for (const v of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', 'http://pathmitra.in']) {
    assert.equal(isSafeLink(v), false, v);
  }
  assert.throws(() => validateSetting('announcement', { text: 'Hi', link: 'javascript:alert(1)' }), /https/);
  assert.throws(() => validateSetting('brand', { facebookUrl: 'javascript:alert(1)' }), /https/);
  assert.throws(() => validateSetting('brand', { supportEmail: '<script>' }), /email/);
  assert.doesNotThrow(() => validateSetting('brand', { websiteUrl: 'https://pathmitraindia.com', supportPhone: '1800-111-222' }));
  assert.throws(() => validateSetting('fees', { blob: 'x'.repeat(50 * 1024) }), /too large/);
});

test('ride payloads never carry bank, KYC, push-token or email fields', () => {
  const partner = RIDE_PUBLIC_INCLUDE.driver.select;
  for (const f of ['bankAccountNo', 'bankIfsc', 'bankAccountName', 'kycRemarks', 'currentLat']) {
    assert.equal(partner[f], undefined, f);
  }
  for (const f of ['fcmToken', 'email', 'wallet']) {
    assert.equal(PARTY_USER.select[f], undefined, f);
  }
});

test('publicDriver masks PAN and bank and drops push tokens', () => {
  const { publicDriver, publicUser } = require('../src/utils/aadhaar');
  const driver = publicDriver({
    aadhaarHash: 'secret-hash',
    panNumber: 'ABCDE1234F',
    bankAccountNo: '50100234567890',
    fcmToken: 'push-secret',
    user: { id: 'u1', name: 'Pat', fcmToken: 'nested-push' },
  });
  assert.equal(driver.aadhaarHash, undefined);
  assert.equal(driver.fcmToken, undefined);
  assert.equal(driver.panNumber, 'ABCDE****F');
  assert.equal(driver.bankAccountNo, 'XXXXXXXXXX7890');
  assert.equal(driver.user.fcmToken, undefined);
  const user = publicUser({ id: 'u1', fcmToken: 'push-secret', googleId: null, phone: '9000000001' });
  assert.equal(user.fcmToken, undefined);
});

test('partner ride offers never include the start PIN', () => {
  const { presentOffer, stripSecrets } = require('../src/lib/ridePresent');
  const ride = { id: 'r1', startPin: '4321', receiverPhone: '9000000001', customer: { user: { name: 'Asha' } } };
  assert.equal(presentOffer(ride).startPin, undefined);
  assert.equal(presentOffer(ride).receiverPhone, undefined);
  assert.equal(stripSecrets(ride).startPin, undefined);
});

test('adminDriver strips aadhaarHash, masks PAN/bank, and drops storage refs in KYC remarks', () => {
  const { adminDriver, adminCustomer } = require('../src/utils/aadhaar');
  const out = adminDriver({
    aadhaarHash: 'secret-hash',
    panNumber: 'ABCDE1234F',
    bankAccountNo: '50100234567890',
    kycDocuments: [
      {
        fileUrl: 's3://bucket/kyc/1/front.jpg',
        remarks: 'Blurred; BACK|s3://bucket/kyc/1/back.jpg; PHOTOS|s3://a,s3://b',
        viewUrl: 'https://signed.example/front',
      },
    ],
    withdrawals: [{ bankAccountNo: '998877665544' }],
  });
  assert.equal(out.aadhaarHash, undefined);
  assert.equal(out.panNumber, 'ABCDE****F');
  assert.equal(out.bankAccountNo, 'XXXXXXXXXX7890');
  assert.equal(out.kycDocuments[0].fileUrl, undefined);
  assert.equal(out.kycDocuments[0].remarks, 'Blurred');
  assert.equal(out.withdrawals[0].bankAccountNo, 'XXXXXXXX5544');
  assert.equal(adminCustomer({ aadhaarHash: 'x', aadhaarLast4: '1234' }).aadhaarHash, undefined);
});

test('avatar storage refs must match purpose and owner', () => {
  const storage = require('../src/services/storageService');
  assert.equal(
    storage.isOwnedReference('local://avatar/user-1/photo.jpg', { purpose: 'AVATAR', ownerId: 'user-1' }),
    true
  );
  assert.equal(
    storage.isOwnedReference('local://kyc/user-1/aadhaar.jpg', { purpose: 'AVATAR', ownerId: 'user-1' }),
    false
  );
  assert.equal(
    storage.isOwnedReference('local://avatar/user-2/photo.jpg', { purpose: 'AVATAR', ownerId: 'user-1' }),
    false
  );
});
