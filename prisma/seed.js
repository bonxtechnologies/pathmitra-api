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
 *   City fleet    9811122801–2833  (multi-spot Bilaspur hail)
 *   Corridor      Bilaspur → Bhatapara → Baloda Bazar → Raipur
 */
require('../src/config/loadEnv');
const { PrismaClient } = require('@prisma/client');
const { seedBilaspurDemo } = require('./seedBilaspurDemo');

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
    outstationSlabs: slabs([
      [50, 500],
      [100, 900],
      [150, 1300],
      [200, 1700],
    ]),
    parcelMinFare: 40,
    parcelPerKm: 10,
    parcelMaxKg: 5,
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
    outstationSlabs: slabs([
      [50, 800],
      [100, 1400],
      [150, 2000],
      [200, 2600],
    ]),
    parcelMinFare: 60,
    parcelPerKm: 13,
    parcelMaxKg: 20,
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
    outstationSlabs: slabs([
      [50, 700],
      [100, 1200],
      [150, 1700],
    ]),
    parcelMinFare: 50,
    parcelPerKm: 11,
    parcelMaxKg: 20,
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
    parcelMaxKg: 50,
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
    parcelMaxKg: 50,
    commissionPct: 10,
    sortOrder: 5,
  },
  {
    name: 'Micro Truck',
    slug: 'micro-truck',
    description: 'Small goods truck for whole-vehicle transport',
    minFare: 80,
    perKmRate: 16,
    waitFreeMin: 3,
    waitPerMin: 1.5,
    outstationSlabs: slabs([
      [50, 1100],
      [100, 1900],
      [150, 2700],
      [200, 3500],
    ]),
    parcelMinFare: 0,
    parcelPerKm: 0,
    parcelMaxKg: 400,
    commissionPct: 8,
    sortOrder: 6,
  },
  {
    name: 'Mini Truck',
    slug: 'mini-truck',
    description: 'Mini truck for whole-vehicle cargo',
    minFare: 120,
    perKmRate: 22,
    waitFreeMin: 3,
    waitPerMin: 2,
    outstationSlabs: slabs([
      [50, 1600],
      [100, 2800],
      [150, 4000],
      [200, 5200],
      [300, 7600],
    ]),
    parcelMinFare: 0,
    parcelPerKm: 0,
    parcelMaxKg: 1200,
    commissionPct: 8,
    sortOrder: 7,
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
  { name: 'CMD College', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0861, lng: 82.1394 },
  { name: 'Sarkanda', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0982, lng: 82.1325 },
  { name: 'Lingiyadih', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0688, lng: 82.1284 },
  { name: 'Tifra', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.0495, lng: 82.159 },
  { name: 'Sipat Road Chowk', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 22.101, lng: 82.168 },
  { name: 'Uslapur', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Uslapur–Bilaspur', lat: 22.1025, lng: 82.1258 },
  { name: 'Uslapur Railway Station', city: 'Bilaspur', state: 'Chhattisgarh', corridor: 'Uslapur–Bilaspur', lat: 22.1052, lng: 82.1285 },
  { name: 'Bhatapara Bus Stand', city: 'Bhatapara', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.7357, lng: 81.9466 },
  { name: 'Bhatapara Railway Station', city: 'Bhatapara', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.732, lng: 81.938 },
  { name: 'Baloda Bazar Bus Stand', city: 'Baloda Bazar', state: 'Chhattisgarh', corridor: 'Bilaspur–Baloda–Raipur', lat: 21.657, lng: 82.161 },
  { name: 'Baloda Bazar Chowk', city: 'Baloda Bazar', state: 'Chhattisgarh', corridor: 'Bilaspur–Baloda–Raipur', lat: 21.6615, lng: 82.155 },
  { name: 'Raipur Pandri Bus Stand', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2465, lng: 81.661 },
  { name: 'Raipur Railway Station', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.258, lng: 81.629 },
  { name: 'Telibandha', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2418, lng: 81.6542 },
  { name: 'GE Road', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2355, lng: 81.6488 },
  { name: 'Magneto The Mall', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2324, lng: 81.6631 },
  { name: 'VIP Road', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2512, lng: 81.6415 },
  { name: 'Shankar Nagar', city: 'Raipur', state: 'Chhattisgarh', corridor: 'Bilaspur–Raipur', lat: 21.2446, lng: 81.6298 },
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

async function ensureTxn(walletId, { type, amount, notes, rideId, reference, driverId, createdAt }) {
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
      ...(createdAt ? { createdAt } : {}),
    },
  });
}

/** Sample ledger for passenger wallet UI (Rohit / 9810011223) */
async function seedPassengerWalletDemo(walletId) {
  const at = (days, h = 10, m = 0) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    d.setHours(h, m, 0, 0);
    return d;
  };
  const rows = [
    { type: 'REFERRAL_CREDIT', amount: 200, notes: "From friend's first ride", reference: 'demo-w-ref-1', createdAt: at(0, 8, 12) },
    { type: 'RIDE_DEBIT', amount: -180, notes: 'Ride to Connaught Place', reference: 'demo-w-ride-1', createdAt: at(1, 11, 18) },
    { type: 'TOPUP', amount: 500, notes: 'Added via UPI', reference: 'demo-w-topup-1', createdAt: at(2, 9, 40) },
    { type: 'PROMO_CREDIT', amount: 50, notes: 'WELCOME50 cashback', reference: 'demo-w-promo-1', createdAt: at(3, 10, 0) },
    { type: 'RIDE_DEBIT', amount: -72, notes: 'Gol Bazar → Bus Stand', reference: 'demo-w-ride-2', createdAt: at(4, 16, 40) },
    { type: 'REFUND', amount: 68, notes: 'Cancelled ride PM-BSP-C1', reference: 'demo-w-refund-1', createdAt: at(5, 19, 12) },
    { type: 'TOPUP', amount: 1000, notes: 'Wallet top-up', reference: 'demo-w-topup-2', createdAt: at(6, 14, 30) },
    { type: 'RIDE_DEBIT', amount: -95, notes: 'Vyapar Vihar → Railway Station', reference: 'demo-w-ride-3', createdAt: at(7, 18, 22) },
    { type: 'PROMO_CREDIT', amount: 25, notes: 'Weekend ride reward', reference: 'demo-w-promo-2', createdAt: at(8, 12, 5) },
    { type: 'RIDE_DEBIT', amount: -420, notes: 'Bilaspur → Sipat', reference: 'demo-w-ride-4', createdAt: at(9, 9, 15) },
    { type: 'REFERRAL_CREDIT', amount: 200, notes: 'Friend completed first trip', reference: 'demo-w-ref-2', createdAt: at(11, 15, 40) },
    { type: 'TOPUP', amount: 300, notes: 'Wallet top-up', reference: 'demo-w-topup-3', createdAt: at(12, 10, 8) },
  ];
  for (const row of rows) {
    await ensureTxn(walletId, row);
  }
  await setWalletBalance(walletId, 1250);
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
      isOnline: false,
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
      isOnline: false,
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
    where: { key: 'passenger_dues' },
    create: {
      key: 'passenger_dues',
      value: { maxDues: 0, requirePrepaidRouteBookings: true },
    },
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

  // Partner inbox demo (Ramesh) — diverse types + real staggered dates
  {
    const partnerInbox = [
      {
        hoursAgo: 1,
        title: 'New ride request',
        body: 'Telibandha → VIP Road · ₹95',
        data: {
          type: 'RIDE_REQUEST',
          i18nTitleKey: 'notify.partner.newRequest.title',
          i18nBodyKey: 'notify.partner.newRequest.body',
          i18nVars: { from: 'Telibandha', to: 'VIP Road', fare: 95 },
        },
      },
      {
        hoursAgo: 3,
        title: 'Payment received',
        body: '₹120 UPI received for PM-SEED-1002.',
        data: {
          type: 'WALLET',
          i18nTitleKey: 'notify.payment.received.title',
          i18nBodyKey: 'notify.payment.received.body',
          i18nVars: { amount: 120, rideNumber: 'PM-SEED-1002' },
        },
      },
      {
        hoursAgo: 8,
        title: 'Trip earning',
        body: '₹145 credited for trip PM-SEED-1001.',
        data: {
          type: 'EARNING',
          i18nTitleKey: 'notify.partner.earning.title',
          i18nBodyKey: 'notify.partner.earning.body',
          i18nVars: { amount: 145, rideNumber: 'PM-SEED-1001' },
        },
      },
      {
        hoursAgo: 20,
        title: 'Referral reward',
        body: 'You earned ₹200. A partner you invited completed their first trip.',
        data: {
          type: 'REFERRAL',
          i18nTitleKey: 'notify.referral.reward.title',
          i18nBodyKey: 'notify.referral.partnerReward.body',
          i18nVars: { amount: 200 },
        },
      },
      {
        hoursAgo: 28,
        title: 'Incentive earned',
        body: '₹150 credited for completing 10 rides.',
        data: {
          type: 'INCENTIVE',
          i18nTitleKey: 'notify.incentive.reward.title',
          i18nBodyKey: 'notify.incentive.reward.body',
          i18nVars: { amount: 150, rides: 10 },
        },
      },
      {
        hoursAgo: 40,
        title: 'Payout sent',
        body: '₹2,500 was transferred to your bank account.',
        data: {
          type: 'WITHDRAWAL',
          i18nTitleKey: 'notify.partner.payout.title',
          i18nBodyKey: 'notify.partner.payout.body',
          i18nVars: { amount: '2,500' },
        },
      },
      {
        hoursAgo: 52,
        title: 'Weekend bonus',
        body: 'Complete 8 trips this weekend and unlock ₹300 bonus.',
        data: {
          type: 'OFFER',
          i18nTitleKey: 'notify.incentive.reward.title',
          i18nBodyKey: 'notify.incentive.reward.body',
          i18nVars: { amount: 300, rides: 8 },
        },
      },
      {
        hoursAgo: 72,
        title: 'KYC approved',
        body: 'You can go online and accept jobs.',
        data: {
          type: 'KYC',
          i18nTitleKey: 'notify.partner.kycApproved.title',
          i18nBodyKey: 'notify.partner.kycApproved.body',
          i18nVars: {},
        },
      },
    ];
    for (const row of partnerInbox) {
      const createdAt = new Date(Date.now() - row.hoursAgo * 3600000);
      const exists = await prisma.notification.findFirst({
        where: { userId: auto.id, title: row.title, body: row.body },
      });
      if (exists) continue;
      await prisma.notification.create({
        data: {
          userId: auto.id,
          title: row.title,
          body: row.body,
          data: row.data,
          isRead: false,
          createdAt,
        },
      });
    }
    console.log('  Partner inbox  seeded demo notifications for Ramesh');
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

  // Withdrawals — Ramesh has a live pending + paid/rejected history with real dates
  {
    const wdSpecs = [
      {
        amount: 1000,
        status: 'PENDING',
        daysAgo: 1,
        bankAccountNo: '123456789012',
        bankIfsc: 'SBIN0001234',
      },
      {
        amount: 2500,
        status: 'PAID',
        daysAgo: 4,
        bankAccountNo: '123456789012',
        bankIfsc: 'SBIN0001234',
        payoutRef: 'UTRPMI2500RAM',
        processedHoursAfter: 18,
      },
      {
        amount: 1500,
        status: 'PAID',
        daysAgo: 11,
        bankAccountNo: '123456789012',
        bankIfsc: 'SBIN0001234',
        payoutRef: 'UTRPMI1500RAM',
        processedHoursAfter: 12,
      },
      {
        amount: 800,
        status: 'REJECTED',
        daysAgo: 18,
        bankAccountNo: '123456789012',
        bankIfsc: 'SBIN0001234',
        adminNotes: 'Account name mismatch — amount returned to wallet',
        processedHoursAfter: 6,
      },
    ];
    for (const spec of wdSpecs) {
      const createdAt = new Date(Date.now() - spec.daysAgo * 86400000);
      const exists = await prisma.withdrawalRequest.findFirst({
        where: {
          driverId: autoDriver.id,
          amount: spec.amount,
          status: spec.status,
          ...(spec.payoutRef ? { payoutRef: spec.payoutRef } : {}),
        },
      });
      if (exists) continue;
      await prisma.withdrawalRequest.create({
        data: {
          driverId: autoDriver.id,
          amount: spec.amount,
          status: spec.status,
          bankAccountName: 'Ramesh Sahu',
          bankAccountNo: spec.bankAccountNo,
          bankIfsc: spec.bankIfsc,
          payoutRef: spec.payoutRef || null,
          adminNotes: spec.adminNotes || null,
          processedBy: spec.status !== 'PENDING' ? admin.id : null,
          processedAt:
            spec.status !== 'PENDING'
              ? new Date(createdAt.getTime() + (spec.processedHoursAfter || 12) * 3600000)
              : null,
          createdAt,
        },
      });
    }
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

  // Corridor match fixture: Bilaspur → Bhatapara → Baloda Bazar → Raipur
  const points = await prisma.pickupPoint.findMany({
    where: {
      OR: [
        { name: 'Bilaspur New Bus Stand' },
        { name: { contains: 'Bhatapara', mode: 'insensitive' } },
        { name: { contains: 'Baloda', mode: 'insensitive' } },
        { name: { contains: 'Pandri', mode: 'insensitive' } },
        { name: { contains: 'Raipur', mode: 'insensitive' }, city: { equals: 'Raipur', mode: 'insensitive' } },
      ],
    },
  });
  const bilaspur = points.find((p) => p.name.includes('Bilaspur')) || points[0];
  const bhatapara = points.find((p) => /bhatapara/i.test(p.name) || /bhatapara/i.test(p.city || '')) || null;
  const baloda = points.find((p) => /baloda/i.test(p.name) || /baloda/i.test(p.city || '')) || null;
  const raipur =
    points.find((p) => /pandri/i.test(p.name)) ||
    points.find((p) => p.city === 'Raipur' || /raipur/i.test(p.name)) ||
    points[points.length - 1];
  if (bilaspur && raipur) {
    const departAt = new Date(Date.now() + 26 * 3600 * 1000);
    const exists = await prisma.routeTrip.findFirst({
      where: { tripNumber: { startsWith: 'RTSEED' }, driverId: autoDriver.id, status: 'SCHEDULED' },
    });
    if (!exists) {
      const stops = [bilaspur, bhatapara, baloda, raipur].filter(Boolean).map((point, i, arr) => ({
        seq: i,
        point,
        offsetMin: Math.round((150 * i) / Math.max(1, arr.length - 1)),
        fareFromStart: Math.round((180 * i) / Math.max(1, arr.length - 1)),
      }));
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

  // Bilaspur multi-spot hail + Bilaspur → Bhatapara → Baloda Bazar → Raipur
  // (replaces old Telibandha → Sarsiwa / Simga mock inventory)
  await seedBilaspurDemo(prisma, { catsBySlug, ensureUser });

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
        data: { rideOnlyBalance: referralPaid },
      });
      await seedPassengerWalletDemo(rohitWallet.id);
    }
    console.log(`  Referrals  code ${code} · seed friends for Rohit`);
    console.log('  Wallet UI  Rohit ₹1250 + demo ledger (top-ups, rides, cashback)');
  }

  // Refer & earn seed for Ramesh Auto partner (9811122880)
  {
    const referralService = require('../src/services/referralService');
    const walletService = require('../src/services/walletService');
    const partnerCode = await referralService.ensureReferralCode(auto.id);
    await prisma.user.update({ where: { id: auto.id }, data: { referralCode: partnerCode } }).catch(() => {});

    const partnerFriends = [
      { phone: '9811122911', name: 'Deepak Tiwari', status: 'COMPLETED', daysAgo: 5 },
      { phone: '9811122912', name: 'Manoj Verma', status: 'PENDING', daysAgo: 7 },
      { phone: '9811122913', name: 'Ajay Kumar', status: 'COMPLETED', daysAgo: 9 },
      { phone: '9811122914', name: 'Sanjay Das', status: 'PENDING', daysAgo: 11 },
      { phone: '9811122915', name: 'Ravi Patel', status: 'COMPLETED', daysAgo: 13 },
      { phone: '9811122916', name: 'Nitin Singh', status: 'COMPLETED', daysAgo: 17 },
    ];
    for (const spec of partnerFriends) {
      const friend = await ensureUser({
        phone: spec.phone,
        name: spec.name,
        role: 'DRIVER',
        city: 'Bilaspur',
      });
      const joined = new Date(Date.now() - spec.daysAgo * 86400000);
      const existing = await prisma.referral.findUnique({ where: { refereeId: friend.id } });
      if (!existing) {
        const reward = 200;
        let creditTxnId = null;
        if (spec.status === 'COMPLETED') {
          const w = await walletService.ensureWallet(auto.id);
          const txn = await walletService.credit(
            w.id,
            reward,
            'REFERRAL_CREDIT',
            null,
            `Referral reward · ${spec.name}`,
            auto.driver?.id || null,
            null,
            { reference: `seed-partner-ref-${friend.id}`, rideOnly: false }
          );
          creditTxnId = txn.id;
          await walletService.credit(
            (await walletService.ensureWallet(friend.id)).id,
            reward,
            'REFERRAL_CREDIT',
            null,
            'Welcome referral credit',
            friend.driver?.id || null,
            null,
            { reference: `seed-partner-ref-welcome-${friend.id}`, rideOnly: false }
          );
        }
        await prisma.referral.create({
          data: {
            referrerId: auto.id,
            refereeId: friend.id,
            status: spec.status,
            rewardAmount: 200,
            createdAt: joined,
            completedAt: spec.status === 'COMPLETED' ? new Date(joined.getTime() + 2 * 86400000) : null,
            creditTxnId,
          },
        });
      }
    }
    console.log(`  Partner referrals  code ${partnerCode} · seed friends for Ramesh`);
  }

  console.log('Fixtures:');
  console.log('  Admin      9999999999  (SUPER_ADMIN)');
  console.log('  KYC desk   9900011122  (verification permissions)');
  console.log('  Accountant 9900033344  (payouts + refunds)');
  console.log('  Passenger  9810011223  (Rohit, ₹1250 wallet + demo txns)');
  console.log('  Passenger  9810011334  (Anita, ₹200 wallet)');
  console.log('  Partner    9811122880  (Auto, APPROVED, offline Bilaspur)');
  console.log('  Partner    9811122881  (Bike, APPROVED, offline Bilaspur)');
  console.log('  Partner    9811122882  (Car, UNDER_REVIEW — Approvals queue)');
  console.log('  Partner    9811122883  (Auto, REUPLOAD_REQUIRED)');
  console.log('  City fleet 9811122801–2833 (multi-spot Bilaspur hail — bike/auto/e-rick/car)');
  console.log('  Corridor   Bilaspur → Bhatapara → Baloda Bazar → Raipur (bus/car/auto/bike)');
  console.log('  Bus ops    9811122890–92  (Muskan / Rajdhani / Shivani)');
  console.log('  Cab ops    9811122893 / 2895  (AC / XL corridor)');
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
      update: {
        name: cat.name,
        description: cat.description,
        minFare: cat.minFare,
        perKmRate: cat.perKmRate,
        waitFreeMin: cat.waitFreeMin,
        waitPerMin: cat.waitPerMin,
        outstationSlabs: cat.outstationSlabs,
        parcelMinFare: cat.parcelMinFare,
        parcelPerKm: cat.parcelPerKm,
        parcelMaxKg: cat.parcelMaxKg,
        commissionPct: cat.commissionPct,
        sortOrder: cat.sortOrder,
      },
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
