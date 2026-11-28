const prisma = require('../config/db');
const storage = require('./storageService');

const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const isDigiRef = (url) => String(url || '').startsWith('digilocker://');

function assertOwnedFile(driverId, fileUrl) {
  if (isDigiRef(fileUrl)) return; // verified against the saved row in upsertDoc
  if (!storage.isOwnedReference(fileUrl, { purpose: 'KYC', ownerId: driverId })) {
    throw Object.assign(new Error('Upload the document before submitting'), { status: 400 });
  }
}

/** trusted = written by the DigiLocker confirm route after server-side verification */
async function upsertDoc(driverId, docType, fileUrl, expiryDate, remarks, { trusted = false } = {}) {
  assertOwnedFile(driverId, fileUrl);
  const existing = await prisma.kycDocument.findFirst({
    where: { driverId, docType },
    orderBy: { createdAt: 'desc' },
  });
  if (isDigiRef(fileUrl) && !trusted) {
    // Clients may only re-submit a DigiLocker doc the server already verified
    if (!existing || existing.fileUrl !== fileUrl) {
      throw Object.assign(new Error('Verify this document with DigiLocker again'), { status: 400 });
    }
    return existing;
  }
  const data = {
    fileUrl,
    expiryDate: expiryDate ? new Date(expiryDate) : existing?.expiryDate || null,
    status: 'UNDER_REVIEW',
    remarks: remarks || null,
  };
  if (existing) {
    return prisma.kycDocument.update({
      where: { id: existing.id },
      data,
    });
  }
  return prisma.kycDocument.create({
    data: {
      driverId,
      docType,
      ...data,
    },
  });
}

async function saveDocument(driverId, { docType, fileUrl, expiryDate, remarks }, opts = {}) {
  if (!docType) throw Object.assign(new Error('docType required'), { status: 400 });
  return upsertDoc(driverId, docType, fileUrl, expiryDate, remarks, opts);
}

async function submitKyc(driverId, payload) {
  const { documents, bankAccountName, bankAccountNo, bankIfsc, selfieUrl } = payload;

  if (bankIfsc && !IFSC_RE.test(String(bankIfsc).toUpperCase())) {
    throw Object.assign(new Error('Invalid IFSC code'), { status: 400 });
  }
  if (bankAccountNo && !/^\d{9,18}$/.test(String(bankAccountNo))) {
    throw Object.assign(new Error('Invalid bank account number'), { status: 400 });
  }

  if (documents?.length) {
    for (const d of documents) assertOwnedFile(driverId, d.fileUrl);
    for (const d of documents) {
      await upsertDoc(driverId, d.docType, d.fileUrl, d.expiryDate, d.remarks);
    }
  }

  if (selfieUrl) {
    await upsertDoc(driverId, 'SELFIE', selfieUrl, null, null);
  }

  if (bankAccountNo && bankIfsc) {
    const owner = await prisma.driver.findUnique({ where: { id: driverId }, include: { user: true } });
    await require('./bankAccountService').add(driverId, owner.user.name || bankAccountName, {
      accountNo: bankAccountNo,
      ifsc: bankIfsc,
      makePrimary: true,
    });
  }

  return prisma.driver.update({
    where: { id: driverId },
    data: {
      kycStatus: 'UNDER_REVIEW',
      kycRemarks: null,
      kycSubmittedAt: new Date(),
    },
    include: { kycDocuments: true, user: true, vehicles: { include: { category: true } } },
  });
}

/** actor: Express req of the reviewing admin (or { userId, role }) */
async function reviewKyc(driverId, { status, remarks }, actor) {
  const allowed = ['APPROVED', 'REJECTED', 'REUPLOAD_REQUIRED', 'UNDER_REVIEW'];
  if (!allowed.includes(status)) {
    throw Object.assign(new Error('Invalid KYC status'), { status: 400 });
  }
  const before = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { kycStatus: true, kycRemarks: true, kycSubmittedAt: true },
  });
  if (!before) throw Object.assign(new Error('Driver not found'), { status: 404 });

  const revoked = status !== 'APPROVED';
  const driver = await prisma.driver.update({
    where: { id: driverId },
    data: { kycStatus: status, kycRemarks: remarks, ...(revoked && { isOnline: false }) },
    include: {
      kycDocuments: true,
      user: true,
      vehicles: { include: { category: true } },
    },
  });

  await prisma.kycDocument.updateMany({
    where: { driverId },
    data: { status, remarks },
  });
  if (revoked) await require('./locationStore').removePartner(driverId).catch(() => {});
  await require('./authCache').forgetUser(driver.userId);

  const turnaroundMin = before.kycSubmittedAt
    ? Math.max(0, Math.round((Date.now() - before.kycSubmittedAt.getTime()) / 60000))
    : null;
  await require('./auditService').record(actor, {
    action: `KYC_${status}`,
    entity: 'Driver',
    entityId: driverId,
    before: { kycStatus: before.kycStatus, kycRemarks: before.kycRemarks },
    after: { kycStatus: status, kycRemarks: remarks || null },
    meta: { turnaroundMin },
    reason: remarks,
  });

  const notificationService = require('./notificationService');
  const copy = {
    APPROVED: ['KYC approved', 'You can now go online and accept rides.'],
    REJECTED: ['KYC rejected', remarks || 'Please contact support for details.'],
    REUPLOAD_REQUIRED: ['Re-upload required', remarks || 'Some documents need to be uploaded again.'],
  }[status];
  if (copy) {
    notificationService.notifyUser(driver.userId, copy[0], copy[1], { type: 'KYC', status }).catch(() => {});
  }

  return driver;
}

/** Attach short-lived signed view URLs for admin review */
async function withViewUrls(docs) {
  return Promise.all(
    (docs || []).map(async (d) => ({ ...d, viewUrl: await storage.signViewUrl(d.fileUrl).catch(() => null) }))
  );
}

module.exports = { submitKyc, reviewKyc, saveDocument, withViewUrls };
