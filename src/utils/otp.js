const crypto = require('crypto');
const config = require('../config');

/** OTP_TEST_PHONES="9999900001:246810,9999900002:135790" — fixed codes for store reviewers */
function testPhoneCode(phone) {
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  const entries = (process.env.OTP_TEST_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const [p, code] = entry.split(':');
    if (p && code && p.replace(/\D/g, '').slice(-10) === digits) return code;
  }
  return null;
}

function generateOtp(phone) {
  const fixed = testPhoneCode(phone);
  if (fixed) return fixed;
  if (config.otp.devMode) return '123456';
  return String(crypto.randomInt(100000, 1000000));
}

function otpExpiryDate() {
  return new Date(Date.now() + config.otp.expiryMinutes * 60 * 1000);
}

module.exports = { generateOtp, otpExpiryDate, testPhoneCode };
