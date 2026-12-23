/**
 * Partner payout bank accounts.
 * - Holder name is always the driver's registered (govt ID) name.
 * - At least one account must remain once added.
 * - The primary account is mirrored onto Driver.bankAccount* (KYC/admin views + fallback).
 */
const prisma = require('../config/db');

const MAX_ACCOUNTS = 5;
const ACCOUNT_RE = /^\d{9,18}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function maskAccount(no) {
  const s = String(no || '');
  return s.length > 4 ? `${'X'.repeat(s.length - 4)}${s.slice(-4)}` : s;
}

function iso(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x.toISOString();
}

function present(a) {
  return {
    id: a.id,
    accountName: a.accountName,
    accountNo: maskAccount(a.accountNo),
    last4: String(a.accountNo).slice(-4),
    ifsc: a.ifsc,
    isPrimary: a.isPrimary,
    createdAt: iso(a.createdAt),
  };
}

async function rows(driverId, client = prisma) {
  return client.driverBankAccount.findMany({
    where: { driverId },
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
  });
}

function mirrorPrimary(tx, driverId, account) {
  return tx.driver.update({
    where: { id: driverId },
    data: account
      ? { bankAccountName: account.accountName, bankAccountNo: account.accountNo, bankIfsc: account.ifsc }
      : { bankAccountName: null, bankAccountNo: null, bankIfsc: null },
  });
}

async function list(driverId) {
  return (await rows(driverId)).map(present);
}

/** Adds (or re-uses) an account. `makePrimary` forces it primary; the first account is always primary. */
async function add(driverId, holderName, { accountNo, ifsc, makePrimary = false }) {
  const name = String(holderName || '').trim();
  const no = String(accountNo || '').replace(/\s/g, '');
  const code = String(ifsc || '').trim().toUpperCase();
  if (!name) throw bad('Complete your profile name before adding a bank account');
  if (!ACCOUNT_RE.test(no)) throw bad('Enter a valid account number (9–18 digits)');
  if (!IFSC_RE.test(code)) throw bad('Enter a valid IFSC (e.g. HDFC0001234)');

  return prisma.$transaction(async (tx) => {
    const existing = await rows(driverId, tx);
    const same = existing.find((a) => a.accountNo === no);
    if (!same && existing.length >= MAX_ACCOUNTS) throw bad(`You can save up to ${MAX_ACCOUNTS} bank accounts`);
    const primary = makePrimary || existing.length === 0 || (same && same.isPrimary);

    if (primary) {
      await tx.driverBankAccount.updateMany({ where: { driverId, isPrimary: true }, data: { isPrimary: false } });
    }
    const account = same
      ? await tx.driverBankAccount.update({
          where: { id: same.id },
          data: { accountName: name, ifsc: code, isPrimary: primary },
        })
      : await tx.driverBankAccount.create({
          data: { driverId, accountName: name, accountNo: no, ifsc: code, isPrimary: primary },
        });
    if (primary) await mirrorPrimary(tx, driverId, account);
    return present(account);
  });
}

async function setPrimary(driverId, id) {
  return prisma.$transaction(async (tx) => {
    const account = await tx.driverBankAccount.findFirst({ where: { id, driverId } });
    if (!account) throw bad('Bank account not found', 404);
    await tx.driverBankAccount.updateMany({ where: { driverId, isPrimary: true }, data: { isPrimary: false } });
    const updated = await tx.driverBankAccount.update({ where: { id }, data: { isPrimary: true } });
    await mirrorPrimary(tx, driverId, updated);
    return present(updated);
  });
}

async function remove(driverId, id) {
  return prisma.$transaction(async (tx) => {
    const existing = await rows(driverId, tx);
    const account = existing.find((a) => a.id === id);
    if (!account) throw bad('Bank account not found', 404);
    if (existing.length <= 1) throw bad('At least one bank account is required');
    await tx.driverBankAccount.delete({ where: { id } });
    if (account.isPrimary) {
      const next = existing.find((a) => a.id !== id);
      await tx.driverBankAccount.update({ where: { id: next.id }, data: { isPrimary: true } });
      await mirrorPrimary(tx, driverId, next);
    }
    return { removed: true };
  });
}

/** Account to pay a withdrawal into: the chosen one, else primary, else legacy Driver fields. */
async function resolveForPayout(driver, bankAccountId) {
  if (bankAccountId) {
    const chosen = await prisma.driverBankAccount.findFirst({ where: { id: bankAccountId, driverId: driver.id } });
    if (!chosen) throw bad('Selected bank account not found', 404);
    return chosen;
  }
  const primary = await prisma.driverBankAccount.findFirst({
    where: { driverId: driver.id },
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
  });
  if (primary) return primary;
  if (driver.bankAccountNo && driver.bankIfsc) {
    return { accountName: driver.bankAccountName, accountNo: driver.bankAccountNo, ifsc: driver.bankIfsc };
  }
  return null;
}

module.exports = { list, add, setPrimary, remove, resolveForPayout, maskAccount, MAX_ACCOUNTS };
