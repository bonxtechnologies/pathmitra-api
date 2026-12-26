const crypto = require('crypto');
const config = require('../config');

/** Verhoeff multiplication table */
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

/** UIDAI Verhoeff checksum — rejects obviously fake numbers */
function isValidAadhaar(value) {
  const d = digitsOnly(value);
  if (!/^[2-9]\d{11}$/.test(d)) return false;
  let c = 0;
  const reversed = d.split('').reverse().map(Number);
  for (let i = 0; i < reversed.length; i += 1) {
    c = D[c][P[i % 8][reversed[i]]];
  }
  return c === 0;
}

function hashAadhaar(aadhaar) {
  const d = digitsOnly(aadhaar);
  return crypto.createHmac('sha256', config.jwt.secret).update(`aadhaar:${d}`).digest('hex');
}

function last4(aadhaar) {
  const d = digitsOnly(aadhaar);
  return d.slice(-4);
}

function maskAadhaar(last) {
  if (!last) return '';
  return `XXXX-XXXX-${String(last).slice(-4)}`;
}

/** Strip secrets before sending customer to apps */
function publicCustomer(customer) {
  if (!customer) return customer;
  const { aadhaarHash, ...rest } = customer;
  return {
    ...rest,
    aadhaarVerified: Boolean(customer.aadhaarVerifiedAt),
  };
}

/** Admin CRM view of a passenger: never leak aadhaarHash */
function adminCustomer(customer) {
  if (!customer) return customer;
  const { aadhaarHash, ...rest } = customer;
  return {
    ...rest,
    aadhaarVerified: Boolean(customer.aadhaarVerifiedAt),
  };
}

/** Mask PAN for display (ABCDE****F) — never return full number to clients */
function maskPan(pan) {
  const s = String(pan || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (s.length < 6) return s ? '****' : '';
  return `${s.slice(0, 5)}****${s.slice(-1)}`;
}

function maskBankAccountNo(no) {
  const s = String(no || '');
  return s.length > 4 ? `${'X'.repeat(s.length - 4)}${s.slice(-4)}` : s;
}

/** Drop internal storage path segments from KYC document remarks (BACK| / PHOTOS|) */
function sanitizeKycDocRemarks(remarks) {
  if (!remarks) return remarks;
  const kept = String(remarks)
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('BACK|') && !p.startsWith('PHOTOS|'));
  return kept.length ? kept.join('; ') : null;
}

function sanitizeKycDocuments(docs) {
  if (!Array.isArray(docs)) return docs;
  return docs.map((d) => {
    if (!d || typeof d !== 'object') return d;
    const { fileUrl, remarks, ...rest } = d;
    // Prefer signed viewUrl from withViewUrls; never echo opaque s3/local refs to the panel
    return {
      ...rest,
      remarks: sanitizeKycDocRemarks(remarks),
      ...(fileUrl != null && rest.viewUrl == null ? { fileUrl: null } : {}),
    };
  });
}

/** Strip secrets before sending driver to apps */
function publicDriver(driver) {
  if (!driver) return driver;
  const { aadhaarHash, fcmToken, user, ...rest } = driver;
  return {
    ...rest,
    panNumber: driver.panNumber ? maskPan(driver.panNumber) : driver.panNumber,
    bankAccountNo: driver.bankAccountNo ? maskBankAccountNo(driver.bankAccountNo) : driver.bankAccountNo,
    aadhaarVerified: Boolean(driver.aadhaarVerifiedAt),
    panVerified: Boolean(driver.panVerifiedAt),
    ...(user !== undefined && { user: publicUserRecord(user) }),
  };
}

function publicUserRecord(user) {
  if (!user) return user;
  const { fcmToken, googleId, ...rest } = user;
  return rest;
}

/**
 * Admin CRM view of a partner: drop aadhaarHash, mask PAN + bank numbers on nested withdrawals,
 * strip storage refs from KYC document remarks.
 */
function adminDriver(driver) {
  if (!driver) return driver;
  const { aadhaarHash, withdrawals, kycDocuments, ...rest } = driver;
  return {
    ...rest,
    panNumber: maskPan(driver.panNumber),
    bankAccountNo: maskBankAccountNo(driver.bankAccountNo),
    aadhaarVerified: Boolean(driver.aadhaarVerifiedAt),
    panVerified: Boolean(driver.panVerifiedAt),
    ...(kycDocuments !== undefined && { kycDocuments: sanitizeKycDocuments(kycDocuments) }),
    ...(withdrawals !== undefined && {
      withdrawals: Array.isArray(withdrawals)
        ? withdrawals.map((w) =>
            w && typeof w === 'object'
              ? { ...w, bankAccountNo: maskBankAccountNo(w.bankAccountNo) }
              : w
          )
        : withdrawals,
    }),
  };
}

function publicUser(user) {
  if (!user) return user;
  const authProvider = user.googleId ? 'GOOGLE' : user.phone ? 'PHONE' : null;
  const { fcmToken, ...safeUser } = user;
  const base = {
    ...safeUser,
    authProvider,
    emailLocked: Boolean(user.googleId && user.email),
  };
  const out = { ...base };
  if (user.customer) out.customer = publicCustomer(user.customer);
  if (user.driver) out.driver = publicDriver(user.driver);
  return out;
}

module.exports = {
  digitsOnly,
  isValidAadhaar,
  hashAadhaar,
  last4,
  maskAadhaar,
  maskPan,
  publicCustomer,
  adminCustomer,
  publicDriver,
  adminDriver,
  publicUser,
};
