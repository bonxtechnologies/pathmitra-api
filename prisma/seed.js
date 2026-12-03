/**
 * Local / staging seed for full-app testing (CRM + passenger + partner).
 * Never creates demo users in production — only categories / brand / pickup points there
 * (admin comes from ADMIN_BOOTSTRAP_PHONES).
 *
 * Dev OTP (OTP_DEV_MODE): 123456
 *
 * Test phones after seed:
 *   Admin CRM     9999999999
 *   KYC desk      9900011122  (verification permissions)
 *   Accountant    9900033344  (payouts + refunds)
 *   Passenger     9810011223  (wallet ₹500)
 *   Passenger 2   9810011334
 *   Partner Auto  9811122880  (KYC APPROVED, online near Bilaspur)
 *   Partner Bike  9811122881  (KYC APPROVED)
 *   Partner Car   9811122882  (KYC UNDER_REVIEW — Approvals queue)
 *   Partner Auto2 9811122883  (KYC REUPLOAD_REQUIRED)
 */
require('../src/config/loadEnv');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const isProd = process.env.NODE_ENV === 'production';

const slabs = (pairs) => pairs.map(([upToKm, fare]) => ({ upToKm, fare }));

const categories = [
  {
    name: 'Bike',
    slug: 'bike',
    description: 'Two-wheeler rides',
    minFare: 30,
    perKmRate: 9,
    waitFreeMin: 3,
    waitPerMin: 1,
    outstationSlabs: [],
    parcelMinFare: 40,
    parcelPerKm: 10,
    commissionPct: 4,
    sortOrder: 1,
  },
  {
    name: '3-Wheeler / Auto',
    slug: 'auto',
    description: 'Auto rickshaw',
    minFare: 40,
    perKmRate: 14,
    waitFreeMin: 3,
    waitPerMin: 1.5,
    outstationSlabs: [],
    parcelMinFare: 60,
    parcelPerKm: 13,
    commissionPct: 5,
    sortOrder: 2,
  },
  {
    name: 'E-Rickshaw',
    slug: 'e-rick',
    description: 'Electric rickshaw',
    minFare: 35,
    perKmRate: 11,
    waitFreeMin: 3,
    waitPerMin: 1.2,
    outstationSlabs: [],
    parcelMinFare: 50,
    parcelPerKm: 11,
    commissionPct: 5,
    sortOrder: 3,
  },
  {
    name: '4-Wheeler',
    slug: 'car',
    description: 'Car / cab',
    minFare: 80,
    perKmRate: 20,
    waitFreeMin: 3,
    waitPerMin: 2,
    outstationSlabs: slabs([
      [50, 1300],
      [100, 2200],
      [150, 3000],
      [200, 3800],
      [300, 5400],
      [400, 7000],
      [500, 8500],
    ]),
    parcelMinFare: 100,
    parcelPerKm: 16,
    commissionPct: 8,
    sortOrder: 4,
  },
  {
    name: 'Bus',
    slug: 'bus',
    description: 'Shared bus',
    minFare: 50,
    perKmRate: 5,
    waitFreeMin: 0,
    waitPerMin: 0,
    outstationSlabs: slabs([
      [100, 300],
      [200, 550],
      [400, 1000],
    ]),
    parcelMinFare: 80,
    parcelPerKm: 8,
    commissionPct: 10,
    sortOrder: 5,
  },
];

const pickupPoints = [
  { name: 'Bilaspur New Bus Stand', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0797, lng: 82.1409 },
  { name: 'Bilaspur Railway Station', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0626, lng: 82.1617 },
  { name: 'Gol Bazar', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0782, lng: 82.1495 },
  { name: 'Vyapar Vihar', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0905, lng: 82.1482 },
  { name: 'Rama Magneto Mall', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0734, lng: 82.1568 },
  { name: 'Torwa Chowk', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0558, lng: 82.1752 },
  { name: 'Nehru Chowk', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0815, lng: 82.1458 },
  { name: 'Maharana Pratap Chowk', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.077, lng: 82.152 },
  { name: 'Mandir Chowk', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.084, lng: 82.139 },
  { name: 'Bhatapara Bus Stand', city: 'Bhatapara', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.7357, lng: 81.9466 },
  { name: 'Simga Chowk', city: 'Simga', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.629, lng: 81.697 },
  { name: 'Baloda Bazar Bus Stand', city: 'Baloda Bazar', state: 'Chhattisgarh', corridor: 'Bilaspur–Baloda–Raipur', lat: 21.657, lng: 82.161 },
  { name: 'Raipur Pandri Bus Stand', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2465, lng: 81.661 },
  { name: 'Raipur Railway Station', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.258, lng: 81.629 },
  { name: 'Telibandha', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2418, lng: 81.6542 },
  { name: 'Sarsiwa', city: 'Sarsiwa', state: 'Chhattisgarh', corridor: 'Raipur–Sarsiwa', lat: 21.3524, lng: 82.4186 },
  { name: 'GE Road', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2355, lng: 81.6488 },
  { name: 'Magneto The Mall', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2324, lng: 81.6631 },
  { name: 'VIP Road', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2512, lng: 81.6415 },
  { name: 'Shankar Nagar', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2446, lng: 81.6298 },
  { name: 'Bhilai Supela Chowk', city: 'Bhilai', state: 'Chhattisgarh', corridor: 'Raipur–Durg', lat: 21.209, lng: 81.377 },
  { name: 'Durg Bus Stand', city: 'Durg', state: 'Chhattisgarh', corridor: 'Raipur–Durg', lat: 21.19, lng: 81.2849 },
];

async function ensureUser({ phone, name, role, email, city }) {
  let user = await prisma.user.findUnique({
    where: { phone },
    include: { customer: true, driver: true, wallet: true, admin: true },
  });
  if (!user) {
    user = await prisma.user.create({
      data: {
        phone,
        name,
        role,
        email: email || null,
        wallet: { create: { balance: 0 } },
        ...(role === 'CUSTOMER' && { customer: { create: { city: city || 'Bilaspur' } } }),
        ...(role === 'DRIVER' && { driver: { create: { city: city || 'Bilaspur', kycStatus: 'PENDING' } } }),
        ...((role === 'SUPER_ADMIN' || role === 'ADMIN') && { admin: { create: { permissions: [] } } }),
      },
      include: { customer: true, driver: true, wallet: true, admin: true },
    });
  } else {
    user = await prisma.user.update({
      where: { id: user.id },
      data: { name, ...(email && { email }) },
      include: { customer: true, driver: true, wallet: true, admin: true },
    });
    if (role === 'CUSTOMER' && !user.customer) {
      await prisma.customer.create({ data: { userId: user.id, city: city || 'Bilaspur' } });
    }
    if (role === 'DRIVER' && !user.driver) {
      await prisma.driver.create({ data: { userId: user.id, city: city || 'Bilaspur' } });
    }
    if (!user.wallet) {
      await prisma.wallet.create({ data: { userId: user.id, balance: 0 } });
    }
    user = await prisma.user.findUnique({
      where: { id: user.id },
      include: { customer: true, driver: true, wallet: true, admin: true },
    });
  }
  return user;
}

async function setWalletBalance(walletId, balance) {
  await prisma.wallet.update({ where: { id: walletId }, data: { balance } });
}

async function ensureTxn(walletId, { type, amount, notes, rideId, reference, driverId }) {
  const existing = await prisma.walletTransaction.findFirst({
    where: rideId ? { walletId, rideId, type } : { walletId, reference, type },
  });
  if (existing) return existing;
  const wallet = await prisma.wallet.findUnique({ where: { id: walletId } });
  return prisma.walletTransaction.create({
    data: {
      walletId,
      driverId: driverId || null,
      type,
      amount,
      balanceAfter: wallet.balance,
      rideId: rideId || null,
      reference: reference || rideId || null,
      notes,
    },
  });
}

async function seedFixtures(catsBySlug) {
  const admin = await ensureUser({
    phone: '9999999999',
    name: 'Path Mitra Admin',
    role: 'SUPER_ADMIN',
    email: 'admin@pathmitraindia.com',
  });
  console.log('Admin:', admin.phone, '(OTP in dev: 123456)');

  const passenger = await ensureUser({
    phone: '9810011223',
    name: 'Rohit Verma',
    role: 'CUSTOMER',
    email: 'rohit@example.com',
    city: 'Bilaspur',
  });
  await setWalletBalance(passenger.wallet.id, 500);
  await ensureTxn(passenger.wallet.id, {
    type: 'TOPUP',
    amount: 500,
    notes: 'Seed wallet top-up',
    reference: 'seed-topup-passenger-1',
  });

  const passenger2 = await ensureUser({
    phone: '9810011334',
    name: 'Anita Sharma',
    role: 'CUSTOMER',
    city: 'Raipur',
  });
  await setWalletBalance(passenger2.wallet.id, 200);

  // Partners around Bilaspur / Raipur
  const auto = await ensureUser({
    phone: '9811122880',
    name: 'Ramesh Sahu',
    role: 'DRIVER',
    city: 'Bilaspur',
  });
  const bike = await ensureUser({
    phone: '9811122881',
    name: 'Suresh Yadav',
    role: 'DRIVER',
    city: 'Bilaspur',
  });
  const pending = await ensureUser({
    phone: '9811122882',
    name: 'Vikram Patel',
    role: 'DRIVER',
    city: 'Raipur',
  });

  const now = new Date();
  const autoDriver = await prisma.driver.update({
    where: { id: auto.driver.id },
    data: {
      kycStatus: 'APPROVED',
      kycSubmittedAt: now,
      isOnline: true,
      currentLat: 22.0785,
      currentLng: 82.1502,
      lastLocationAt: now,
      bankAccountName: 'Ramesh Sahu',
      bankAccountNo: '123456789012',
      bankIfsc: 'SBIN0001234',
      city: 'Bilaspur',
    },
  });
  await prisma.driverBankAccount.upsert({
    where: { driverId_accountNo: { driverId: autoDriver.id, accountNo: '123456789012' } },
    create: {
      driverId: autoDriver.id,
      accountName: 'Ramesh Sahu',
      accountNo: '123456789012',
      ifsc: 'SBIN0001234',
      isPrimary: true,
    },
    update: { isPrimary: true },
  });
  await setWalletBalance(auto.wallet.id, 320);

  const bikeDriver = await prisma.driver.update({
    where: { id: bike.driver.id },
    data: {
      kycStatus: 'APPROVED',
      kycSubmittedAt: now,
      isOnline: true,
      currentLat: 22.081,
      currentLng: 82.146,
      lastLocationAt: now,
      bankAccountName: 'Suresh Yadav',
      bankAccountNo: '987654321098',
      bankIfsc: 'HDFC0002345',
      city: 'Bilaspur',
    },
  });
  await setWalletBalance(bike.wallet.id, 150);

  const reupload = await ensureUser({
    phone: '9811122883',
    name: 'Deepak Tiwari',
    role: 'DRIVER',
    city: 'Raipur',
  });

  const desk = await ensureUser({
    phone: '9900011122',
    name: 'KYC Desk',
    role: 'ADMIN',
    email: 'kyc@pathmitraindia.com',
  });
  await prisma.adminUser.update({
    where: { id: desk.admin.id },
    data: {
      permissions: ['dashboard.view', 'kyc.view', 'kyc.documents', 'kyc.review', 'drivers.view', 'vehicles.view'],
    },
  });

  const accountant = await ensureUser({
    phone: '9900033344',
    name: 'Accountant',
    role: 'ADMIN',
    email: 'accounts@pathmitraindia.com',
  });
  await prisma.adminUser.update({
    where: { id: accountant.admin.id },
    data: {
      permissions: [
        'dashboard.view', 'wallets.view', 'wallets.recheck', 'rides.view', 'rides.refund',
        'payouts.view', 'payouts.approve', 'reports.view', 'reports.export',
      ],
    },
  });

  const autoCat = catsBySlug.auto;
  const bikeCat = catsBySlug.bike;
  const carCat = catsBySlug.car;

  const autoVehicle =
    (await prisma.vehicle.findFirst({ where: { plateNumber: 'CG10AB1234' } })) ||
    (await prisma.vehicle.create({
      data: {
        driverId: autoDriver.id,
        categoryId: autoCat.id,
        make: 'Bajaj',
        model: 'RE',
        color: 'Yellow',
        plateNumber: 'CG10AB1234',
        year: 2022,
        isCommercial: true,
        isActive: true,
        isAc: null,
        seatingType: null,
        operatorName: 'Ramesh Auto',
      },
    }));
  await prisma.vehicle.update({
    where: { id: autoVehicle.id },
    data: { isAc: null, seatingType: null, operatorName: autoVehicle.operatorName || 'Ramesh Auto' },
  });

  const bikeVehicle =
    (await prisma.vehicle.findFirst({ where: { plateNumber: 'CG10BK5678' } })) ||
    (await prisma.vehicle.create({
      data: {
        driverId: bikeDriver.id,
        categoryId: bikeCat.id,
        make: 'Hero',
        model: 'Splendor',
        color: 'Black',
        plateNumber: 'CG10BK5678',
        year: 2021,
        isCommercial: true,
        isActive: true,
        isAc: null,
        seatingType: null,
        operatorName: 'Suresh Bike',
      },
    }));
  await prisma.vehicle.update({
    where: { id: bikeVehicle.id },
    data: { isAc: null, seatingType: null, operatorName: bikeVehicle.operatorName || 'Suresh Bike' },
  });

  // Pending car partner → UNDER_REVIEW with full docs (KYC Approvals queue)
  const pendingDriver = await prisma.driver.update({
    where: { id: pending.driver.id },
    data: {
      kycStatus: 'UNDER_REVIEW',
      kycSubmittedAt: new Date(Date.now() - 3 * 3600 * 1000),
      isOnline: false,
      city: 'Raipur',
      bankAccountName: 'Vikram Patel',
      bankAccountNo: '112233445566',
      bankIfsc: 'ICIC0001122',
    },
  });
  const pendingVehicle =
    (await prisma.vehicle.findFirst({ where: { plateNumber: 'CG04CD9012' } })) ||
    (await prisma.vehicle.create({
      data: {
        driverId: pendingDriver.id,
        categoryId: carCat.id,
        make: 'Maruti',
        model: 'Swift',
        color: 'White',
        plateNumber: 'CG04CD9012',
        year: 2020,
        isCommercial: true,
        isActive: true,
      },
    }));

  const reuploadDriver = await prisma.driver.update({
    where: { id: reupload.driver.id },
    data: {
      kycStatus: 'REUPLOAD_REQUIRED',
      kycSubmittedAt: new Date(Date.now() - 2 * 24 * 3600 * 1000),
      kycRemarks: 'Insurance copy is blurred. Please re-upload a clear photo.',
      isOnline: false,
      city: 'Raipur',
      bankAccountName: 'Deepak Tiwari',
      bankAccountNo: '556677889900',
      bankIfsc: 'AXIS0007788',
    },
  });
  const reuploadVehicle =
    (await prisma.vehicle.findFirst({ where: { plateNumber: 'CG04EF3344' } })) ||
    (await prisma.vehicle.create({
      data: {
        driverId: reuploadDriver.id,
        categoryId: autoCat.id,
        make: 'Piaggio',
        model: 'Ape',
        color: 'Green',
        plateNumber: 'CG04EF3344',
        year: 2019,
        isCommercial: true,
        isActive: true,
      },
    }));

  // Sample KYC docs (HTTPS placeholders) for CRM review screens — clickable in admin lightbox
  const KYC_SEED_LABEL = {
    AADHAAR: 'Aadhaar',
    DRIVING_LICENCE: 'Driving+licence',
    RC: 'Vehicle+RC',
    INSURANCE: 'Insurance',
    VEHICLE_PHOTO: 'Vehicle+photo',
    SELFIE: 'Selfie',
  };
  const KYC_SEED_COLORS = {
    AADHAAR: ['E8F5EF', '1B4D3E'],
    DRIVING_LICENCE: ['E8F0FA', '1E3A5F'],
    RC: ['F7F0E6', '5C3D1E'],
    INSURANCE: ['F0EAF7', '3D2A5C'],
    VEHICLE_PHOTO: ['EAF3EB', '2A4A2E'],
    SELFIE: ['F7EAF0', '4A2A3A'],
  };
  function seedKycUrl(docType) {
    const [bg, fg] = KYC_SEED_COLORS[docType] || ['DCE8E2', '0F3D2E'];
    const text = KYC_SEED_LABEL[docType] || docType;
    return `https://placehold.co/800x500/${bg}/${fg}/png?text=${text}&font=source-sans-pro`;
  }
  for (const [driverId, docs, status] of [
    [autoDriver.id, ['DRIVING_LICENCE', 'RC', 'INSURANCE', 'AADHAAR', 'SELFIE', 'VEHICLE_PHOTO'], 'APPROVED'],
    [bikeDriver.id, ['DRIVING_LICENCE', 'RC', 'INSURANCE', 'AADHAAR'], 'APPROVED'],
    [pendingDriver.id, ['DRIVING_LICENCE', 'RC', 'INSURANCE', 'AADHAAR', 'SELFIE', 'VEHICLE_PHOTO'], 'UNDER_REVIEW'],
    [reuploadDriver.id, ['DRIVING_LICENCE', 'RC', 'INSURANCE', 'AADHAAR'], 'REUPLOAD_REQUIRED'],
  ]) {
    for (const docType of docs) {
      const fileUrl = seedKycUrl(docType);
      const exists = await prisma.kycDocument.findFirst({ where: { driverId, docType } });
      if (!exists) {
        await prisma.kycDocument.create({
          data: {
            driverId,
            docType,
            fileUrl,
            status,
            remarks: status === 'REUPLOAD_REQUIRED' && docType === 'INSURANCE' ? 'Blurred image' : null,
            expiryDate: ['DRIVING_LICENCE', 'RC', 'INSURANCE'].includes(docType)
              ? new Date(Date.now() + 365 * 24 * 3600 * 1000)
              : null,
          },
        });
      } else {
        const patch = {};
        if (exists.status !== status) patch.status = status;
        if (!exists.fileUrl || String(exists.fileUrl).startsWith('local://')) patch.fileUrl = fileUrl;
        if (Object.keys(patch).length) {
          await prisma.kycDocument.update({ where: { id: exists.id }, data: patch });
        }
      }
    }
  }
  void pendingVehicle;
  void reuploadVehicle;

  // Coupons
  const couponFrom = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const couponTo = new Date(Date.now() + 90 * 24 * 3600 * 1000);
  for (const c of [
    {
      code: 'WELCOME50',
      description: '₹50 off first city rides',
      discountType: 'FLAT',
      discountValue: 50,
      maxDiscount: 50,
      minFare: 80,
      usageLimit: 1000,
      usedCount: 12,
    },
    {
      code: 'PATH10',
      description: '10% off city rides (max ₹100)',
      discountType: 'PERCENT',
      discountValue: 10,
      maxDiscount: 100,
      minFare: 100,
      usageLimit: 500,
      usedCount: 3,
    },
    {
      code: 'WEEKEND25',
      description: '₹25 weekend flat off',
      discountType: 'FLAT',
      discountValue: 25,
      maxDiscount: 25,
      minFare: 60,
      usageLimit: null,
      usedCount: 0,
    },
  ]) {
    await prisma.coupon.upsert({
      where: { code: c.code },
      create: { ...c, validFrom: couponFrom, validTo: couponTo, isActive: true },
      update: { isActive: true, validTo: couponTo, description: c.description },
    });
  }

  // Settings used by apps / CRM
  await prisma.systemSetting.upsert({
    where: { key: 'fees' },
    create: {
      key: 'fees',
      value: { cancellationFee: 20, waitingChargeEnabled: true, gstPct: 0, driverWithdrawalMin: 1000 },
    },
    update: {},
  });
  await prisma.systemSetting.upsert({
    where: { key: 'partner_dues' },
    create: { key: 'partner_dues', value: { maxDues: 500 } },
    update: {},
  });
  await prisma.systemSetting.upsert({
    where: { key: 'safety' },
    create: {
      key: 'safety',
      value: {
        onCallPhones: ['9999999999'],
        sosPingSeconds: 5,
        multiCitySelfieRequired: true,
        multiCitySelfieAllowSlugs: ['car', 'auto', 'taxi', 'cab'],
        multiCitySelfieExcludeSlugs: ['bus', 'bike', 'e-rick', 'erick', 'erickshaw'],
        voiceRecordingEnabled: true,
        voiceRecordingAllowSlugs: ['car', 'auto', 'taxi', 'cab'],
        emergencyNumber: '112',
        sosEnabled: true,
      },
    },
    update: {},
  });
  await prisma.systemSetting.upsert({
    where: { key: 'kyc' },
    create: { key: 'kyc', value: { verificationMode: 'MANUAL' } },
    update: {},
  });
  const siteContentDefaults = require('../src/lib/siteContentDefaults');
  await prisma.systemSetting.upsert({
    where: { key: 'content' },
    create: { key: 'content', value: siteContentDefaults },
    update: {},
  });
  await prisma.systemSetting.upsert({
    where: { key: 'announcement' },
    create: {
      key: 'announcement',
      value: {
        active: false,
        text: '',
        link: '',
        tone: 'info',
        places: [],
      },
    },
    // Clear the old seeded “Welcome to Path Mitra” banner on re-seed
    update: {
      value: {
        active: false,
        text: '',
        link: '',
        tone: 'info',
        places: [],
      },
    },
  });
  await prisma.systemSetting.upsert({
    where: { key: 'approvals' },
    create: { key: 'approvals', value: { payoutThreshold: 5000 } },
    update: {},
  });

  // Completed rides for history / CRM
  async function ensureRide(rideNumber, data) {
    const existing = await prisma.ride.findUnique({ where: { rideNumber } });
    if (existing) return existing;
    return prisma.ride.create({ data: { rideNumber, ...data } });
  }

  const completedAt = new Date(Date.now() - 2 * 3600 * 1000);
  const ride1 = await ensureRide('PM-SEED-1001', {
    type: 'CITY_RIDE',
    status: 'COMPLETED',
    customerId: passenger.customer.id,
    driverId: autoDriver.id,
    vehicleId: autoVehicle.id,
    categoryId: autoCat.id,
    pickupAddress: 'Gol Bazar, Bilaspur',
    pickupLat: 22.0782,
    pickupLng: 82.1495,
    dropAddress: 'Rama Magneto Mall, Bilaspur',
    dropLat: 22.0734,
    dropLng: 82.1568,
    fromCity: 'Bilaspur',
    toCity: 'Bilaspur',
    estimatedFare: 120,
    finalFare: 118,
    distanceKm: 4.2,
    durationMin: 14,
    commissionPct: autoCat.commissionPct,
    commissionAmt: Number(((118 * autoCat.commissionPct) / 100).toFixed(2)),
    driverEarning: Number((118 - (118 * autoCat.commissionPct) / 100).toFixed(2)),
    paymentMethod: 'WALLET',
    paymentStatus: 'PAID',
    paidVia: 'WALLET',
    assignedAt: new Date(completedAt.getTime() - 20 * 60000),
    arrivedAt: new Date(completedAt.getTime() - 12 * 60000),
    startedAt: new Date(completedAt.getTime() - 10 * 60000),
    completedAt,
  });

  await ensureTxn(passenger.wallet.id, {
    type: 'RIDE_DEBIT',
    amount: -118,
    notes: `Ride ${ride1.rideNumber}`,
    rideId: ride1.id,
  });
  await ensureTxn(auto.wallet.id, {
    type: 'EARNING',
    amount: ride1.driverEarning,
    notes: `Earning for ${ride1.rideNumber}`,
    rideId: ride1.id,
    driverId: autoDriver.id,
  });

  const ride2 = await ensureRide('PM-SEED-1002', {
    type: 'CITY_RIDE',
    status: 'COMPLETED',
    customerId: passenger.customer.id,
    driverId: bikeDriver.id,
    vehicleId: bikeVehicle.id,
    categoryId: bikeCat.id,
    pickupAddress: 'Bilaspur Railway Station',
    pickupLat: 22.0626,
    pickupLng: 82.1617,
    dropAddress: 'Vyapar Vihar, Bilaspur',
    dropLat: 22.0905,
    dropLng: 82.1482,
    fromCity: 'Bilaspur',
    toCity: 'Bilaspur',
    estimatedFare: 65,
    finalFare: 70,
    distanceKm: 3.1,
    durationMin: 11,
    commissionPct: bikeCat.commissionPct,
    commissionAmt: Number(((70 * bikeCat.commissionPct) / 100).toFixed(2)),
    driverEarning: Number((70 - (70 * bikeCat.commissionPct) / 100).toFixed(2)),
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    paidVia: 'CASH',
    assignedAt: new Date(completedAt.getTime() - 50 * 60000),
    arrivedAt: new Date(completedAt.getTime() - 42 * 60000),
    startedAt: new Date(completedAt.getTime() - 40 * 60000),
    completedAt: new Date(completedAt.getTime() - 30 * 60000),
  });
  await ensureTxn(bike.wallet.id, {
    type: 'COMMISSION',
    amount: -ride2.commissionAmt,
    notes: `Platform commission on ${ride2.rideNumber}`,
    rideId: ride2.id,
    driverId: bikeDriver.id,
  });

  const cancelledAt = new Date(Date.now() - 24 * 3600 * 1000);
  await ensureRide('PM-SEED-1003', {
    type: 'CITY_RIDE',
    status: 'CANCELLED',
    customerId: passenger2.customer.id,
    categoryId: carCat.id,
    pickupAddress: 'Telibandha, Raipur',
    pickupLat: 21.2418,
    pickupLng: 81.6542,
    dropAddress: 'Magneto The Mall, Raipur',
    dropLat: 21.2324,
    dropLng: 81.6631,
    fromCity: 'Raipur',
    toCity: 'Raipur',
    estimatedFare: 160,
    paymentMethod: 'WALLET',
    paymentStatus: 'PENDING',
    cancelledBy: 'CUSTOMER',
    cancelReason: 'Changed plans',
    cancelledAt,
  });

  // Notifications
  for (const [userId, title, body] of [
    [passenger.id, 'Welcome to Path Mitra', 'Your wallet has ₹500. Book a city ride anytime.'],
    [auto.id, 'KYC approved', 'You can go online and accept jobs.'],
    [bike.id, 'Trip completed', 'Cash trip PM-SEED-1002 commission was added as dues.'],
  ]) {
    const exists = await prisma.notification.findFirst({ where: { userId, title } });
    if (!exists) {
      await prisma.notification.create({
        data: { userId, title, body, data: { type: 'SYSTEM' } },
      });
    }
  }

  // Live / searchable rides for Rides + dashboard attention
  await ensureRide('PM-SEED-1004', {
    type: 'CITY_RIDE',
    status: 'SEARCHING',
    customerId: passenger2.customer.id,
    categoryId: autoCat.id,
    pickupAddress: 'Telibandha, Raipur',
    pickupLat: 21.2418,
    pickupLng: 81.6542,
    dropAddress: 'VIP Road, Raipur',
    dropLat: 21.2512,
    dropLng: 81.6415,
    fromCity: 'Raipur',
    toCity: 'Raipur',
    estimatedFare: 95,
    distanceKm: 3.8,
    durationMin: 12,
    paymentMethod: 'CASH',
    paymentStatus: 'PENDING',
    requestedAt: new Date(Date.now() - 4 * 60000),
  });

  // —— Partner demand heatmap fixtures (Bilaspur + Raipur) ——
  // Always refresh createdAt so re-seed keeps cells inside the 45‑min heat window.
  // Pickups only — never used as exact pins on the partner map (H3 aggregated).
  const { toCell: heatZone } = require('../src/lib/h3Cells');
  async function upsertHeatRide(rideNumber, data) {
    const createdAt = data.createdAt || new Date();
    const existing = await prisma.ride.findUnique({ where: { rideNumber } });
    const payload = {
      ...data,
      createdAt,
      requestedAt: data.requestedAt || createdAt,
      dispatchZone: data.dispatchZone || heatZone(data.pickupLat, data.pickupLng, 4),
    };
    if (existing) {
      return prisma.ride.update({
        where: { id: existing.id },
        data: {
          status: payload.status,
          categoryId: payload.categoryId,
          pickupAddress: payload.pickupAddress,
          pickupLat: payload.pickupLat,
          pickupLng: payload.pickupLng,
          dropAddress: payload.dropAddress,
          dropLat: payload.dropLat,
          dropLng: payload.dropLng,
          fromCity: payload.fromCity,
          toCity: payload.toCity,
          estimatedFare: payload.estimatedFare,
          distanceKm: payload.distanceKm,
          durationMin: payload.durationMin,
          paymentMethod: payload.paymentMethod,
          paymentStatus: payload.paymentStatus,
          createdAt: payload.createdAt,
          requestedAt: payload.requestedAt,
          dispatchZone: payload.dispatchZone,
          driverId: payload.driverId ?? null,
          vehicleId: payload.vehicleId ?? null,
        },
      });
    }
    return prisma.ride.create({ data: { rideNumber, ...payload } });
  }

  const heatSpots = [
    // Bilaspur — Auto (partner 9811122880)
    { n: 'PM-HEAT-BIL-A1', cat: autoCat.id, addr: 'Gol Bazar, Bilaspur', lat: 22.0782, lng: 82.1495, drop: 'Vyapar Vihar, Bilaspur', dLat: 22.0905, dLng: 82.1482, city: 'Bilaspur', minAgo: 2, status: 'SEARCHING', fare: 80 },
    { n: 'PM-HEAT-BIL-A2', cat: autoCat.id, addr: 'Nehru Chowk, Bilaspur', lat: 22.0815, lng: 82.1458, drop: 'Rama Magneto Mall, Bilaspur', dLat: 22.0734, dLng: 82.1568, city: 'Bilaspur', minAgo: 5, status: 'SEARCHING', fare: 95 },
    { n: 'PM-HEAT-BIL-A3', cat: autoCat.id, addr: 'Bilaspur New Bus Stand', lat: 22.0797, lng: 82.1409, drop: 'Torwa Chowk, Bilaspur', dLat: 22.0558, dLng: 82.1752, city: 'Bilaspur', minAgo: 8, status: 'SEARCHING', fare: 110 },
    { n: 'PM-HEAT-BIL-A4', cat: autoCat.id, addr: 'Bilaspur Railway Station', lat: 22.0626, lng: 82.1617, drop: 'Gol Bazar, Bilaspur', dLat: 22.0782, dLng: 82.1495, city: 'Bilaspur', minAgo: 12, status: 'CANCELLED', fare: 70 },
    { n: 'PM-HEAT-BIL-A5', cat: autoCat.id, addr: 'Vyapar Vihar, Bilaspur', lat: 22.0905, lng: 82.1482, drop: 'Nehru Chowk, Bilaspur', dLat: 22.0815, dLng: 82.1458, city: 'Bilaspur', minAgo: 18, status: 'ASSIGNED', fare: 85 },
    { n: 'PM-HEAT-BIL-A6', cat: autoCat.id, addr: 'Rama Magneto Mall, Bilaspur', lat: 22.0734, lng: 82.1568, drop: 'Bus Stand, Bilaspur', dLat: 22.0797, dLng: 82.1409, city: 'Bilaspur', minAgo: 25, status: 'COMPLETED', fare: 90 },
    { n: 'PM-HEAT-BIL-A7', cat: autoCat.id, addr: 'Torwa Chowk, Bilaspur', lat: 22.0558, lng: 82.1752, drop: 'Railway Station, Bilaspur', dLat: 22.0626, dLng: 82.1617, city: 'Bilaspur', minAgo: 3, status: 'SEARCHING', fare: 100 },
    // Bilaspur — Bike (partner 9811122881)
    { n: 'PM-HEAT-BIL-B1', cat: bikeCat.id, addr: 'Gol Bazar, Bilaspur', lat: 22.0782, lng: 82.1495, drop: 'Vyapar Vihar, Bilaspur', dLat: 22.0905, dLng: 82.1482, city: 'Bilaspur', minAgo: 4, status: 'SEARCHING', fare: 45 },
    { n: 'PM-HEAT-BIL-B2', cat: bikeCat.id, addr: 'Nehru Chowk, Bilaspur', lat: 22.0815, lng: 82.1458, drop: 'Magneto Mall, Bilaspur', dLat: 22.0734, dLng: 82.1568, city: 'Bilaspur', minAgo: 9, status: 'SEARCHING', fare: 50 },
    { n: 'PM-HEAT-BIL-B3', cat: bikeCat.id, addr: 'Railway Station, Bilaspur', lat: 22.0626, lng: 82.1617, drop: 'Bus Stand, Bilaspur', dLat: 22.0797, dLng: 82.1409, city: 'Bilaspur', minAgo: 15, status: 'CANCELLED', fare: 40 },
    // Raipur — Auto (Deepak / reupload partner city; also useful if auto goes online there)
    { n: 'PM-HEAT-RAI-A1', cat: autoCat.id, addr: 'Telibandha, Raipur', lat: 21.2418, lng: 81.6542, drop: 'VIP Road, Raipur', dLat: 21.2512, dLng: 81.6415, city: 'Raipur', minAgo: 3, status: 'SEARCHING', fare: 90 },
    { n: 'PM-HEAT-RAI-A2', cat: autoCat.id, addr: 'Pandri Bus Stand, Raipur', lat: 21.2465, lng: 81.661, drop: 'GE Road, Raipur', dLat: 21.2355, dLng: 81.6488, city: 'Raipur', minAgo: 6, status: 'SEARCHING', fare: 85 },
    { n: 'PM-HEAT-RAI-A3', cat: autoCat.id, addr: 'Magneto The Mall, Raipur', lat: 21.2324, lng: 81.6631, drop: 'Shankar Nagar, Raipur', dLat: 21.2446, dLng: 81.6298, city: 'Raipur', minAgo: 10, status: 'SEARCHING', fare: 105 },
    { n: 'PM-HEAT-RAI-A4', cat: autoCat.id, addr: 'Raipur Railway Station', lat: 21.258, lng: 81.629, drop: 'Telibandha, Raipur', dLat: 21.2418, dLng: 81.6542, city: 'Raipur', minAgo: 14, status: 'CANCELLED', fare: 75 },
    { n: 'PM-HEAT-RAI-A5', cat: autoCat.id, addr: 'VIP Road, Raipur', lat: 21.2512, lng: 81.6415, drop: 'Pandri, Raipur', dLat: 21.2465, dLng: 81.661, city: 'Raipur', minAgo: 20, status: 'ASSIGNED', fare: 88 },
    { n: 'PM-HEAT-RAI-A6', cat: autoCat.id, addr: 'GE Road, Raipur', lat: 21.2355, lng: 81.6488, drop: 'Magneto Mall, Raipur', dLat: 21.2324, dLng: 81.6631, city: 'Raipur', minAgo: 7, status: 'SEARCHING', fare: 92 },
    { n: 'PM-HEAT-RAI-A7', cat: autoCat.id, addr: 'Shankar Nagar, Raipur', lat: 21.2446, lng: 81.6298, drop: 'Railway Station, Raipur', dLat: 21.258, dLng: 81.629, city: 'Raipur', minAgo: 28, status: 'COMPLETED', fare: 98 },
    // Raipur — Bike + Car clusters
    { n: 'PM-HEAT-RAI-B1', cat: bikeCat.id, addr: 'Telibandha, Raipur', lat: 21.2418, lng: 81.6542, drop: 'GE Road, Raipur', dLat: 21.2355, dLng: 81.6488, city: 'Raipur', minAgo: 5, status: 'SEARCHING', fare: 48 },
    { n: 'PM-HEAT-RAI-B2', cat: bikeCat.id, addr: 'VIP Road, Raipur', lat: 21.2512, lng: 81.6415, drop: 'Shankar Nagar, Raipur', dLat: 21.2446, dLng: 81.6298, city: 'Raipur', minAgo: 11, status: 'SEARCHING', fare: 42 },
    { n: 'PM-HEAT-RAI-C1', cat: carCat.id, addr: 'Pandri Bus Stand, Raipur', lat: 21.2465, lng: 81.661, drop: 'Magneto The Mall, Raipur', dLat: 21.2324, dLng: 81.6631, city: 'Raipur', minAgo: 4, status: 'SEARCHING', fare: 160 },
    { n: 'PM-HEAT-RAI-C2', cat: carCat.id, addr: 'Railway Station, Raipur', lat: 21.258, lng: 81.629, drop: 'VIP Road, Raipur', dLat: 21.2512, dLng: 81.6415, city: 'Raipur', minAgo: 16, status: 'CANCELLED', fare: 140 },
  ];

  for (const spot of heatSpots) {
    const when = new Date(Date.now() - spot.minAgo * 60000);
    await upsertHeatRide(spot.n, {
      type: 'CITY_RIDE',
      status: spot.status,
      customerId: spot.city === 'Raipur' ? passenger2.customer.id : passenger.customer.id,
      categoryId: spot.cat,
      pickupAddress: spot.addr,
      pickupLat: spot.lat,
      pickupLng: spot.lng,
      dropAddress: spot.drop,
      dropLat: spot.dLat,
      dropLng: spot.dLng,
      fromCity: spot.city,
      toCity: spot.city,
      estimatedFare: spot.fare,
      distanceKm: 3.2,
      durationMin: 12,
      paymentMethod: 'CASH',
      paymentStatus: spot.status === 'COMPLETED' ? 'PAID' : 'PENDING',
      createdAt: when,
      requestedAt: when,
      ...(spot.status === 'CANCELLED'
        ? { cancelledAt: new Date(when.getTime() + 3 * 60000), cancelReason: 'Seed heat fixture' }
        : {}),
      ...(spot.status === 'COMPLETED'
        ? { completedAt: new Date(when.getTime() + 20 * 60000), finalFare: spot.fare }
        : {}),
    });
  }

  await ensureRide('PM-SEED-1005', {
    type: 'CITY_RIDE',
    status: 'IN_PROGRESS',
    customerId: passenger.customer.id,
    driverId: autoDriver.id,
    vehicleId: autoVehicle.id,
    categoryId: autoCat.id,
    pickupAddress: 'Nehru Chowk, Bilaspur',
    pickupLat: 22.0815,
    pickupLng: 82.1458,
    dropAddress: 'Torwa Chowk, Bilaspur',
    dropLat: 22.0558,
    dropLng: 82.1752,
    fromCity: 'Bilaspur',
    toCity: 'Bilaspur',
    estimatedFare: 110,
    distanceKm: 5.1,
    durationMin: 16,
    paymentMethod: 'UPI',
    paymentStatus: 'PENDING',
    assignedAt: new Date(Date.now() - 18 * 60000),
    arrivedAt: new Date(Date.now() - 12 * 60000),
    startedAt: new Date(Date.now() - 10 * 60000),
  });

  await ensureRide('PM-SEED-1006', {
    type: 'MULTI_CITY',
    status: 'COMPLETED',
    customerId: passenger2.customer.id,
    driverId: autoDriver.id,
    vehicleId: autoVehicle.id,
    categoryId: carCat.id,
    pickupAddress: 'Bilaspur New Bus Stand',
    pickupLat: 22.0797,
    pickupLng: 82.1409,
    dropAddress: 'Raipur Pandri Bus Stand',
    dropLat: 21.2465,
    dropLng: 81.661,
    fromCity: 'Bilaspur',
    toCity: 'Raipur',
    estimatedFare: 2200,
    finalFare: 2200,
    distanceKm: 112,
    durationMin: 150,
    commissionPct: carCat.commissionPct,
    commissionAmt: Number(((2200 * carCat.commissionPct) / 100).toFixed(2)),
    driverEarning: Number((2200 - (2200 * carCat.commissionPct) / 100).toFixed(2)),
    paymentMethod: 'WALLET',
    paymentStatus: 'PAID',
    paidVia: 'WALLET',
    assignedAt: new Date(Date.now() - 5 * 3600 * 1000),
    startedAt: new Date(Date.now() - 4.5 * 3600 * 1000),
    completedAt: new Date(Date.now() - 2 * 3600 * 1000),
  });

  await ensureRide('PM-SEED-1007', {
    type: 'PARCEL',
    status: 'COMPLETED',
    customerId: passenger.customer.id,
    driverId: bikeDriver.id,
    vehicleId: bikeVehicle.id,
    categoryId: bikeCat.id,
    pickupAddress: 'Gol Bazar, Bilaspur',
    pickupLat: 22.0782,
    pickupLng: 82.1495,
    dropAddress: 'Vyapar Vihar, Bilaspur',
    dropLat: 22.0905,
    dropLng: 82.1482,
    fromCity: 'Bilaspur',
    toCity: 'Bilaspur',
    parcelDesc: 'Documents envelope',
    estimatedFare: 55,
    finalFare: 55,
    distanceKm: 2.4,
    durationMin: 9,
    commissionPct: bikeCat.commissionPct,
    commissionAmt: Number(((55 * bikeCat.commissionPct) / 100).toFixed(2)),
    driverEarning: Number((55 - (55 * bikeCat.commissionPct) / 100).toFixed(2)),
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    paidVia: 'CASH',
    assignedAt: new Date(Date.now() - 28 * 3600 * 1000),
    completedAt: new Date(Date.now() - 27 * 3600 * 1000),
  });

  // Rating on completed city ride
  const rated = await prisma.ride.findUnique({ where: { rideNumber: 'PM-SEED-1001' } });
  if (rated) {
    const existingRating = await prisma.rating.findFirst({ where: { rideId: rated.id } });
    if (!existingRating) {
      await prisma.rating.create({
        data: {
          rideId: rated.id,
          customerId: passenger.customer.id,
          score: 5,
          review: 'Smooth trip, polite partner.',
        },
      });
    }
  }

  // Withdrawals
  if (!(await prisma.withdrawalRequest.findFirst({ where: { driverId: autoDriver.id, amount: 1000, status: 'PENDING' } }))) {
    await prisma.withdrawalRequest.create({
      data: {
        driverId: autoDriver.id,
        amount: 1000,
        status: 'PENDING',
        bankAccountName: 'Ramesh Sahu',
        bankAccountNo: '123456789012',
        bankIfsc: 'SBIN0001234',
      },
    });
  }
  if (!(await prisma.withdrawalRequest.findFirst({ where: { driverId: bikeDriver.id, amount: 1200, status: 'PAID' } }))) {
    await prisma.withdrawalRequest.create({
      data: {
        driverId: bikeDriver.id,
        amount: 1200,
        status: 'PAID',
        bankAccountName: 'Suresh Yadav',
        bankAccountNo: '987654321098',
        bankIfsc: 'HDFC0002345',
        payoutRef: 'UTRSEED987654',
        processedBy: admin.id,
        processedAt: new Date(Date.now() - 36 * 3600 * 1000),
        adminNotes: 'Paid via NEFT (seed)',
      },
    });
  }

  // Complaints
  if (!(await prisma.complaint.findFirst({ where: { subject: 'Partner took a longer route' } }))) {
    await prisma.complaint.create({
      data: {
        userId: passenger.id,
        rideId: ride1.id,
        subject: 'Partner took a longer route',
        description: 'The trip went via Torwa instead of the direct road. Fare felt high.',
        status: 'OPEN',
      },
    });
  }
  if (!(await prisma.complaint.findFirst({ where: { subject: 'Wallet top-up delayed' } }))) {
    await prisma.complaint.create({
      data: {
        userId: passenger2.id,
        subject: 'Wallet top-up delayed',
        description: 'Paid via UPI but wallet balance updated after 10 minutes.',
        status: 'RESOLVED',
        adminNotes: 'Gateway lag — credited manually. Closed.',
      },
    });
  }

  // SOS / Safety desk
  if (!(await prisma.incident.findUnique({ where: { number: 'SOS-SEED-001' } }))) {
    const incident = await prisma.incident.create({
      data: {
        number: 'SOS-SEED-001',
        status: 'OPEN',
        raisedById: passenger.id,
        raisedRole: 'CUSTOMER',
        rideId: (await prisma.ride.findUnique({ where: { rideNumber: 'PM-SEED-1005' } }))?.id || null,
        lat: 22.07,
        lng: 82.16,
        note: 'Felt unsafe — seed SOS for Safety desk',
        snapshot: {
          name: passenger.name,
          phone: passenger.phone,
          rideNumber: 'PM-SEED-1005',
          city: 'Bilaspur',
        },
        events: {
          create: [
            { type: 'SOS_PRESSED', note: 'Passenger pressed SOS', actorId: passenger.id },
            { type: 'LOCATION', note: 'Initial location', meta: { lat: 22.07, lng: 82.16 } },
          ],
        },
        locations: {
          create: [
            { lat: 22.07, lng: 82.16 },
            { lat: 22.0712, lng: 82.161 },
          ],
        },
      },
    });
    void incident;
  }

  // Emergency contacts
  for (const [userId, name, phone] of [
    [passenger.id, 'Priya Verma', '9876500001'],
    [auto.id, 'Sunita Sahu', '9876500002'],
  ]) {
    await prisma.emergencyContact.upsert({
      where: { userId_phone: { userId, phone } },
      create: { userId, name, phone },
      update: { name },
    });
  }

  // Wallet top-up payment (Wallets → Razorpay top-ups)
  if (!(await prisma.payment.findFirst({ where: { razorpayOrderId: 'order_seed_topup_1' } }))) {
    await prisma.payment.create({
      data: {
        userId: passenger.id,
        amount: 500,
        status: 'SUCCESS',
        gateway: 'RAZORPAY',
        razorpayOrderId: 'order_seed_topup_1',
        razorpayPaymentId: 'pay_seed_topup_1',
        purpose: 'WALLET_TOPUP',
        referenceId: passenger.wallet.id,
      },
    });
  }

  // Audit sample
  if (!(await prisma.auditLog.findFirst({ where: { action: 'SEED_COMPLETE', entityId: 'seed' } }))) {
    await prisma.auditLog.create({
      data: {
        action: 'SEED_COMPLETE',
        entity: 'System',
        entityId: 'seed',
        userId: admin.id,
        after: { note: 'Local CRM seed applied' },
      },
    });
  }

  // Re-read wallet balances after seed txns may not match absolute set — reset display balances
  await setWalletBalance(passenger.wallet.id, 500);
  await setWalletBalance(auto.wallet.id, 1850);
  await setWalletBalance(bike.wallet.id, 450);
  await setWalletBalance(passenger2.wallet.id, 200);
  await setWalletBalance(pending.wallet.id, 0);
  await setWalletBalance(reupload.wallet.id, 0);

  // Corridor match fixture: Bilaspur → Bhatapara → Raipur tomorrow (auto = flexible pins)
  const points = await prisma.pickupPoint.findMany({
    where: {
      OR: [
        { name: 'Bilaspur New Bus Stand' },
        { name: { contains: 'Bhatapara', mode: 'insensitive' } },
        { name: { contains: 'Raipur', mode: 'insensitive' }, city: { equals: 'Raipur', mode: 'insensitive' } },
      ],
    },
  });
  const bilaspur = points.find((p) => p.name.includes('Bilaspur')) || points[0];
  const bhatapara = points.find((p) => /bhatapara/i.test(p.name) || /bhatapara/i.test(p.city || '')) || null;
  const raipur = points.find((p) => p.city === 'Raipur' || /raipur/i.test(p.name)) || points[points.length - 1];
  if (bilaspur && raipur) {
    const departAt = new Date(Date.now() + 26 * 3600 * 1000);
    const exists = await prisma.routeTrip.findFirst({
      where: { tripNumber: { startsWith: 'RTSEED' }, driverId: autoDriver.id, status: 'SCHEDULED' },
    });
    if (!exists) {
      const stops = bhatapara
        ? [
            { seq: 0, point: bilaspur, offsetMin: 0, fareFromStart: 0 },
            { seq: 1, point: bhatapara, offsetMin: 70, fareFromStart: 80 },
            { seq: 2, point: raipur, offsetMin: 150, fareFromStart: 180 },
          ]
        : [
            { seq: 0, point: bilaspur, offsetMin: 0, fareFromStart: 0 },
            { seq: 1, point: raipur, offsetMin: 150, fareFromStart: 180 },
          ];
      const trip = await prisma.routeTrip.create({
        data: {
          tripNumber: `RTSEED${String(Date.now()).slice(-6)}`,
          driverId: autoDriver.id,
          vehicleId: autoVehicle.id,
          status: 'SCHEDULED',
          seatsTotal: 3,
          departAt,
          fromCity: bilaspur.city,
          toCity: raipur.city,
          acceptParcels: true,
          stops: {
            create: stops.map((s) => ({
              seq: s.seq,
              pointId: s.point.id,
              name: s.point.name,
              city: s.point.city,
              lat: s.point.lat,
              lng: s.point.lng,
              offsetMin: s.offsetMin,
              fareFromStart: s.fareFromStart,
              scheduledAt: new Date(departAt.getTime() + s.offsetMin * 60000),
            })),
          },
        },
      });
      const ymd = (() => {
        const x = new Date(departAt.getTime() + 330 * 60000);
        return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`;
      })();
      await prisma.corridorIntent.create({
        data: {
          customerId: passenger.customer.id,
          dateYmd: ymd,
          seats: 1,
          fromCity: bilaspur.city,
          toCity: raipur.city,
          fromLat: bilaspur.lat,
          fromLng: bilaspur.lng,
          fromLabel: bilaspur.name,
          toLat: raipur.lat,
          toLng: raipur.lng,
          toLabel: raipur.name,
          categorySlug: 'auto',
          corridor: 'Bilaspur–Raipur',
          status: 'OPEN',
          expiresAt: new Date(departAt.getTime() + 12 * 3600 * 1000),
        },
      });
      console.log('Corridor seed trip:', trip.tripNumber, ymd);
    }
  }

  // Route booking on seed trip (if present)
  const seedTrip = await prisma.routeTrip.findFirst({
    where: { tripNumber: { startsWith: 'RTSEED' }, driverId: autoDriver.id },
    include: { stops: { orderBy: { seq: 'asc' } }, bookings: true },
  });
  if (seedTrip && seedTrip.stops.length >= 2 && !seedTrip.bookings.length) {
    const last = seedTrip.stops[seedTrip.stops.length - 1];
    await prisma.routeBooking.create({
      data: {
        code: `BKSEED${String(Date.now()).slice(-6)}`,
        tripId: seedTrip.id,
        customerId: passenger.customer.id,
        kind: 'SEAT',
        source: 'APP',
        fromSeq: 0,
        toSeq: last.seq,
        seats: 1,
        fare: last.fareFromStart || 180,
        commissionPct: 8,
        status: 'CONFIRMED',
        boardingOtp: '4821',
        paymentMethod: 'WALLET',
        paymentStatus: 'HELD',
      },
    });
  }

  // ——— Schedule marketplace demo: Telibandha → Sarsiwa (bus / car / auto / bike) ———
  const busCat = catsBySlug.bus;
  const allPoints = await prisma.pickupPoint.findMany();
  const telibandha = allPoints.find((p) => /telibandha/i.test(p.name)) || null;
  const sarsiwa =
    allPoints.find((p) => /sarsiwa/i.test(p.name)) ||
    (await prisma.pickupPoint.create({
      data: {
        name: 'Sarsiwa',
        city: 'Sarsiwa',
        state: 'Chhattisgarh',
        corridor: 'Raipur–Sarsiwa',
        lat: 21.3524,
        lng: 82.4186,
      },
    }));
  const bhilai = allPoints.find((p) => /bhilai|supela/i.test(p.name)) || null;

  async function ensurePartnerVehicle({
    phone,
    name,
    city,
    plate,
    categoryId,
    make,
    model,
    color,
    seatsHint,
    isAc,
    seatingType,
    operatorName,
    lat,
    lng,
  }) {
    const u = await ensureUser({ phone, name, role: 'DRIVER', city });
    const driver = await prisma.driver.update({
      where: { id: u.driver.id },
      data: {
        kycStatus: 'APPROVED',
        kycSubmittedAt: new Date(),
        isOnline: true,
        currentLat: lat,
        currentLng: lng,
        lastLocationAt: new Date(),
        city,
        bankAccountName: name,
        bankAccountNo: `9${phone.slice(-11)}`.slice(0, 12),
        bankIfsc: 'SBIN0009999',
      },
    });
    let vehicle = await prisma.vehicle.findFirst({ where: { plateNumber: plate } });
    if (!vehicle) {
      vehicle = await prisma.vehicle.create({
        data: {
          driverId: driver.id,
          categoryId,
          make,
          model,
          color,
          plateNumber: plate,
          year: 2022,
          isCommercial: true,
          isActive: true,
          isAc,
          seatingType,
          operatorName,
        },
      });
    } else {
      vehicle = await prisma.vehicle.update({
        where: { id: vehicle.id },
        data: { isAc, seatingType, operatorName, categoryId, make, model, color, isActive: true },
      });
    }
    return { driver, vehicle, seatsHint };
  }

  async function ensureScheduleTrip({
    code,
    driverId,
    vehicleId,
    seatsTotal,
    standingTotal = 0,
    departAt,
    fromCity,
    toCity,
    stops,
    status = 'SCHEDULED',
    currentLat = null,
    currentLng = null,
    lastLocationAt = null,
    startedAt = null,
  }) {
    const stopRows = stops.map((s) => ({
      seq: s.seq,
      pointId: s.point.id,
      name: s.point.name,
      city: s.point.city,
      lat: s.point.lat,
      lng: s.point.lng,
      offsetMin: s.offsetMin,
      fareFromStart: s.fareFromStart,
      scheduledAt: new Date(departAt.getTime() + s.offsetMin * 60000),
      departedAt: s.departedAt || null,
      arrivedAt: s.arrivedAt || null,
    }));
    const existing = await prisma.routeTrip.findFirst({
      where: { tripNumber: code },
      include: { stops: true },
    });
    const liveFields = {
      status,
      currentLat,
      currentLng,
      lastLocationAt,
      startedAt: status === 'RUNNING' ? startedAt || departAt : null,
      completedAt: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
    };
    if (existing) {
      // Roll forward seed trips so re-seed keeps today/future windows fresh
      await prisma.routeTripStop.deleteMany({ where: { tripId: existing.id } });
      return prisma.routeTrip.update({
        where: { id: existing.id },
        data: {
          driverId,
          vehicleId,
          seatsTotal,
          standingTotal,
          departAt,
          fromCity,
          toCity,
          acceptParcels: true,
          ...liveFields,
          stops: { create: stopRows },
        },
        include: { stops: true },
      });
    }
    return prisma.routeTrip.create({
      data: {
        tripNumber: code,
        driverId,
        vehicleId,
        seatsTotal,
        standingTotal,
        departAt,
        fromCity,
        toCity,
        acceptParcels: true,
        ...liveFields,
        stops: { create: stopRows },
      },
    });
  }

  /** Interpolate a point along A→B (t in 0..1) for live GPS seed pins */
  function lerpCoord(a, b, t) {
    return {
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
    };
  }

  /** Today + next N-1 days of marketplace schedule inventory */
  const SCHEDULE_SEED_DAYS = 14;
  const scheduleDayOffsets = Array.from({ length: SCHEDULE_SEED_DAYS }, (_, i) => i);

  /** Drop previous RTS* / RTSEED* trips so re-seed always gets fresh today/future times */
  async function wipeSeedScheduleTrips() {
    const trips = await prisma.routeTrip.findMany({
      where: {
        OR: [
          { tripNumber: { startsWith: 'RTS' } },
          { tripNumber: { startsWith: 'RTSEED' } },
        ],
      },
      select: { id: true, tripNumber: true },
    });
    if (!trips.length) {
      console.log('Schedule seed wipe: no prior RTS/RTSEED trips');
      return;
    }
    const ids = trips.map((t) => t.id);
    await prisma.corridorRequest.deleteMany({ where: { tripId: { in: ids } } });
    await prisma.routeBooking.deleteMany({ where: { tripId: { in: ids } } });
    await prisma.routeTripStop.deleteMany({ where: { tripId: { in: ids } } });
    await prisma.routeTrip.deleteMany({ where: { id: { in: ids } } });
    console.log(`Schedule seed wipe: removed ${ids.length} old trips`);
  }

  await wipeSeedScheduleTrips();

  if (telibandha && sarsiwa && busCat && carCat) {
    const muskan = await ensurePartnerVehicle({
      phone: '9811122890',
      name: 'Muskan Travels',
      city: 'Raipur',
      plate: 'CG04BUS001',
      categoryId: busCat.id,
      make: 'Ashok Leyland',
      model: 'Bus',
      color: 'White',
      seatsHint: 51,
      isAc: true,
      seatingType: 'SEATER',
      operatorName: 'Muskan Travels',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });
    const rajdhani = await ensurePartnerVehicle({
      phone: '9811122891',
      name: 'Rajdhani Travels',
      city: 'Raipur',
      plate: 'CG04BUS002',
      categoryId: busCat.id,
      make: 'Volvo',
      model: 'B11R 2+2',
      color: 'Cream',
      seatsHint: 40,
      isAc: true,
      seatingType: 'SEATER',
      operatorName: 'Rajdhani Travels',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });
    const shivani = await ensurePartnerVehicle({
      phone: '9811122892',
      name: 'Shivani Travels',
      city: 'Raipur',
      plate: 'CG04BUS003',
      categoryId: busCat.id,
      make: 'Volvo',
      model: 'Multi-Axle',
      color: 'Blue',
      seatsHint: 36,
      isAc: true,
      seatingType: 'SLEEPER',
      operatorName: 'Shivani Travels',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });
    const cabAc = await ensurePartnerVehicle({
      phone: '9811122893',
      name: 'Path Cab AC',
      city: 'Raipur',
      plate: 'CG04CAR801',
      categoryId: carCat.id,
      make: 'Maruti',
      model: 'Ertiga',
      color: 'White',
      seatsHint: 6, // passenger seats excl. driver
      isAc: true,
      seatingType: 'SEATER',
      operatorName: 'City Cab AC',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });
    const cabNonAc = await ensurePartnerVehicle({
      phone: '9811122894',
      name: 'Path Cab NonAC',
      city: 'Raipur',
      plate: 'CG04CAR802',
      categoryId: carCat.id,
      make: 'Hyundai',
      model: 'Aura',
      color: 'Silver',
      seatsHint: 5, // passenger seats excl. driver
      isAc: false,
      seatingType: 'SEATER',
      operatorName: 'Economy Cab',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });
    const cabEight = await ensurePartnerVehicle({
      phone: '9811122895',
      name: 'Path Cab XL',
      city: 'Raipur',
      plate: 'CG04CAR808',
      categoryId: carCat.id,
      make: 'Toyota',
      model: 'Innova Crysta',
      color: 'White',
      seatsHint: 8, // passenger seats excl. driver
      isAc: true,
      seatingType: 'SEATER',
      operatorName: 'Family Cab XL',
      lat: telibandha.lat,
      lng: telibandha.lng,
    });

    const day0 = new Date();
    day0.setHours(0, 0, 0, 0);
    const departures = [
      { partner: muskan, hour: 6, min: 45, fare: 380, duration: 165, code: 'RTSBUS-MSK-M' },
      { partner: muskan, hour: 13, min: 38, fare: 400, duration: 162, code: 'RTSBUS-MSK-A' },
      { partner: muskan, hour: 20, min: 10, fare: 420, duration: 170, code: 'RTSBUS-MSK-E' },
      { partner: rajdhani, hour: 8, min: 20, fare: 430, duration: 155, code: 'RTSBUS-RJD-M' },
      { partner: rajdhani, hour: 14, min: 10, fare: 450, duration: 150, code: 'RTSBUS-RJD-A' },
      { partner: rajdhani, hour: 19, min: 30, fare: 460, duration: 158, code: 'RTSBUS-RJD-E' },
      { partner: shivani, hour: 9, min: 0, fare: 360, duration: 175, code: 'RTSBUS-SHV-M' },
      { partner: shivani, hour: 16, min: 0, fare: 380, duration: 180, code: 'RTSBUS-SHV-A' },
      { partner: cabAc, hour: 7, min: 15, fare: 920, duration: 135, code: 'RTSCAR-AC-M' },
      { partner: cabAc, hour: 12, min: 30, fare: 980, duration: 140, code: 'RTSCAR-AC-A' },
      { partner: cabAc, hour: 18, min: 45, fare: 1050, duration: 145, code: 'RTSCAR-AC-E' },
      { partner: cabNonAc, hour: 10, min: 0, fare: 680, duration: 150, code: 'RTSCAR-NA-M' },
      { partner: cabNonAc, hour: 15, min: 15, fare: 720, duration: 155, code: 'RTSCAR-NA-A' },
      { partner: cabEight, hour: 11, min: 30, fare: 1280, duration: 145, code: 'RTSCAR-XL-A' },
      { partner: cabEight, hour: 17, min: 0, fare: 1350, duration: 150, code: 'RTSCAR-XL-E' },
      {
        partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
        hour: 11,
        min: 45,
        fare: 320,
        duration: 170,
        code: 'RTSAUTO-A',
      },
      {
        partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
        hour: 16,
        min: 30,
        fare: 340,
        duration: 175,
        code: 'RTSAUTO-E',
      },
      {
        partner: { driver: bikeDriver, vehicle: bikeVehicle, seatsHint: 1 },
        hour: 10,
        min: 20,
        fare: 250,
        duration: 165,
        code: 'RTSBIKE-A',
      },
      {
        partner: { driver: bikeDriver, vehicle: bikeVehicle, seatsHint: 1 },
        hour: 14,
        min: 50,
        fare: 260,
        duration: 160,
        code: 'RTSBIKE-E',
      },
    ];

    for (const dayOffset of scheduleDayOffsets) {
      for (const d of departures) {
        const departAt = new Date(day0.getTime() + dayOffset * 86400000);
        departAt.setHours(d.hour, d.min, 0, 0);
        if (dayOffset === 0 && departAt.getTime() < Date.now() + 20 * 60000) {
          departAt.setTime(Date.now() + (90 + d.min) * 60000);
        }
        // Direct stretch Telibandha → Sarsiwa (Direct badge). One via Bhilai for variety.
        const via = d.code.includes('SHV') && bhilai;
        const stops = via
          ? [
              { seq: 0, point: telibandha, offsetMin: 0, fareFromStart: 0 },
              {
                seq: 1,
                point: bhilai,
                offsetMin: Math.round(d.duration * 0.45),
                fareFromStart: Math.round(d.fare * 0.55),
              },
              { seq: 2, point: sarsiwa, offsetMin: d.duration, fareFromStart: d.fare },
            ]
          : [
              { seq: 0, point: telibandha, offsetMin: 0, fareFromStart: 0 },
              { seq: 1, point: sarsiwa, offsetMin: d.duration, fareFromStart: d.fare },
            ];
        const code = `${d.code}-D${dayOffset}`;
        await ensureScheduleTrip({
          code,
          driverId: d.partner.driver.id,
          vehicleId: d.partner.vehicle.id,
          seatsTotal: d.partner.seatsHint,
          standingTotal: String(d.partner.vehicle.operatorName || '').toLowerCase().includes('muskan') ? 8 : 0,
          departAt,
          fromCity: telibandha.city,
          toCity: sarsiwa.city,
          stops,
        });
      }
    }
    console.log(`Schedule marketplace seed: Telibandha → Sarsiwa bus/car/auto/bike (${SCHEDULE_SEED_DAYS} days)`);

    // —— Live / RUNNING shared trips (seats left + fresh GPS) for schedule results ——
    // Keep Telibandha boardable so Live badge shows for that corridor search.
    const nowLive = new Date();
    const liveDefs = [
      {
        code: 'RTSLIVE-BUS-MSK',
        partner: muskan,
        seatsTotal: 51,
        standingTotal: 8,
        fare: 400,
        duration: 165,
        progress: 0.08,
        via: Boolean(bhilai),
      },
      {
        code: 'RTSLIVE-CAR-AC',
        partner: cabAc,
        seatsTotal: 6,
        standingTotal: 0,
        fare: 980,
        duration: 140,
        progress: 0.1,
        via: false,
      },
      {
        code: 'RTSLIVE-CAR-XL',
        partner: cabEight,
        seatsTotal: 8,
        standingTotal: 0,
        fare: 1280,
        duration: 145,
        progress: 0.12,
        via: Boolean(bhilai),
      },
      {
        code: 'RTSLIVE-AUTO',
        partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
        seatsTotal: 3,
        standingTotal: 0,
        fare: 360,
        duration: 170,
        progress: 0.07,
        via: false,
      },
      {
        code: 'RTSLIVE-BIKE',
        partner: { driver: bikeDriver, vehicle: bikeVehicle, seatsHint: 1 },
        seatsTotal: 1,
        standingTotal: 0,
        fare: 260,
        duration: 160,
        progress: 0.09,
        via: false,
      },
    ];

    for (const d of liveDefs) {
      const departAt = new Date(nowLive.getTime() - Math.round(d.duration * d.progress) * 60000);
      const startedAt = departAt;
      const stops =
        d.via && bhilai
          ? [
              {
                seq: 0,
                point: telibandha,
                offsetMin: 0,
                fareFromStart: 0,
                departedAt: null,
              },
              {
                seq: 1,
                point: bhilai,
                offsetMin: Math.round(d.duration * 0.45),
                fareFromStart: Math.round(d.fare * 0.55),
                departedAt: null,
              },
              { seq: 2, point: sarsiwa, offsetMin: d.duration, fareFromStart: d.fare },
            ]
          : [
              {
                seq: 0,
                point: telibandha,
                offsetMin: 0,
                fareFromStart: 0,
                departedAt: null,
              },
              { seq: 1, point: sarsiwa, offsetMin: d.duration, fareFromStart: d.fare },
            ];
      const fromPt = telibandha;
      const toPt = d.via && bhilai ? bhilai : sarsiwa;
      const localT = Math.min(0.35, Math.max(0.04, d.progress / (d.via && bhilai ? 0.45 : 1)));
      const pin = lerpCoord(fromPt, toPt, localT);
      await ensureScheduleTrip({
        code: d.code,
        driverId: d.partner.driver.id,
        vehicleId: d.partner.vehicle.id,
        seatsTotal: d.seatsTotal || d.partner.seatsHint,
        standingTotal: d.standingTotal,
        departAt,
        fromCity: telibandha.city,
        toCity: sarsiwa.city,
        stops,
        status: 'RUNNING',
        currentLat: pin.lat,
        currentLng: pin.lng,
        lastLocationAt: nowLive,
        startedAt,
      });
    }
    console.log('Live shared-seat seed: RUNNING bus/car/auto/bike with GPS on Telibandha → Sarsiwa');

    // Bilaspur → Raipur corridor (bus / car / auto)
    const bilaspurPt =
      allPoints.find((p) => /bilaspur new bus/i.test(p.name)) ||
      allPoints.find((p) => /bilaspur/i.test(p.name));
    const raipurPt =
      allPoints.find((p) => /pandri/i.test(p.name)) ||
      allPoints.find((p) => /raipur railway/i.test(p.name)) ||
      telibandha;
    const bhataparaPt = allPoints.find((p) => /bhatapara/i.test(p.name)) || null;
    const simgaPt = allPoints.find((p) => /simga/i.test(p.name)) || null;
    const balodaPt = allPoints.find((p) => /baloda/i.test(p.name)) || null;
    const nehruPt = allPoints.find((p) => /nehru/i.test(p.name)) || null;
    const raipurRailPt = allPoints.find((p) => /raipur railway/i.test(p.name)) || raipurPt;

    /** Bilaspur → Bhatapara → Simga → Raipur (mid-corridor board e.g. Simga → Raipur) */
    function buildBrStops(duration, fare, { live = false } = {}) {
      const chain = [bilaspurPt, bhataparaPt, simgaPt, raipurPt].filter(Boolean);
      const n = chain.length;
      const timeF =
        n === 4 ? [0, 0.38, 0.62, 1] : n === 3 ? [0, 0.5, 1] : [0, 1];
      const fareF =
        n === 4 ? [0, 0.4, 0.65, 1] : n === 3 ? [0, 0.55, 1] : [0, 1];
      return chain.map((point, i) => ({
        seq: i,
        point,
        offsetMin: Math.round(duration * timeF[i]),
        fareFromStart: Math.round(fare * fareF[i]),
        ...(live ? { departedAt: null } : {}),
      }));
    }

    /** Alternate corridor: Nehru Chowk / Bilaspur → Baloda Bazar → Raipur Railway */
    function buildBalodaStops(duration, fare, { live = false } = {}) {
      const start = nehruPt || bilaspurPt;
      const end = raipurRailPt || raipurPt;
      const chain = [start, balodaPt, end].filter(Boolean);
      const n = chain.length;
      const timeF = n === 3 ? [0, 0.48, 1] : [0, 1];
      const fareF = n === 3 ? [0, 0.5, 1] : [0, 1];
      return chain.map((point, i) => ({
        seq: i,
        point,
        offsetMin: Math.round(duration * timeF[i]),
        fareFromStart: Math.round(fare * fareF[i]),
        ...(live ? { departedAt: null } : {}),
      }));
    }

    function pinAlongBrStops(stops, progress) {
      const pts = stops.map((s) => s.point);
      if (pts.length < 2) return { lat: bilaspurPt.lat, lng: bilaspurPt.lng };
      const clamped = Math.min(0.95, Math.max(0.03, progress));
      const x = clamped * (pts.length - 1);
      const i = Math.min(pts.length - 2, Math.floor(x));
      return lerpCoord(pts[i], pts[i + 1], x - i);
    }

    if (bilaspurPt && raipurPt) {
      const brDepartures = [
        { partner: muskan, hour: 7, min: 30, fare: 280, duration: 150, code: 'RTSBR-BUS-MSK-M' },
        { partner: muskan, hour: 13, min: 0, fare: 300, duration: 155, code: 'RTSBR-BUS-MSK-A' },
        { partner: muskan, hour: 20, min: 15, fare: 310, duration: 160, code: 'RTSBR-BUS-MSK-E' },
        { partner: rajdhani, hour: 9, min: 15, fare: 320, duration: 145, code: 'RTSBR-BUS-RJD-M' },
        { partner: rajdhani, hour: 15, min: 40, fare: 340, duration: 148, code: 'RTSBR-BUS-RJD-A' },
        { partner: shivani, hour: 11, min: 0, fare: 250, duration: 170, code: 'RTSBR-BUS-SHV-M' },
        { partner: shivani, hour: 18, min: 0, fare: 260, duration: 165, code: 'RTSBR-BUS-SHV-E' },
        { partner: cabAc, hour: 8, min: 0, fare: 1850, duration: 130, code: 'RTSBR-CAR-AC-M' },
        { partner: cabAc, hour: 16, min: 20, fare: 1950, duration: 135, code: 'RTSBR-CAR-AC-E' },
        { partner: cabNonAc, hour: 11, min: 30, fare: 1450, duration: 140, code: 'RTSBR-CAR-NA-A' },
        { partner: cabEight, hour: 9, min: 45, fare: 2200, duration: 135, code: 'RTSBR-CAR-XL-M' },
        { partner: cabEight, hour: 17, min: 30, fare: 2350, duration: 140, code: 'RTSBR-CAR-XL-E' },
        {
          partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
          hour: 12,
          min: 0,
          fare: 450,
          duration: 160,
          code: 'RTSBR-AUTO-A',
        },
        {
          partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
          hour: 17,
          min: 15,
          fare: 480,
          duration: 165,
          code: 'RTSBR-AUTO-E',
        },
      ];

      for (const dayOffset of scheduleDayOffsets) {
        for (const d of brDepartures) {
          const departAt = new Date(day0.getTime() + dayOffset * 86400000);
          departAt.setHours(d.hour, d.min, 0, 0);
          if (dayOffset === 0 && departAt.getTime() < Date.now() + 20 * 60000) {
            departAt.setTime(Date.now() + (75 + d.min) * 60000);
          }
          const stops = buildBrStops(d.duration, d.fare);
          await ensureScheduleTrip({
            code: `${d.code}-D${dayOffset}`,
            driverId: d.partner.driver.id,
            vehicleId: d.partner.vehicle.id,
            seatsTotal: d.partner.seatsHint,
            standingTotal: d.code.includes('BUS-MSK') ? 10 : 0,
            departAt,
            fromCity: bilaspurPt.city,
            toCity: raipurPt.city,
            stops,
          });
        }
      }
      console.log(
        `Schedule marketplace seed: Bilaspur → Raipur bus/car/auto via Bhatapara/Simga (${SCHEDULE_SEED_DAYS} days)`
      );

      // Alternate path: Bilaspur (Nehru) → Baloda Bazar → Raipur (so Instant Bus can compare vias)
      if (balodaPt && (nehruPt || bilaspurPt) && (raipurRailPt || raipurPt)) {
        const balodaDepartures = [
          { partner: muskan, hour: 8, min: 0, fare: 290, duration: 160, code: 'RTSBB-BUS-MSK-M' },
          { partner: muskan, hour: 16, min: 30, fare: 305, duration: 165, code: 'RTSBB-BUS-MSK-E' },
          { partner: rajdhani, hour: 10, min: 0, fare: 330, duration: 155, code: 'RTSBB-BUS-RJD-M' },
          { partner: shivani, hour: 14, min: 15, fare: 255, duration: 175, code: 'RTSBB-BUS-SHV-A' },
        ];
        for (const dayOffset of scheduleDayOffsets) {
          for (const d of balodaDepartures) {
            const departAt = new Date(day0.getTime() + dayOffset * 86400000);
            departAt.setHours(d.hour, d.min, 0, 0);
            if (dayOffset === 0 && departAt.getTime() < Date.now() + 20 * 60000) {
              departAt.setTime(Date.now() + (80 + d.min) * 60000);
            }
            const stops = buildBalodaStops(d.duration, d.fare);
            await ensureScheduleTrip({
              code: `${d.code}-D${dayOffset}`,
              driverId: d.partner.driver.id,
              vehicleId: d.partner.vehicle.id,
              seatsTotal: d.partner.seatsHint,
              standingTotal: d.code.includes('BUS-MSK') ? 8 : 0,
              departAt,
              fromCity: (nehruPt || bilaspurPt).city,
              toCity: (raipurRailPt || raipurPt).city,
              stops,
            });
          }
        }
        console.log(
          `Schedule marketplace seed: Bilaspur → Raipur via Baloda Bazar (${SCHEDULE_SEED_DAYS} days)`
        );
      }

      // Live / RUNNING on Bilaspur → Bhatapara → Simga → Raipur (fresh GPS).
      // progress ~0.08 near origin; ~0.22 approaching Bhatapara (joinable mid-stop);
      // ~0.45 past Bhatapara toward Simga; higher = further down corridor.
      const nowBr = new Date();
      const brLiveDefs = [
        {
          code: 'RTSBRLIVE-BUS-MSK',
          partner: muskan,
          seatsTotal: 51,
          standingTotal: 10,
          fare: 300,
          duration: 155,
          progress: 0.08,
        },
        {
          code: 'RTSBRLIVE-BUS-RJD',
          partner: rajdhani,
          seatsTotal: 40,
          standingTotal: 0,
          fare: 340,
          duration: 148,
          progress: 0.22,
        },
        {
          code: 'RTSBRLIVE-BUS-SHV',
          partner: shivani,
          seatsTotal: 36,
          standingTotal: 0,
          fare: 260,
          duration: 165,
          progress: 0.45,
        },
        {
          code: 'RTSBRLIVE-CAR-AC',
          partner: cabAc,
          seatsTotal: 6,
          standingTotal: 0,
          fare: 1950,
          duration: 135,
          progress: 0.18,
        },
        {
          code: 'RTSBRLIVE-CAR-XL',
          partner: cabEight,
          seatsTotal: 8,
          standingTotal: 0,
          fare: 2350,
          duration: 140,
          progress: 0.4,
        },
        {
          code: 'RTSBRLIVE-AUTO',
          partner: { driver: autoDriver, vehicle: autoVehicle, seatsHint: 3 },
          seatsTotal: 3,
          standingTotal: 0,
          fare: 480,
          duration: 165,
          progress: 0.12,
        },
      ];

      for (const d of brLiveDefs) {
        const departAt = new Date(nowBr.getTime() - Math.round(d.duration * d.progress) * 60000);
        const startedAt = departAt;
        const stops = buildBrStops(d.duration, d.fare, { live: true });
        // Stops behind the pin: arrived + departed (closed). Current/future stays open.
        const passed = d.progress * (stops.length - 1);
        for (const s of stops) {
          if (s.seq < stops.length - 1 && s.seq < passed - 0.15) {
            const at = new Date(departAt.getTime() + s.offsetMin * 60000);
            s.arrivedAt = at;
            s.departedAt = new Date(at.getTime() + 3 * 60000);
          } else if (s.seq === 0) {
            // Trip started — standing at origin until departed
            s.arrivedAt = startedAt;
          }
        }
        const pin = pinAlongBrStops(stops, d.progress);
        await ensureScheduleTrip({
          code: d.code,
          driverId: d.partner.driver.id,
          vehicleId: d.partner.vehicle.id,
          seatsTotal: d.seatsTotal || d.partner.seatsHint,
          standingTotal: d.standingTotal,
          departAt,
          fromCity: bilaspurPt.city,
          toCity: raipurPt.city,
          stops,
          status: 'RUNNING',
          currentLat: pin.lat,
          currentLng: pin.lng,
          lastLocationAt: nowBr,
          startedAt,
        });
      }
      console.log('Live shared-seat seed: RUNNING bus/car/auto with GPS on Bilaspur → Raipur (via Simga)');

      if (balodaPt && (nehruPt || bilaspurPt) && (raipurRailPt || raipurPt)) {
        const balodaLive = [
          {
            code: 'RTSBBLIVE-BUS-MSK',
            partner: muskan,
            seatsTotal: 48,
            standingTotal: 8,
            fare: 305,
            duration: 165,
            progress: 0.12,
          },
          {
            code: 'RTSBBLIVE-BUS-RJD',
            partner: rajdhani,
            seatsTotal: 40,
            standingTotal: 0,
            fare: 330,
            duration: 155,
            progress: 0.4,
          },
        ];
        for (const d of balodaLive) {
          const departAt = new Date(nowBr.getTime() - Math.round(d.duration * d.progress) * 60000);
          const stops = buildBalodaStops(d.duration, d.fare, { live: true });
          const passed = d.progress * (stops.length - 1);
          for (const s of stops) {
            if (s.seq < stops.length - 1 && s.seq < passed - 0.15) {
              const at = new Date(departAt.getTime() + s.offsetMin * 60000);
              s.arrivedAt = at;
              s.departedAt = new Date(at.getTime() + 3 * 60000);
            } else if (s.seq === 0) {
              s.arrivedAt = departAt;
            }
          }
          const pts = stops.map((s) => s.point);
          let pin = { lat: pts[0].lat, lng: pts[0].lng };
          if (pts.length >= 2) {
            const x = Math.min(0.95, Math.max(0.03, d.progress)) * (pts.length - 1);
            const i = Math.min(pts.length - 2, Math.floor(x));
            pin = lerpCoord(pts[i], pts[i + 1], x - i);
          }
          await ensureScheduleTrip({
            code: d.code,
            driverId: d.partner.driver.id,
            vehicleId: d.partner.vehicle.id,
            seatsTotal: d.seatsTotal,
            standingTotal: d.standingTotal,
            departAt,
            fromCity: (nehruPt || bilaspurPt).city,
            toCity: (raipurRailPt || raipurPt).city,
            stops,
            status: 'RUNNING',
            currentLat: pin.lat,
            currentLng: pin.lng,
            lastLocationAt: nowBr,
            startedAt: departAt,
          });
        }
        console.log('Live shared-seat seed: RUNNING buses on Bilaspur → Raipur via Baloda Bazar');
      }
    }
  }

  // Refer & earn seed for Rohit (9810011223)
  {
    const referralService = require('../src/services/referralService');
    const walletService = require('../src/services/walletService');
    const code = await referralService.ensureReferralCode(passenger.id);
    await prisma.user.update({ where: { id: passenger.id }, data: { referralCode: code } }).catch(() => {});

    const friendSpecs = [
      { phone: '9810099001', name: 'Aarav Sharma', status: 'COMPLETED', daysAgo: 14 },
      { phone: '9810099002', name: 'Neha Verma', status: 'PENDING', daysAgo: 15 },
      { phone: '9810099003', name: 'Rahul Sahu', status: 'COMPLETED', daysAgo: 16 },
      { phone: '9810099004', name: 'Pooja Patel', status: 'COMPLETED', daysAgo: 18 },
      { phone: '9810099005', name: 'Aman Khan', status: 'PENDING', daysAgo: 20 },
      { phone: '9810099006', name: 'Vikram Singh', status: 'COMPLETED', daysAgo: 22 },
      { phone: '9810099007', name: 'Ishita Roy', status: 'COMPLETED', daysAgo: 24 },
    ];
    for (const spec of friendSpecs) {
      const friend = await ensureUser({
        phone: spec.phone,
        name: spec.name,
        role: 'CUSTOMER',
        city: 'Bilaspur',
      });
      const joined = new Date(Date.now() - spec.daysAgo * 86400000);
      const existing = await prisma.referral.findUnique({ where: { refereeId: friend.id } });
      if (!existing) {
        const reward = 200;
        let creditTxnId = null;
        if (spec.status === 'COMPLETED') {
          const w = await walletService.ensureWallet(passenger.id);
          const txn = await walletService.credit(
            w.id,
            reward,
            'REFERRAL_CREDIT',
            null,
            `Referral reward · ${spec.name}`,
            null,
            null,
            { reference: `seed-ref-${friend.id}`, rideOnly: true }
          );
          creditTxnId = txn.id;
          await walletService.credit(
            (await walletService.ensureWallet(friend.id)).id,
            reward,
            'REFERRAL_CREDIT',
            null,
            'Welcome referral credit',
            null,
            null,
            { reference: `seed-ref-welcome-${friend.id}`, rideOnly: true }
          );
        }
        await prisma.referral.create({
          data: {
            referrerId: passenger.id,
            refereeId: friend.id,
            status: spec.status,
            rewardAmount: 200,
            createdAt: joined,
            completedAt: spec.status === 'COMPLETED' ? new Date(joined.getTime() + 86400000) : null,
            creditTxnId,
          },
        });
      }
    }
    const paidAgg = await prisma.referral.aggregate({
      where: { referrerId: passenger.id, status: 'COMPLETED' },
      _sum: { rewardAmount: true },
    });
    const referralPaid = Number(paidAgg._sum.rewardAmount || 0);
    const rohitWallet = await prisma.wallet.findUnique({ where: { userId: passenger.id } });
    if (rohitWallet) {
      await prisma.wallet.update({
        where: { id: rohitWallet.id },
        data: {
          balance: 500 + referralPaid,
          rideOnlyBalance: referralPaid,
        },
      });
    }
    console.log(`  Referrals  code ${code} · seed friends for Rohit`);
  }

  console.log('Fixtures:');
  console.log('  Admin      9999999999  (SUPER_ADMIN)');
  console.log('  KYC desk   9900011122  (verification permissions)');
  console.log('  Accountant 9900033344  (payouts + refunds)');
  console.log('  Passenger  9810011223  (Rohit, ₹500 wallet + referral credits)');
  console.log('  Passenger  9810011334  (Anita, ₹200 wallet)');
  console.log('  Partner    9811122880  (Auto, APPROVED, online Bilaspur)');
  console.log('  Partner    9811122881  (Bike, APPROVED, online Bilaspur)');
  console.log('  Partner    9811122882  (Car, UNDER_REVIEW — Approvals queue)');
  console.log('  Partner    9811122883  (Auto, REUPLOAD_REQUIRED)');
  console.log('  Bus ops    9811122890–92  (Muskan / Rajdhani / Shivani)');
  console.log('  Cab ops    9811122893–95  (AC / Non-AC / XL 8-seater car corridor)');
  console.log('  Coupons    WELCOME50, PATH10, WEEKEND25');
  console.log('  CRM data   withdrawals, complaints, SOS, live rides');
  console.log('  Heatmap    Bilaspur + Raipur demand cells (re-seed refreshes timestamps)');
}

async function main() {
  const catsBySlug = {};
  for (const cat of categories) {
    const row = await prisma.vehicleCategory.upsert({
      where: { slug: cat.slug },
      create: cat,
      update: {},
    });
    catsBySlug[cat.slug] = row;
  }

  await prisma.systemSetting.upsert({
    where: { key: 'brand' },
    create: {
      key: 'brand',
      value: {
        company: 'Path Mitra India',
        customerApp: 'Path Mitra Passenger',
        driverApp: 'Path Mitra Partner',
      },
    },
    update: {},
  });

  const existing = await prisma.pickupPoint.findMany({ select: { name: true, city: true } });
  const have = new Set(existing.map((p) => `${p.city}|${p.name}`));
  const missing = pickupPoints.filter((p) => !have.has(`${p.city}|${p.name}`));
  if (missing.length) {
    await prisma.pickupPoint.createMany({ data: missing });
    console.log('Created pickup points:', missing.length);
  }

  console.log('Categories:', categories.length);

  if (isProd) {
    console.log('Production seed: skipped demo users (use ADMIN_BOOTSTRAP_PHONES).');
    return;
  }

  await seedFixtures(catsBySlug);
  console.log('Seed complete. Dev OTP for all phones: 123456');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
