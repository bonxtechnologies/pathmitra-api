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

function backRefFromRemarks(remarks) {
  const part = String(remarks || '')
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith('BACK|'));
  return part ? part.slice('BACK|'.length).trim() : null;
}

/** Extra vehicle photos: remarks PHOTOS|ref1,ref2,… (fileUrl is the primary / first). */
function photoRefsFromRemarks(remarks) {
  const part = String(remarks || '')
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith('PHOTOS|'));
  if (!part) return [];
  return part
    .slice('PHOTOS|'.length)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** trusted = written by the DigiLocker confirm route after server-side verification */
async function upsertDoc(driverId, docType, fileUrl, expiryDate, remarks, { trusted = false } = {}) {
  assertOwnedFile(driverId, fileUrl);
  const backRef = backRefFromRemarks(remarks);
  if (backRef) assertOwnedFile(driverId, backRef);
  for (const ref of photoRefsFromRemarks(remarks)) {
    if (ref !== fileUrl) assertOwnedFile(driverId, ref);
  }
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

  await assertSubmitDocs(driverId);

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

function parseRemark(remarks, key) {
  const part = String(remarks || '')
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${key}|`));
  return part ? part.slice(key.length + 1).trim() : '';
}

function vehicleTypeFromDriver(driver) {
  const docs = driver?.kycDocuments || [];
  const rc = docs.find((d) => d.docType === 'RC');
  const fromRemarks = parseRemark(rc?.remarks, 'VEHICLE_TYPE').toLowerCase();
  if (fromRemarks) return fromRemarks;
  const vehicle = (driver?.vehicles || []).find((v) => v.isActive) || driver?.vehicles?.[0];
  return String(vehicle?.category?.slug || vehicle?.category?.name || '')
    .trim()
    .toLowerCase();
}

function isCarOrBusType(vehicleType) {
  const type = String(vehicleType || '')
    .trim()
    .toLowerCase();
  if (!type || /e-?rick/.test(type)) return false;
  return type === 'car' || type === 'bus' || type.includes('bus') || type.includes('car') || type.includes('cab');
}

function hasDocFile(docs, type) {
  return (docs || []).some((d) => d.docType === type && d.fileUrl);
}

async function assertSubmitDocs(driverId) {
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    include: { kycDocuments: true, vehicles: { include: { category: true } } },
  });
  if (!driver) throw Object.assign(new Error('Driver not found'), { status: 404 });
  const docs = driver.kycDocuments || [];
  if (!hasDocFile(docs, 'SELFIE')) {
    throw Object.assign(new Error('Take a live selfie to continue'), { status: 400, code: 'SELFIE_REQUIRED' });
  }
  if (!isCarOrBusType(vehicleTypeFromDriver(driver))) return;
  if (!hasDocFile(docs, 'INSURANCE')) {
    throw Object.assign(new Error('Insurance is required for car and bus'), {
      status: 400,
      code: 'INSURANCE_REQUIRED',
    });
  }
  if (!hasDocFile(docs, 'PUC')) {
    throw Object.assign(new Error('PUC is required for car and bus'), { status: 400, code: 'PUC_REQUIRED' });
  }
}

const REUPLOAD_DOC_LABELS = {
  AADHAAR: 'Aadhaar',
  PAN: 'PAN card',
  DRIVING_LICENCE: 'Driving licence',
  RC: 'Vehicle RC',
  INSURANCE: 'Insurance',
  PUC: 'PUC certificate',
  VEHICLE_PHOTO: 'Vehicle photo',
  SELFIE: 'Selfie',
};

function normalizeReuploadDocs(docTypes) {
  const allowed = new Set(Object.keys(REUPLOAD_DOC_LABELS));
  const list = Array.isArray(docTypes) ? docTypes : [];
  return [...new Set(list.map((d) => String(d || '').toUpperCase()).filter((d) => allowed.has(d)))];
}

function buildReuploadRemarks(notes, docTypes) {
  const labels = docTypes.map((d) => REUPLOAD_DOC_LABELS[d]).filter(Boolean);
  const list = labels.length ? `Please re-upload: ${labels.join(', ')}.` : '';
  const extra = String(notes || '').trim();
  return [list, extra].filter(Boolean).join(' ') || null;
}

/** actor: Express req of the reviewing admin (or { userId, role }) */
async function reviewKyc(driverId, { status, remarks, docTypes }, actor) {
  const allowed = ['APPROVED', 'REJECTED', 'REUPLOAD_REQUIRED', 'UNDER_REVIEW'];
  if (!allowed.includes(status)) {
    throw Object.assign(new Error('Invalid KYC status'), { status: 400 });
  }

  const reuploadDocs = status === 'REUPLOAD_REQUIRED' ? normalizeReuploadDocs(docTypes) : [];
  if (status === 'REUPLOAD_REQUIRED' && !reuploadDocs.length) {
    throw Object.assign(new Error('Select at least one document to re-upload'), { status: 400 });
  }

  const before = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { kycStatus: true, kycRemarks: true, kycSubmittedAt: true },
  });
  if (!before) throw Object.assign(new Error('Driver not found'), { status: 404 });

  const finalRemarks =
    status === 'REUPLOAD_REQUIRED' ? buildReuploadRemarks(remarks, reuploadDocs) : remarks || null;

  const revoked = status !== 'APPROVED';
  const driver = await prisma.driver.update({
    where: { id: driverId },
    data: { kycStatus: status, kycRemarks: finalRemarks, ...(revoked && { isOnline: false }) },
    include: {
      kycDocuments: true,
      user: true,
      vehicles: { include: { category: true } },
    },
  });

  // Never overwrite document remarks (they hold BACK|/PHOTOS| storage refs)
  if (status === 'REUPLOAD_REQUIRED') {
    await prisma.kycDocument.updateMany({
      where: { driverId, docType: { in: reuploadDocs } },
      data: { status: 'REUPLOAD_REQUIRED' },
    });
    await prisma.kycDocument.updateMany({
      where: { driverId, docType: { notIn: reuploadDocs } },
      data: { status: 'APPROVED' },
    });
  } else {
    await prisma.kycDocument.updateMany({
      where: { driverId },
      data: { status },
    });
  }
  if (revoked) {
    const prev = await require('./locationStore').removePartner(driverId).catch(() => null);
    const presence = require('./partnerPresence');
    presence.broadcastDown(prev);
    presence.broadcastCityDelta(prev || { driverId, city: driver.city }, 'down');
  }
  await require('./authCache').forgetUser(driver.userId);

  const turnaroundMin = before.kycSubmittedAt
    ? Math.max(0, Math.round((Date.now() - before.kycSubmittedAt.getTime()) / 60000))
    : null;
  await require('./auditService').record(actor, {
    action: `KYC_${status}`,
    entity: 'Driver',
    entityId: driverId,
    before: { kycStatus: before.kycStatus, kycRemarks: before.kycRemarks },
    after: { kycStatus: status, kycRemarks: finalRemarks },
    meta: { turnaroundMin, ...(reuploadDocs.length ? { docTypes: reuploadDocs } : {}) },
    reason: finalRemarks,
  });

  const notificationService = require('./notificationService');
  const copy = {
    APPROVED: ['KYC approved', 'You can now go online and accept rides.'],
    REJECTED: ['KYC rejected', finalRemarks || 'Please contact support for details.'],
    REUPLOAD_REQUIRED: [
      'Re-upload required',
      finalRemarks || 'Some documents need to be uploaded again.',
    ],
  }[status];
  if (copy) {
    notificationService
      .notifyUser(
        driver.userId,
        copy[0],
        copy[1],
        {
          type: 'KYC',
          status,
          audience: 'PARTNER',
          ...(reuploadDocs.length ? { docTypes: reuploadDocs.join(',') } : {}),
        },
        { channelId: 'default' }
      )
      .catch((e) => console.warn('[kyc] notify failed', e?.message || e));
  }

  return driver;
}

/** Attach short-lived signed view URLs for front + optional BACK|… / PHOTOS|… in remarks */
async function withViewUrls(docs) {
  return Promise.all(
    (docs || []).map(async (d) => {
      const viewUrl = await storage.signViewUrl(d.fileUrl).catch(() => null);
      const backRef = backRefFromRemarks(d.remarks);
      const backViewUrl = backRef
        ? await storage.signViewUrl(backRef).catch(() => null)
        : null;
      const photoRefs = photoRefsFromRemarks(d.remarks);
      let photoViewUrls = null;
      if (photoRefs.length) {
        photoViewUrls = await Promise.all(
          photoRefs.map((ref) => storage.signViewUrl(ref).catch(() => null))
        );
      } else if (viewUrl) {
        photoViewUrls = [viewUrl];
      }
      return { ...d, viewUrl, backViewUrl, photoViewUrls };
    })
  );
}

module.exports = { submitKyc, reviewKyc, saveDocument, withViewUrls };
