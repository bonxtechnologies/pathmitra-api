/**
 * One canonical form for Indian mobile numbers: 10 digits starting 6–9.
 * "+91 98765-43210", "919876543210" and "09876543210" all become "9876543210",
 * so OTP limits, accounts and admin checks cannot be dodged by re-formatting a number.
 */
function normalizePhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

module.exports = { normalizePhone };
