const { appError } = require('./i18n');

const PHONE_RE = /^[6-9]\d{9}$/;

/**
 * Optional rider when the booker is not the person travelling.
 * Empty name and phone means the ride is for the account holder.
 */
function parseGuestRider(body = {}) {
  const name = String(body.riderName || '').trim().slice(0, 60);
  const rawPhone = String(body.riderPhone || '').trim();
  if (!name && !rawPhone) return { riderName: null, riderPhone: null };
  if (!name) throw appError('RIDER_NAME_REQUIRED', 400, null, 'Enter the passenger name');
  const phone = rawPhone.replace(/\D/g, '').slice(-10);
  if (!PHONE_RE.test(phone)) {
    throw appError('RIDER_PHONE_INVALID', 400, null, 'Enter a valid 10-digit passenger phone');
  }
  return { riderName: name, riderPhone: phone };
}

module.exports = { parseGuestRider };
