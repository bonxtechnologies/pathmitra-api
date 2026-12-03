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
  assert.ok(isSafeLink('https://pathmitra.in/offer'));
  assert.ok(isSafeLink('/services'));
  for (const v of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', 'http://pathmitra.in']) {
    assert.equal(isSafeLink(v), false, v);
  }
  assert.throws(() => validateSetting('announcement', { text: 'Hi', link: 'javascript:alert(1)' }), /https/);
  assert.throws(() => validateSetting('brand', { facebookUrl: 'javascript:alert(1)' }), /https/);
  assert.throws(() => validateSetting('brand', { supportEmail: '<script>' }), /email/);
  assert.doesNotThrow(() => validateSetting('brand', { websiteUrl: 'https://pathmitra.in', supportPhone: '1800-111-222' }));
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
