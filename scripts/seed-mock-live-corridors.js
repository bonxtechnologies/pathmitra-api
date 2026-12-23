#!/usr/bin/env node
/**
 * Upsert mock RUNNING trips for:
 *  - Bilaspur → Raipur (bus/car/auto/bike)
 *  - Uslapur → Bilaspur Railway Station (bus/car/auto/bike)
 *
 * Usage: node scripts/seed-mock-live-corridors.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
require('dotenv').config({ path: require('path').join(__dirname, '../.env.dev') });
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL missing — set it in .env or .env.dev');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

function lerpCoord(a, b, t) {
  return {
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
  };
}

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
  let user = await prisma.user.findUnique({ where: { phone }, include: { driver: true } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        phone,
        name,
        role: 'DRIVER',
        driver: { create: { city, kycStatus: 'APPROVED' } },
      },
      include: { driver: true },
    });
  } else if (!user.driver) {
    await prisma.driver.create({ data: { userId: user.id, city, kycStatus: 'APPROVED' } });
    user = await prisma.user.findUnique({ where: { phone }, include: { driver: true } });
  }
  const driver = user.driver;
  await prisma.driver.update({
    where: { id: driver.id },
    data: {
      kycStatus: 'APPROVED',
      isOnline: false,
      currentLat: lat,
      currentLng: lng,
      lastLocationAt: new Date(),
      city,
    },
  });
  let vehicle = await prisma.vehicle.findFirst({ where: { plateNumber: plate } });
  if (!vehicle) {
    vehicle = await prisma.vehicle.create({
      data: {
        driverId: driver.id,
        categoryId,
        plateNumber: plate,
        make,
        model,
        color,
        year: 2023,
        isCommercial: true,
        isAc,
        seatingType,
        operatorName,
        isActive: true,
      },
    });
  } else {
    vehicle = await prisma.vehicle.update({
      where: { id: vehicle.id },
      data: {
        driverId: driver.id,
        categoryId,
        make,
        model,
        color,
        isAc,
        seatingType,
        operatorName,
        isActive: true,
      },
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
  status = 'RUNNING',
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
  const existing = await prisma.routeTrip.findFirst({ where: { tripNumber: code } });
  if (existing) {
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
        ...liveFields,
        stops: { create: stopRows },
      },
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
      ...liveFields,
      stops: { create: stopRows },
    },
  });
}

async function ensurePoint({ name, city, state, corridor, lat, lng }) {
  const existing = await prisma.pickupPoint.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
  });
  if (existing) return existing;
  return prisma.pickupPoint.create({
    data: { name, city, state, corridor, lat, lng, isActive: true },
  });
}

async function main() {
  console.log('Seeding mock live corridors…');
  const [busCat, carCat, autoCat, bikeCat] = await Promise.all([
    prisma.vehicleCategory.findUnique({ where: { slug: 'bus' } }),
    prisma.vehicleCategory.findUnique({ where: { slug: 'car' } }),
    prisma.vehicleCategory.findUnique({ where: { slug: 'auto' } }),
    prisma.vehicleCategory.findUnique({ where: { slug: 'bike' } }),
  ]);
  if (!busCat || !carCat || !autoCat || !bikeCat) {
    throw new Error('Missing vehicle categories — run prisma seed first');
  }

  const bilaspurPt = await ensurePoint({
    name: 'Bilaspur New Bus Stand',
    city: 'Bilaspur',
    state: 'Chhattisgarh',
    corridor: 'Bilaspur–Raipur',
    lat: 22.0797,
    lng: 82.1409,
  });
  const bhataparaPt = await ensurePoint({
    name: 'Bhatapara Bus Stand',
    city: 'Bhatapara',
    state: 'Chhattisgarh',
    corridor: 'Bilaspur–Raipur',
    lat: 21.7357,
    lng: 81.9466,
  });
  const raipurPt = await ensurePoint({
    name: 'Raipur Pandri Bus Stand',
    city: 'Raipur',
    state: 'Chhattisgarh',
    corridor: 'Bilaspur–Raipur',
    lat: 21.2465,
    lng: 81.661,
  });
  const uslapurPt = await ensurePoint({
    name: 'Uslapur',
    city: 'Bilaspur',
    state: 'Chhattisgarh',
    corridor: 'Uslapur–Bilaspur',
    lat: 22.1025,
    lng: 82.1258,
  });
  const bspRailPt = await ensurePoint({
    name: 'Bilaspur Railway Station',
    city: 'Bilaspur',
    state: 'Chhattisgarh',
    corridor: 'Bilaspur–Raipur',
    lat: 22.0626,
    lng: 82.1617,
  });

  const bus = await ensurePartnerVehicle({
    phone: '9811122890',
    name: 'Muskan Travels',
    city: 'Bilaspur',
    plate: 'CG04BUS001',
    categoryId: busCat.id,
    make: 'Ashok Leyland',
    model: 'Bus',
    color: 'White',
    seatsHint: 51,
    isAc: true,
    seatingType: 'SEATER',
    operatorName: 'Muskan Travels',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const bus2 = await ensurePartnerVehicle({
    phone: '9811122891',
    name: 'Rajdhani Travels',
    city: 'Bilaspur',
    plate: 'CG04BUS002',
    categoryId: busCat.id,
    make: 'Volvo',
    model: 'B11R',
    color: 'Cream',
    seatsHint: 40,
    isAc: true,
    seatingType: 'SEATER',
    operatorName: 'Rajdhani Travels',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const car = await ensurePartnerVehicle({
    phone: '9811122893',
    name: 'BSP Cab AC',
    city: 'Bilaspur',
    plate: 'CG10CAB001',
    categoryId: carCat.id,
    make: 'Innova',
    model: 'Crysta',
    color: 'White',
    seatsHint: 6,
    isAc: true,
    seatingType: null,
    operatorName: 'Path Mitra Cabs',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const auto = await ensurePartnerVehicle({
    phone: '9811122801',
    name: 'BSP Shared Auto',
    city: 'Bilaspur',
    plate: 'CG10AUTO901',
    categoryId: autoCat.id,
    make: 'Bajaj',
    model: 'RE',
    color: 'Yellow',
    seatsHint: 3,
    isAc: false,
    seatingType: null,
    operatorName: 'BSP Shared Auto',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const bike = await ensurePartnerVehicle({
    phone: '9811122802',
    name: 'BSP Bike Share',
    city: 'Bilaspur',
    plate: 'CG10BIKE901',
    categoryId: bikeCat.id,
    make: 'Honda',
    model: 'Activa',
    color: 'Black',
    seatsHint: 1,
    isAc: false,
    seatingType: null,
    operatorName: 'BSP Bike Share',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });

  const now = new Date();

  function brStops(duration, fare) {
    const chain = [bilaspurPt, bhataparaPt, raipurPt];
    const timeF = [0, 0.4, 1];
    const fareF = [0, 0.45, 1];
    return chain.map((point, i) => ({
      seq: i,
      point,
      offsetMin: Math.round(duration * timeF[i]),
      fareFromStart: Math.round(fare * fareF[i]),
      departedAt: null,
    }));
  }

  const brLive = [
    { code: 'BSPBRLIVE-BUS-MSK', partner: bus, seats: 51, standing: 10, fare: 300, duration: 160, progress: 0.08 },
    { code: 'BSPBRLIVE-BUS-RJD', partner: bus2, seats: 40, standing: 0, fare: 340, duration: 150, progress: 0.2 },
    { code: 'BSPBRLIVE-CAR-AC', partner: car, seats: 6, standing: 0, fare: 1900, duration: 135, progress: 0.12 },
    { code: 'BSPBRLIVE-AUTO', partner: auto, seats: 3, standing: 0, fare: 500, duration: 165, progress: 0.1 },
    { code: 'BSPBRLIVE-BIKE', partner: bike, seats: 1, standing: 0, fare: 290, duration: 155, progress: 0.15 },
  ];

  for (const d of brLive) {
    const departAt = new Date(now.getTime() - Math.round(d.duration * d.progress) * 60000);
    const stops = brStops(d.duration, d.fare);
    const pin = lerpCoord(
      { lat: bilaspurPt.lat, lng: bilaspurPt.lng },
      { lat: raipurPt.lat, lng: raipurPt.lng },
      d.progress
    );
    await ensureScheduleTrip({
      code: d.code,
      driverId: d.partner.driver.id,
      vehicleId: d.partner.vehicle.id,
      seatsTotal: d.seats,
      standingTotal: d.standing,
      departAt,
      fromCity: bilaspurPt.city,
      toCity: raipurPt.city,
      stops,
      status: 'RUNNING',
      currentLat: pin.lat,
      currentLng: pin.lng,
      lastLocationAt: now,
      startedAt: departAt,
    });
  }
  console.log(`Bilaspur → Raipur live trips: ${brLive.length}`);

  function uslStops(duration, fare) {
    return [
      { seq: 0, point: uslapurPt, offsetMin: 0, fareFromStart: 0, departedAt: null },
      { seq: 1, point: bspRailPt, offsetMin: duration, fareFromStart: fare, departedAt: null },
    ];
  }

  const uslLive = [
    { code: 'USLRAILLIVE-BUS', partner: bus2, seats: 32, standing: 4, fare: 25, duration: 22, progress: 0.12 },
    { code: 'USLRAILLIVE-CAR', partner: car, seats: 4, standing: 0, fare: 120, duration: 18, progress: 0.18 },
    { code: 'USLRAILLIVE-AUTO', partner: auto, seats: 3, standing: 0, fare: 60, duration: 20, progress: 0.14 },
    { code: 'USLRAILLIVE-BIKE', partner: bike, seats: 1, standing: 0, fare: 40, duration: 15, progress: 0.16 },
  ];

  for (const d of uslLive) {
    const departAt = new Date(now.getTime() - Math.round(d.duration * d.progress) * 60000);
    const stops = uslStops(d.duration, d.fare);
    const pin = lerpCoord(
      { lat: uslapurPt.lat, lng: uslapurPt.lng },
      { lat: bspRailPt.lat, lng: bspRailPt.lng },
      d.progress
    );
    await ensureScheduleTrip({
      code: d.code,
      driverId: d.partner.driver.id,
      vehicleId: d.partner.vehicle.id,
      seatsTotal: d.seats,
      standingTotal: d.standing,
      departAt,
      fromCity: uslapurPt.city,
      toCity: bspRailPt.city,
      stops,
      status: 'RUNNING',
      currentLat: pin.lat,
      currentLng: pin.lng,
      lastLocationAt: now,
      startedAt: departAt,
    });
  }
  console.log(`Uslapur → Bilaspur Railway live trips: ${uslLive.length}`);
  console.log('Done.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
