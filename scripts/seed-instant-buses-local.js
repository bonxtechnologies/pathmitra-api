#!/usr/bin/env node
/**
 * Fast path: refresh Bilaspur → Raipur bus schedule (today) + live buses on Render Neon.
 * Usage: node scripts/seed-br-buses-today.js
 */
/**
 * Local Instant Bus dummy data (Bilaspur → Raipur scheduled + live).
 * Uses pathmitra-api .env / .env.dev — not Render secrets.
 * Usage: node scripts/seed-instant-buses-local.js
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

async function withRetry(fn, tries = 4) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const code = String(err?.code || '');
      const msg = String(err?.message || '');
      const transient =
        code === 'P1017' ||
        code === 'P1001' ||
        /closed the connection|Can't reach database|timed out/i.test(msg);
      if (!transient || i === tries - 1) break;
      await new Promise((r) => setTimeout(r, 600 * (i + 1)));
    }
  }
  throw last;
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
  } else {
    await prisma.driver.update({
      where: { id: user.driver.id },
      data: { city, kycStatus: 'APPROVED' },
    });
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
        year: 2022,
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

  return withRetry(async () => {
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
          acceptParcels: true,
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
        acceptParcels: true,
        ...liveFields,
        stops: { create: stopRows },
      },
    });
  });
}

async function main() {
  console.log('Local Instant Bus seed: Bilaspur → Raipur (today + live)…');
  const busCat = await prisma.vehicleCategory.findUnique({ where: { slug: 'bus' } });
  if (!busCat) throw new Error('bus category missing — run full seed once first');

  const allPoints = await prisma.pickupPoint.findMany();
  const bilaspurPt =
    allPoints.find((p) => /bilaspur new bus/i.test(p.name)) ||
    allPoints.find((p) => /bilaspur/i.test(p.name));
  const raipurPt =
    allPoints.find((p) => /pandri/i.test(p.name)) ||
    allPoints.find((p) => /raipur railway/i.test(p.name));
  const bhataparaPt = allPoints.find((p) => /bhatapara/i.test(p.name)) || null;
  const simgaPt = allPoints.find((p) => /simga/i.test(p.name)) || null;
  if (!bilaspurPt || !raipurPt) throw new Error('Bilaspur/Raipur pickup points missing');

  const chain = [bilaspurPt, bhataparaPt, simgaPt, raipurPt].filter(Boolean);
  function buildBrStops(duration, fare, { live = false } = {}) {
    const n = chain.length;
    const timeF = n === 4 ? [0, 0.38, 0.62, 1] : n === 3 ? [0, 0.5, 1] : [0, 1];
    const fareF = n === 4 ? [0, 0.4, 0.65, 1] : n === 3 ? [0, 0.55, 1] : [0, 1];
    return chain.map((point, i) => ({
      seq: i,
      point,
      offsetMin: Math.round(duration * timeF[i]),
      fareFromStart: Math.round(fare * fareF[i]),
      ...(live ? { departedAt: null } : {}),
    }));
  }
  function pinAlong(stops, progress) {
    const pts = stops.map((s) => s.point);
    if (pts.length < 2) return { lat: bilaspurPt.lat, lng: bilaspurPt.lng };
    const clamped = Math.min(0.95, Math.max(0.03, progress));
    const x = clamped * (pts.length - 1);
    const i = Math.min(pts.length - 2, Math.floor(x));
    return lerpCoord(pts[i], pts[i + 1], x - i);
  }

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
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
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
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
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
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const krishna = await ensurePartnerVehicle({
    phone: '9811122896',
    name: 'Krishna Travels',
    city: 'Bilaspur',
    plate: 'CG10BUS011',
    categoryId: busCat.id,
    make: 'Ashok Leyland',
    model: 'Bus',
    color: 'Red',
    seatsHint: 45,
    isAc: false,
    seatingType: 'SEATER',
    operatorName: 'Krishna Travels',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });
  const mahamaya = await ensurePartnerVehicle({
    phone: '9811122897',
    name: 'Mahamaya Travels',
    city: 'Bilaspur',
    plate: 'CG10BUS022',
    categoryId: busCat.id,
    make: 'Tata',
    model: 'Starbus',
    color: 'Green',
    seatsHint: 42,
    isAc: true,
    seatingType: 'SEATER',
    operatorName: 'Mahamaya Travels',
    lat: bilaspurPt.lat,
    lng: bilaspurPt.lng,
  });

  const day0 = new Date();
  day0.setHours(0, 0, 0, 0);

  const brDepartures = [
    { partner: muskan, hour: 6, min: 0, fare: 270, duration: 155, code: 'RTSBR-BUS-MSK-DAWN' },
    { partner: muskan, hour: 7, min: 30, fare: 280, duration: 150, code: 'RTSBR-BUS-MSK-M' },
    { partner: muskan, hour: 9, min: 0, fare: 285, duration: 152, code: 'RTSBR-BUS-MSK-M2' },
    { partner: muskan, hour: 11, min: 15, fare: 290, duration: 150, code: 'RTSBR-BUS-MSK-L' },
    { partner: muskan, hour: 13, min: 0, fare: 300, duration: 155, code: 'RTSBR-BUS-MSK-A' },
    { partner: muskan, hour: 15, min: 20, fare: 305, duration: 158, code: 'RTSBR-BUS-MSK-A2' },
    { partner: muskan, hour: 17, min: 45, fare: 310, duration: 160, code: 'RTSBR-BUS-MSK-E1' },
    { partner: muskan, hour: 20, min: 15, fare: 310, duration: 160, code: 'RTSBR-BUS-MSK-E' },
    { partner: muskan, hour: 22, min: 0, fare: 320, duration: 165, code: 'RTSBR-BUS-MSK-N' },
    { partner: rajdhani, hour: 6, min: 45, fare: 310, duration: 148, code: 'RTSBR-BUS-RJD-DAWN' },
    { partner: rajdhani, hour: 8, min: 0, fare: 315, duration: 145, code: 'RTSBR-BUS-RJD-M0' },
    { partner: rajdhani, hour: 9, min: 15, fare: 320, duration: 145, code: 'RTSBR-BUS-RJD-M' },
    { partner: rajdhani, hour: 12, min: 30, fare: 330, duration: 150, code: 'RTSBR-BUS-RJD-N' },
    { partner: rajdhani, hour: 15, min: 40, fare: 340, duration: 148, code: 'RTSBR-BUS-RJD-A' },
    { partner: rajdhani, hour: 18, min: 30, fare: 345, duration: 150, code: 'RTSBR-BUS-RJD-E' },
    { partner: rajdhani, hour: 21, min: 10, fare: 350, duration: 155, code: 'RTSBR-BUS-RJD-L' },
    { partner: shivani, hour: 7, min: 0, fare: 240, duration: 175, code: 'RTSBR-BUS-SHV-DAWN' },
    { partner: shivani, hour: 10, min: 0, fare: 245, duration: 172, code: 'RTSBR-BUS-SHV-M0' },
    { partner: shivani, hour: 11, min: 0, fare: 250, duration: 170, code: 'RTSBR-BUS-SHV-M' },
    { partner: shivani, hour: 14, min: 30, fare: 255, duration: 168, code: 'RTSBR-BUS-SHV-A' },
    { partner: shivani, hour: 18, min: 0, fare: 260, duration: 165, code: 'RTSBR-BUS-SHV-E' },
    { partner: shivani, hour: 21, min: 45, fare: 270, duration: 170, code: 'RTSBR-BUS-SHV-N' },
    { partner: krishna, hour: 6, min: 30, fare: 220, duration: 170, code: 'RTSBR-BUS-KRS-DAWN' },
    { partner: krishna, hour: 8, min: 45, fare: 230, duration: 168, code: 'RTSBR-BUS-KRS-M' },
    { partner: krishna, hour: 12, min: 0, fare: 235, duration: 165, code: 'RTSBR-BUS-KRS-N' },
    { partner: krishna, hour: 16, min: 0, fare: 240, duration: 165, code: 'RTSBR-BUS-KRS-A' },
    { partner: krishna, hour: 19, min: 30, fare: 245, duration: 170, code: 'RTSBR-BUS-KRS-E' },
    { partner: mahamaya, hour: 7, min: 15, fare: 265, duration: 160, code: 'RTSBR-BUS-MHM-M' },
    { partner: mahamaya, hour: 10, min: 30, fare: 270, duration: 158, code: 'RTSBR-BUS-MHM-L' },
    { partner: mahamaya, hour: 13, min: 45, fare: 275, duration: 155, code: 'RTSBR-BUS-MHM-A' },
    { partner: mahamaya, hour: 17, min: 0, fare: 280, duration: 158, code: 'RTSBR-BUS-MHM-E' },
    { partner: mahamaya, hour: 20, min: 45, fare: 290, duration: 162, code: 'RTSBR-BUS-MHM-N' },
  ];

  let scheduled = 0;
  for (const dayOffset of [0, 1]) {
    for (const d of brDepartures) {
      const departAt = new Date(day0.getTime() + dayOffset * 86400000);
      departAt.setHours(d.hour, d.min, 0, 0);
      if (dayOffset === 0 && departAt.getTime() < Date.now() + 20 * 60000) {
        const bumpMin = 35 + (d.min % 50) + (String(d.code).length % 7) * 8;
        departAt.setTime(Date.now() + bumpMin * 60000);
      }
      await ensureScheduleTrip({
        code: `${d.code}-D${dayOffset}`,
        driverId: d.partner.driver.id,
        vehicleId: d.partner.vehicle.id,
        seatsTotal: d.partner.seatsHint,
        standingTotal:
          d.code.includes('BUS-MSK') || d.code.includes('BUS-MHM')
            ? 10
            : d.code.includes('BUS-KRS')
              ? 6
              : 0,
        departAt,
        fromCity: bilaspurPt.city,
        toCity: raipurPt.city,
        stops: buildBrStops(d.duration, d.fare),
      });
      scheduled += 1;
    }
  }
  console.log(`Scheduled bus trips upserted: ${scheduled} (today + tomorrow)`);

  const nowBr = new Date();
  const liveDefs = [
    { code: 'RTSBRLIVE-BUS-MSK', partner: muskan, seatsTotal: 51, standingTotal: 10, fare: 300, duration: 155, progress: 0.08 },
    { code: 'RTSBRLIVE-BUS-MSK2', partner: muskan, seatsTotal: 51, standingTotal: 8, fare: 305, duration: 158, progress: 0.22 },
    { code: 'RTSBRLIVE-BUS-RJD', partner: rajdhani, seatsTotal: 40, standingTotal: 0, fare: 340, duration: 148, progress: 0.28 },
    { code: 'RTSBRLIVE-BUS-RJD2', partner: rajdhani, seatsTotal: 40, standingTotal: 0, fare: 345, duration: 150, progress: 0.42 },
    { code: 'RTSBRLIVE-BUS-SHV', partner: shivani, seatsTotal: 36, standingTotal: 0, fare: 260, duration: 165, progress: 0.18 },
    { code: 'RTSBRLIVE-BUS-SHV2', partner: shivani, seatsTotal: 36, standingTotal: 0, fare: 265, duration: 168, progress: 0.55 },
    { code: 'RTSBRLIVE-BUS-KRS', partner: krishna, seatsTotal: 45, standingTotal: 6, fare: 235, duration: 168, progress: 0.12 },
    { code: 'RTSBRLIVE-BUS-KRS2', partner: krishna, seatsTotal: 45, standingTotal: 6, fare: 240, duration: 170, progress: 0.38 },
    { code: 'RTSBRLIVE-BUS-MHM', partner: mahamaya, seatsTotal: 42, standingTotal: 10, fare: 275, duration: 158, progress: 0.15 },
    { code: 'RTSBRLIVE-BUS-MHM2', partner: mahamaya, seatsTotal: 42, standingTotal: 8, fare: 280, duration: 160, progress: 0.48 },
  ];

  let live = 0;
  for (const d of liveDefs) {
    const departAt = new Date(nowBr.getTime() - Math.round(d.duration * d.progress) * 60000);
    const stops = buildBrStops(d.duration, d.fare, { live: true });
    const passed = d.progress * (stops.length - 1);
    for (const s of stops) {
      if (s.seq < stops.length - 1 && s.seq < passed - 0.2) {
        s.departedAt = new Date(departAt.getTime() + s.offsetMin * 60000);
      }
    }
    const pin = pinAlong(stops, d.progress);
    await ensureScheduleTrip({
      code: d.code,
      driverId: d.partner.driver.id,
      vehicleId: d.partner.vehicle.id,
      seatsTotal: d.seatsTotal,
      standingTotal: d.standingTotal,
      departAt,
      fromCity: bilaspurPt.city,
      toCity: raipurPt.city,
      stops,
      status: 'RUNNING',
      currentLat: pin.lat,
      currentLng: pin.lng,
      lastLocationAt: nowBr,
      startedAt: departAt,
    });
    live += 1;
  }
  console.log(`Live RUNNING buses upserted: ${live}`);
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
