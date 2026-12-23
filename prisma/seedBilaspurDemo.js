/**
 * Bilaspur test fleet + Bilaspur → Bhatapara → Baloda Bazar → Raipur corridor.
 * Used by prisma/seed.js (dev) and scripts/seed-bilaspur-test-data.js.
 *
 * Covers: city personal ride / parcel (multi pins), schedule, instant bus/car/auto/bike.
 */

const locationStore = require('../src/services/locationStore');

const BSP_SPOTS = [
  { key: 'gol', name: 'Gol Bazar', lat: 22.0782, lng: 82.1495 },
  { key: 'bus', name: 'Bilaspur New Bus Stand', lat: 22.0797, lng: 82.1409 },
  { key: 'rail', name: 'Bilaspur Railway Station', lat: 22.0626, lng: 82.1617 },
  { key: 'vyapar', name: 'Vyapar Vihar', lat: 22.0905, lng: 82.1482 },
  { key: 'mall', name: 'Rama Magneto Mall', lat: 22.0734, lng: 82.1568 },
  { key: 'torwa', name: 'Torwa Chowk', lat: 22.0558, lng: 82.1752 },
  { key: 'nehru', name: 'Nehru Chowk', lat: 22.0815, lng: 82.1458 },
  { key: 'maharana', name: 'Maharana Pratap Chowk', lat: 22.077, lng: 82.152 },
  { key: 'mandir', name: 'Mandir Chowk', lat: 22.084, lng: 82.139 },
  { key: 'cmd', name: 'CMD College', lat: 22.0861, lng: 82.1394 },
  { key: 'sarkanda', name: 'Sarkanda', lat: 22.0982, lng: 82.1325 },
  { key: 'lingiyadih', name: 'Lingiyadih', lat: 22.0688, lng: 82.1284 },
];

function lerpCoord(a, b, t) {
  return {
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
  };
}

function dayOffsets(n = 7) {
  return Array.from({ length: n }, (_, i) => i);
}

/**
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ catsBySlug: Record<string, any>, ensureUser: Function }} ctx
 */
async function seedBilaspurDemo(prisma, { catsBySlug, ensureUser }) {
  const bikeCat = catsBySlug.bike;
  const autoCat = catsBySlug.auto;
  const erickCat = catsBySlug['e-rick'] || catsBySlug.erick;
  const carCat = catsBySlug.car;
  const busCat = catsBySlug.bus;
  if (!bikeCat || !autoCat || !carCat || !busCat) {
    throw new Error('seedBilaspurDemo: missing vehicle categories');
  }

  // —— Remove old Telibandha / Sarsiwa / Simga-heavy mock trip numbers ——
  const obsolete = await prisma.routeTrip.findMany({
    where: {
      OR: [
        { tripNumber: { startsWith: 'RTSAUTO' } },
        { tripNumber: { startsWith: 'RTSBIKE' } },
        { tripNumber: { startsWith: 'RTSLIVE' } },
        { fromCity: { equals: 'Sarsiwa', mode: 'insensitive' } },
        { toCity: { equals: 'Sarsiwa', mode: 'insensitive' } },
        { AND: [{ fromCity: { equals: 'Raipur', mode: 'insensitive' } }, { toCity: { equals: 'Sarsiwa', mode: 'insensitive' } }] },
      ],
    },
    select: { id: true, tripNumber: true },
  });
  if (obsolete.length) {
    const ids = obsolete.map((t) => t.id);
    await prisma.routeBooking.deleteMany({ where: { tripId: { in: ids } } });
    await prisma.routeTripStop.deleteMany({ where: { tripId: { in: ids } } });
    await prisma.routeTrip.deleteMany({ where: { id: { in: ids } } });
    console.log(`Removed ${obsolete.length} obsolete Telibandha/Sarsiwa mock trips`);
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
    const u = await ensureUser({ phone, name, role: 'DRIVER', city });
    const driver = await prisma.driver.update({
      where: { id: u.driver.id },
      data: {
        kycStatus: 'APPROVED',
        kycSubmittedAt: new Date(),
        isOnline: false,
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
          year: 2023,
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
        data: {
          driverId: driver.id,
          categoryId,
          make,
          model,
          color,
          isActive: true,
          isAc,
          seatingType,
          operatorName,
        },
      });
    }
    const cat = await prisma.vehicleCategory.findUnique({ where: { id: categoryId } });
    await locationStore
      .upsertPartnerLocation({
        driverId: driver.id,
        userId: u.id,
        lat,
        lng,
        categoryId,
        categoryName: cat?.name || plate,
        city,
      })
      .catch(() => {});
    return { driver, vehicle, seatsHint, user: u };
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
  }

  // —— City hail fleet: many partners at distinct Bilaspur spots ——
  const cityFleet = [
    { phone: '9811122801', name: 'Amit Bike', plate: 'CG10BK2801', cat: bikeCat, make: 'Honda', model: 'Activa', color: 'Blue', seats: 1, spot: 'gol' },
    { phone: '9811122802', name: 'Rahul Bike', plate: 'CG10BK2802', cat: bikeCat, make: 'TVS', model: 'Jupiter', color: 'Grey', seats: 1, spot: 'rail' },
    { phone: '9811122803', name: 'Karan Bike', plate: 'CG10BK2803', cat: bikeCat, make: 'Hero', model: 'Pleasure', color: 'Red', seats: 1, spot: 'vyapar' },
    { phone: '9811122804', name: 'Sohan Bike', plate: 'CG10BK2804', cat: bikeCat, make: 'Honda', model: 'Dio', color: 'Black', seats: 1, spot: 'torwa' },
    { phone: '9811122811', name: 'Ravi Auto', plate: 'CG10AT2811', cat: autoCat, make: 'Bajaj', model: 'RE', color: 'Yellow', seats: 3, spot: 'bus' },
    { phone: '9811122812', name: 'Deepak Auto', plate: 'CG10AT2812', cat: autoCat, make: 'Piaggio', model: 'Ape', color: 'Green', seats: 3, spot: 'nehru' },
    { phone: '9811122813', name: 'Manoj Auto', plate: 'CG10AT2813', cat: autoCat, make: 'Bajaj', model: 'RE', color: 'Yellow', seats: 3, spot: 'mall' },
    { phone: '9811122814', name: 'Vikas Auto', plate: 'CG10AT2814', cat: autoCat, make: 'Mahindra', model: 'Treo', color: 'White', seats: 3, spot: 'maharana' },
    { phone: '9811122815', name: 'Nilesh Auto', plate: 'CG10AT2815', cat: autoCat, make: 'Bajaj', model: 'RE', color: 'Yellow', seats: 3, spot: 'sarkanda' },
    ...(erickCat
      ? [
          { phone: '9811122821', name: 'Gopal E-Rick', plate: 'CG10ER2821', cat: erickCat, make: 'YClectric', model: 'E-Rick', color: 'Green', seats: 4, spot: 'mandir' },
          { phone: '9811122822', name: 'Lalit E-Rick', plate: 'CG10ER2822', cat: erickCat, make: 'Kinetic', model: 'Safar', color: 'Blue', seats: 4, spot: 'cmd' },
        ]
      : []),
    { phone: '9811122831', name: 'Suresh Cab', plate: 'CG10CR2831', cat: carCat, make: 'Maruti', model: 'Dzire', color: 'White', seats: 4, spot: 'gol', isAc: true },
    { phone: '9811122832', name: 'Pawan Cab', plate: 'CG10CR2832', cat: carCat, make: 'Hyundai', model: 'Aura', color: 'Silver', seats: 4, spot: 'rail', isAc: true },
    { phone: '9811122833', name: 'Arjun Cab', plate: 'CG10CR2833', cat: carCat, make: 'Tata', model: 'Tigor', color: 'Blue', seats: 4, spot: 'lingiyadih', isAc: false },
  ];

  const cityPartners = [];
  for (const f of cityFleet) {
    const spot = BSP_SPOTS.find((s) => s.key === f.spot) || BSP_SPOTS[0];
    const p = await ensurePartnerVehicle({
      phone: f.phone,
      name: f.name,
      city: 'Bilaspur',
      plate: f.plate,
      categoryId: f.cat.id,
      make: f.make,
      model: f.model,
      color: f.color,
      seatsHint: f.seats,
      isAc: f.isAc ?? null,
      seatingType: f.cat.slug === 'bus' ? 'SEATER' : null,
      operatorName: f.name,
      lat: spot.lat + (Math.random() - 0.5) * 0.004,
      lng: spot.lng + (Math.random() - 0.5) * 0.004,
    });
    cityPartners.push({ ...p, spot, fleet: f });
  }
  console.log(`Bilaspur city hail fleet: ${cityPartners.length} partners (offline) across ${BSP_SPOTS.length} areas`);

  // Classic seed phones at Gol Bazar / Nehru — stay offline for demo
  for (const phone of ['9811122880', '9811122881']) {
    const u = await prisma.user.findUnique({ where: { phone }, include: { driver: { include: { vehicles: { where: { isActive: true }, take: 1, include: { category: true } } } } } });
    if (!u?.driver) continue;
    const spot = phone.endsWith('880') ? BSP_SPOTS.find((s) => s.key === 'nehru') : BSP_SPOTS.find((s) => s.key === 'gol');
    await prisma.driver.update({
      where: { id: u.driver.id },
      data: {
        isOnline: false,
        kycStatus: 'APPROVED',
        currentLat: spot.lat,
        currentLng: spot.lng,
        lastLocationAt: new Date(),
        city: 'Bilaspur',
      },
    });
    const v = u.driver.vehicles[0];
    if (v) {
      await locationStore.upsertPartnerLocation({
        driverId: u.driver.id,
        userId: u.id,
        lat: spot.lat,
        lng: spot.lng,
        categoryId: v.categoryId,
        categoryName: v.category?.name,
        city: 'Bilaspur',
      }).catch(() => {});
    }
  }

  // —— Corridor partners (schedule / instant) ——
  const muskan = await ensurePartnerVehicle({
    phone: '9811122890',
    name: 'Muskan Travels',
    city: 'Bilaspur',
    plate: 'CG10BUS001',
    categoryId: busCat.id,
    make: 'Ashok Leyland',
    model: 'Bus',
    color: 'White',
    seatsHint: 51,
    isAc: true,
    seatingType: 'SEATER',
    operatorName: 'Muskan Travels',
    lat: 22.0797,
    lng: 82.1409,
  });
  const rajdhani = await ensurePartnerVehicle({
    phone: '9811122891',
    name: 'Rajdhani Travels',
    city: 'Bilaspur',
    plate: 'CG10BUS002',
    categoryId: busCat.id,
    make: 'Volvo',
    model: 'B11R',
    color: 'Cream',
    seatsHint: 40,
    isAc: true,
    seatingType: 'SEATER',
    operatorName: 'Rajdhani Travels',
    lat: 22.0815,
    lng: 82.1458,
  });
  const shivani = await ensurePartnerVehicle({
    phone: '9811122892',
    name: 'Shivani Travels',
    city: 'Bilaspur',
    plate: 'CG10BUS003',
    categoryId: busCat.id,
    make: 'Tata',
    model: 'Starbus',
    color: 'White',
    seatsHint: 36,
    isAc: false,
    seatingType: 'SEATER',
    operatorName: 'Shivani Travels',
    lat: 22.0626,
    lng: 82.1617,
  });
  const cabAc = await ensurePartnerVehicle({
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
    lat: 22.0782,
    lng: 82.1495,
  });
  const cabXl = await ensurePartnerVehicle({
    phone: '9811122895',
    name: 'BSP Cab XL',
    city: 'Bilaspur',
    plate: 'CG10CAB003',
    categoryId: carCat.id,
    make: 'Force',
    model: 'Traveller',
    color: 'Silver',
    seatsHint: 8,
    isAc: true,
    seatingType: null,
    operatorName: 'Path Mitra Cabs',
    lat: 22.0905,
    lng: 82.1482,
  });
  const corridorAuto = cityPartners.find((p) => p.fleet?.cat?.slug === 'auto') || muskan;
  const corridorBike = cityPartners.find((p) => p.fleet?.cat?.slug === 'bike') || muskan;

  const allPoints = await prisma.pickupPoint.findMany();
  const bilaspurPt =
    allPoints.find((p) => /bilaspur new bus/i.test(p.name)) ||
    allPoints.find((p) => /bilaspur/i.test(p.city) && /bus/i.test(p.name));
  const bhataparaPt = allPoints.find((p) => /bhatapara/i.test(p.name) || /bhatapara/i.test(p.city || ''));
  const balodaPt = allPoints.find((p) => /baloda/i.test(p.name) || /baloda/i.test(p.city || ''));
  const raipurPt =
    allPoints.find((p) => /pandri/i.test(p.name)) ||
    allPoints.find((p) => /raipur railway/i.test(p.name)) ||
    allPoints.find((p) => /raipur/i.test(p.city || ''));

  if (!bilaspurPt || !raipurPt) {
    console.warn('seedBilaspurDemo: missing Bilaspur/Raipur pickup points — skip corridor');
    return { cityPartners };
  }

  /** Primary corridor: Bilaspur → Bhatapara → Baloda Bazar → Raipur */
  function buildCorridorStops(duration, fare, { live = false } = {}) {
    const chain = [bilaspurPt, bhataparaPt, balodaPt, raipurPt].filter(Boolean);
    const n = chain.length;
    const timeF = n === 4 ? [0, 0.35, 0.62, 1] : n === 3 ? [0, 0.5, 1] : [0, 1];
    const fareF = n === 4 ? [0, 0.38, 0.62, 1] : n === 3 ? [0, 0.55, 1] : [0, 1];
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

  const day0 = new Date();
  day0.setHours(0, 0, 0, 0);
  const scheduleDays = dayOffsets(7);

  const departures = [
    { partner: muskan, hour: 6, min: 30, fare: 280, duration: 165, code: 'BSPBR-BUS-MSK-M', seats: 51, standing: 10 },
    { partner: muskan, hour: 9, min: 15, fare: 290, duration: 160, code: 'BSPBR-BUS-MSK-L', seats: 51, standing: 8 },
    { partner: muskan, hour: 13, min: 0, fare: 300, duration: 162, code: 'BSPBR-BUS-MSK-A', seats: 51, standing: 10 },
    { partner: muskan, hour: 17, min: 45, fare: 310, duration: 168, code: 'BSPBR-BUS-MSK-E', seats: 51, standing: 8 },
    { partner: muskan, hour: 20, min: 30, fare: 320, duration: 170, code: 'BSPBR-BUS-MSK-N', seats: 51, standing: 6 },
    { partner: rajdhani, hour: 7, min: 0, fare: 320, duration: 155, code: 'BSPBR-BUS-RJD-M', seats: 40, standing: 0 },
    { partner: rajdhani, hour: 11, min: 30, fare: 330, duration: 150, code: 'BSPBR-BUS-RJD-N', seats: 40, standing: 0 },
    { partner: rajdhani, hour: 16, min: 0, fare: 340, duration: 155, code: 'BSPBR-BUS-RJD-E', seats: 40, standing: 0 },
    { partner: rajdhani, hour: 21, min: 0, fare: 350, duration: 160, code: 'BSPBR-BUS-RJD-L', seats: 40, standing: 0 },
    { partner: shivani, hour: 8, min: 0, fare: 250, duration: 175, code: 'BSPBR-BUS-SHV-M', seats: 36, standing: 0 },
    { partner: shivani, hour: 14, min: 30, fare: 260, duration: 170, code: 'BSPBR-BUS-SHV-A', seats: 36, standing: 0 },
    { partner: shivani, hour: 19, min: 15, fare: 270, duration: 172, code: 'BSPBR-BUS-SHV-E', seats: 36, standing: 0 },
    { partner: cabAc, hour: 8, min: 30, fare: 1850, duration: 135, code: 'BSPBR-CAR-AC-M', seats: 6, standing: 0 },
    { partner: cabAc, hour: 15, min: 45, fare: 1950, duration: 140, code: 'BSPBR-CAR-AC-E', seats: 6, standing: 0 },
    { partner: cabXl, hour: 10, min: 0, fare: 2200, duration: 140, code: 'BSPBR-CAR-XL-M', seats: 8, standing: 0 },
    { partner: cabXl, hour: 18, min: 0, fare: 2350, duration: 145, code: 'BSPBR-CAR-XL-E', seats: 8, standing: 0 },
    {
      partner: corridorAuto,
      hour: 9,
      min: 0,
      fare: 480,
      duration: 165,
      code: 'BSPBR-AUTO-M',
      seats: 3,
      standing: 0,
    },
    {
      partner: corridorAuto,
      hour: 16,
      min: 30,
      fare: 520,
      duration: 170,
      code: 'BSPBR-AUTO-E',
      seats: 3,
      standing: 0,
    },
    {
      partner: corridorBike,
      hour: 7,
      min: 45,
      fare: 280,
      duration: 155,
      code: 'BSPBR-BIKE-M',
      seats: 1,
      standing: 0,
    },
    {
      partner: corridorBike,
      hour: 17,
      min: 0,
      fare: 300,
      duration: 160,
      code: 'BSPBR-BIKE-E',
      seats: 1,
      standing: 0,
    },
  ];

  for (const dayOffset of scheduleDays) {
    for (const d of departures) {
      const departAt = new Date(day0.getTime() + dayOffset * 86400000);
      departAt.setHours(d.hour, d.min, 0, 0);
      if (dayOffset === 0 && departAt.getTime() < Date.now() + 25 * 60000) {
        departAt.setTime(Date.now() + (40 + (d.min % 40)) * 60000);
      }
      const stops = buildCorridorStops(d.duration, d.fare);
      await ensureScheduleTrip({
        code: `${d.code}-D${dayOffset}`,
        driverId: d.partner.driver.id,
        vehicleId: d.partner.vehicle.id,
        seatsTotal: d.seats || d.partner.seatsHint,
        standingTotal: d.standing || 0,
        departAt,
        fromCity: bilaspurPt.city,
        toCity: raipurPt.city,
        stops,
      });
    }
  }
  console.log(
    `Schedule: Bilaspur → Bhatapara → Baloda Bazar → Raipur (${scheduleDays.length} days, bus/car/auto/bike)`
  );

  // Live / RUNNING for instant + schedule live badges
  const nowLive = new Date();
  const liveDefs = [
    { code: 'BSPBRLIVE-BUS-MSK', partner: muskan, seats: 51, standing: 10, fare: 300, duration: 165, progress: 0.1 },
    { code: 'BSPBRLIVE-BUS-RJD', partner: rajdhani, seats: 40, standing: 0, fare: 335, duration: 155, progress: 0.28 },
    { code: 'BSPBRLIVE-BUS-SHV', partner: shivani, seats: 36, standing: 0, fare: 260, duration: 172, progress: 0.45 },
    { code: 'BSPBRLIVE-CAR-AC', partner: cabAc, seats: 6, standing: 0, fare: 1900, duration: 138, progress: 0.18 },
    { code: 'BSPBRLIVE-CAR-XL', partner: cabXl, seats: 8, standing: 0, fare: 2300, duration: 142, progress: 0.35 },
    { code: 'BSPBRLIVE-AUTO', partner: corridorAuto, seats: 3, standing: 0, fare: 500, duration: 168, progress: 0.15 },
    { code: 'BSPBRLIVE-BIKE', partner: corridorBike, seats: 1, standing: 0, fare: 290, duration: 158, progress: 0.22 },
  ];
  for (const d of liveDefs) {
    const departAt = new Date(nowLive.getTime() - Math.round(d.duration * d.progress) * 60000);
    const stops = buildCorridorStops(d.duration, d.fare, { live: true });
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
      seatsTotal: d.seats,
      standingTotal: d.standing,
      departAt,
      fromCity: bilaspurPt.city,
      toCity: raipurPt.city,
      stops,
      status: 'RUNNING',
      currentLat: pin.lat,
      currentLng: pin.lng,
      lastLocationAt: nowLive,
      startedAt: departAt,
    });
  }
  console.log('Live corridor: RUNNING bus/car/auto/bike on Bilaspur → Raipur via Bhatapara / Baloda Bazar');

  // —— Uslapur → Bilaspur Railway Station (short city corridor, live) ——
  let uslapurPt = allPoints.find((p) => /^uslapur$/i.test(p.name));
  if (!uslapurPt) {
    uslapurPt = await prisma.pickupPoint.create({
      data: {
        name: 'Uslapur',
        city: 'Bilaspur',
        state: 'Chhattisgarh',
        corridor: 'Uslapur–Bilaspur',
        lat: 22.1025,
        lng: 82.1258,
        isActive: true,
      },
    });
  }
  const bspRailPt =
    allPoints.find((p) => /bilaspur railway/i.test(p.name)) ||
    (await prisma.pickupPoint.findFirst({
      where: { name: { contains: 'Bilaspur Railway', mode: 'insensitive' } },
    }));

  if (uslapurPt && bspRailPt) {
    function buildUslRailStops(duration, fare, { live = false } = {}) {
      return [
        {
          seq: 0,
          point: uslapurPt,
          offsetMin: 0,
          fareFromStart: 0,
          ...(live ? { departedAt: null } : {}),
        },
        {
          seq: 1,
          point: bspRailPt,
          offsetMin: duration,
          fareFromStart: fare,
          ...(live ? { departedAt: null } : {}),
        },
      ];
    }

    const uslLiveDefs = [
      { code: 'USLRAILLIVE-BUS', partner: shivani, seats: 32, standing: 4, fare: 25, duration: 22, progress: 0.12 },
      { code: 'USLRAILLIVE-CAR', partner: cabAc, seats: 4, standing: 0, fare: 120, duration: 18, progress: 0.2 },
      { code: 'USLRAILLIVE-AUTO', partner: corridorAuto, seats: 3, standing: 0, fare: 60, duration: 20, progress: 0.15 },
      { code: 'USLRAILLIVE-BIKE', partner: corridorBike, seats: 1, standing: 0, fare: 40, duration: 15, progress: 0.18 },
    ];
    for (const d of uslLiveDefs) {
      const departAt = new Date(nowLive.getTime() - Math.round(d.duration * d.progress) * 60000);
      const stops = buildUslRailStops(d.duration, d.fare, { live: true });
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
        lastLocationAt: nowLive,
        startedAt: departAt,
      });
    }
    console.log('Live corridor: RUNNING bus/car/auto/bike on Uslapur → Bilaspur Railway Station');
  } else {
    console.warn('seedBilaspurDemo: missing Uslapur / Bilaspur Railway points — skip short corridor');
  }

  return { cityPartners, muskan, rajdhani, shivani, cabAc, cabXl };
}

module.exports = { seedBilaspurDemo, BSP_SPOTS };
