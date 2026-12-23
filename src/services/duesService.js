const prisma = require('../config/db');
const walletService = require('./walletService');

const bad = (message, status = 400, extra = {}) =>
  Object.assign(new Error(message), { status, ...extra });

/** Admin → Settings → `partner_dues` */
const SETTING_KEY = 'partner_dues';
const DEFAULT_POLICY = { maxDues: 500 };

/** Admin → Settings → `passenger_dues` — high security: any dues block booking */
const PASSENGER_SETTING_KEY = 'passenger_dues';
const DEFAULT_PASSENGER_POLICY = {
  /** Dues above this block all new books (0 = any negative balance) */
  maxDues: 0,
  /** When true, route Instant/schedule/charter must be prepaid WALLET or UPI. Parcels pay at handover. */
  requirePrepaidRouteBookings: true,
};

async function getPolicy() {
  const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  const value = row?.value && typeof row.value === 'object' ? row.value : {};
  const maxDues = Number(value.maxDues);
  return { maxDues: Number.isFinite(maxDues) && maxDues >= 0 ? maxDues : DEFAULT_POLICY.maxDues };
}

async function getPassengerPolicy() {
  const row = await prisma.systemSetting.findUnique({ where: { key: PASSENGER_SETTING_KEY } });
  const value = row?.value && typeof row.value === 'object' ? row.value : {};
  const maxDues = Number(value.maxDues);
  const requirePrepaid =
    value.requirePrepaidRouteBookings != null
      ? Boolean(value.requirePrepaidRouteBookings)
      : DEFAULT_PASSENGER_POLICY.requirePrepaidRouteBookings;
  return {
    maxDues: Number.isFinite(maxDues) && maxDues >= 0 ? maxDues : DEFAULT_PASSENGER_POLICY.maxDues,
    requirePrepaidRouteBookings: requirePrepaid,
  };
}

/**
 * Commission on cash/UPI rides is booked as a negative wallet balance (dues).
 * Above the limit the partner cannot go online until they pay from the app.
 */
async function forUser(userId) {
  const [wallet, policy] = await Promise.all([walletService.ensureWallet(userId), getPolicy()]);
  const balance = Number(wallet.balance) || 0;
  const dues = balance < 0 ? Number((-balance).toFixed(2)) : 0;
  return {
    balance,
    dues,
    maxDues: policy.maxDues,
    blocked: dues > policy.maxDues,
  };
}

/**
 * Passenger dues = negative wallet (cancel fees, no-show, unpaid settles).
 * High security: maxDues 0 → any negative balance blocks all new bookings.
 */
async function forPassenger(userId) {
  const [wallet, policy] = await Promise.all([
    walletService.ensureWallet(userId),
    getPassengerPolicy(),
  ]);
  const balance = Number(wallet.balance) || 0;
  const dues = balance < 0 ? Number((-balance).toFixed(2)) : 0;
  const blocked = dues > policy.maxDues;
  return {
    balance,
    dues,
    maxDues: policy.maxDues,
    blocked,
    requirePrepaidRouteBookings: policy.requirePrepaidRouteBookings,
  };
}

/** Throw 402 if passenger must clear dues before booking. */
async function assertPassengerClear(userId) {
  const d = await forPassenger(userId);
  if (d.blocked) {
    const owe = d.dues > 0 ? d.dues : Math.abs(d.balance);
    throw bad(
      `Clear your wallet dues of ₹${owe} to continue booking. Top up until balance is ₹0 or more.`,
      402,
      { code: 'PASSENGER_DUES', ...d }
    );
  }
  return d;
}

/**
 * Seat / charter bookings that lock inventory must be prepaid (WALLET hold or captured UPI).
 * Cash cannot confirm seats when the partner is not present at pay time.
 * Route parcels are excluded — sender pays at handover like a door parcel.
 */
async function assertRoutePrepaid(paymentMethod) {
  const policy = await getPassengerPolicy();
  if (!policy.requirePrepaidRouteBookings) return;
  const pay = String(paymentMethod || '').toUpperCase();
  if (pay !== 'WALLET' && pay !== 'UPI') {
    throw bad(
      'Pay with Wallet or UPI to confirm seats or a vehicle. Cash is not allowed for scheduled inventory.',
      402,
      { code: 'PREPAID_REQUIRED' }
    );
  }
}

module.exports = {
  SETTING_KEY,
  PASSENGER_SETTING_KEY,
  DEFAULT_POLICY,
  DEFAULT_PASSENGER_POLICY,
  getPolicy,
  getPassengerPolicy,
  forUser,
  forPassenger,
  assertPassengerClear,
  assertRoutePrepaid,
};
