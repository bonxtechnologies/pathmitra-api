const prisma = require('../config/db');
const walletService = require('./walletService');

/** Admin → Settings → `partner_dues` */
const SETTING_KEY = 'partner_dues';
const DEFAULT_POLICY = { maxDues: 500 };

async function getPolicy() {
  const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  const value = row?.value && typeof row.value === 'object' ? row.value : {};
  const maxDues = Number(value.maxDues);
  return { maxDues: Number.isFinite(maxDues) && maxDues >= 0 ? maxDues : DEFAULT_POLICY.maxDues };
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

module.exports = { SETTING_KEY, DEFAULT_POLICY, getPolicy, forUser };
