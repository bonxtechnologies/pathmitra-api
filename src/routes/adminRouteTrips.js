/** Pickup points and route-trip monitoring. Mounted inside routes/admin.js (already authenticated). */
const express = require('express');
const prisma = require('../config/db');
const routeTripService = require('../services/routeTripService');
const auditService = require('../services/auditService');
const { success, fail } = require('../utils/response');
const { requirePermission: need } = require('../middleware/auth');
const { adminDriver } = require('../utils/aadhaar');

const router = express.Router();

function adminVehicleSummary(v) {
  if (!v) return null;
  return {
    plateNumber: v.plateNumber,
    make: v.make || null,
    model: v.model || null,
    color: v.color || null,
    year: v.year ?? null,
    seats: v.seats ?? null,
    fuelType: v.fuelType || null,
    isAc: v.isAc ?? null,
    seatingType: v.seatingType || null,
    operatorName: v.operatorName || null,
    category: v.category?.name || null,
    isCommercial: Boolean(v.isCommercial),
  };
}

const POINT_FIELDS = ['name', 'city', 'state', 'corridor', 'address'];

function pickPoint(body = {}, partial = false) {
  const out = {};
  for (const k of POINT_FIELDS) {
    if (body[k] === undefined) continue;
    out[k] = body[k] === null || body[k] === '' ? null : String(body[k]).trim().slice(0, 120);
  }
  for (const k of ['lat', 'lng']) {
    if (body[k] === undefined) continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v)) throw Object.assign(new Error(`${k} must be a number`), { status: 400 });
    out[k] = v;
  }
  if (body.isActive !== undefined) out.isActive = Boolean(body.isActive);
  if (!partial) {
    if (!out.name || !out.city) throw Object.assign(new Error('Name and city are required'), { status: 400 });
    if (out.lat == null || out.lng == null) throw Object.assign(new Error('Pick the location on the map or enter lat/lng'), { status: 400 });
  }
  if (out.lat != null && (out.lat < 6 || out.lat > 38)) throw Object.assign(new Error('Latitude is outside India'), { status: 400 });
  if (out.lng != null && (out.lng < 68 || out.lng > 98)) throw Object.assign(new Error('Longitude is outside India'), { status: 400 });
  return out;
}

router.get('/pickup-points', need('routes.view', 'routes.manage'), async (req, res, next) => {
  try {
    const where = req.query.all === 'true' ? {} : { isActive: true };
    if (req.query.city) where.city = { equals: String(req.query.city), mode: 'insensitive' };
    const points = await prisma.pickupPoint.findMany({ where, orderBy: [{ city: 'asc' }, { name: 'asc' }] });
    return success(res, points);
  } catch (e) {
    next(e);
  }
});

router.post('/pickup-points', need('routes.manage'), async (req, res, next) => {
  try {
    const data = pickPoint(req.body);
    const point = await prisma.pickupPoint.create({ data });
    await auditService.record(req, { action: 'PICKUP_POINT_CREATE', entity: 'PickupPoint', entityId: point.id, after: data });
    return success(res, point, 'Pickup point added', 201);
  } catch (e) {
    next(e);
  }
});

router.patch('/pickup-points/:id', need('routes.manage'), async (req, res, next) => {
  try {
    const data = pickPoint(req.body, true);
    const before = await prisma.pickupPoint.findUnique({ where: { id: req.params.id } });
    if (!before) return fail(res, 'Pickup point not found', 404);
    const point = await prisma.pickupPoint.update({ where: { id: before.id }, data });
    await auditService.record(req, { action: 'PICKUP_POINT_UPDATE', entity: 'PickupPoint', entityId: point.id, ...auditService.diff(before, point) });
    return success(res, point, 'Pickup point saved');
  } catch (e) {
    next(e);
  }
});

router.get('/route-trips', need('routes.view'), async (req, res, next) => {
  try {
    const where = {};
    if (['SCHEDULED', 'RUNNING', 'COMPLETED', 'CANCELLED'].includes(req.query.status)) where.status = req.query.status;
    if (req.query.date) {
      const { start, end } = routeTripService.istDayRange(req.query.date);
      where.departAt = { gte: start, lt: end };
    }
    if (req.query.q) {
      const q = String(req.query.q);
      where.OR = [
        { tripNumber: { contains: q.toUpperCase() } },
        { fromCity: { contains: q, mode: 'insensitive' } },
        { toCity: { contains: q, mode: 'insensitive' } },
      ];
    }
    const trips = await prisma.routeTrip.findMany({
      where,
      orderBy: { departAt: req.query.status === 'COMPLETED' ? 'desc' : 'asc' },
      take: Math.min(Number(req.query.limit) || 200, 500),
      include: {
        stops: { orderBy: { seq: 'asc' } },
        bookings: true,
        driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
        vehicle: { include: { category: true } },
      },
    });
    return success(
      res,
      trips.map((t) => {
        const { seats } = routeTripService.legUsage(t);
        const open = t.bookings.filter((b) => ['CONFIRMED', 'BOARDED', 'WAITLIST'].includes(b.status));
        return {
          id: t.id,
          tripNumber: t.tripNumber,
          status: t.status,
          departAt: t.departAt,
          delayMin: t.delayMin,
          seatsTotal: t.seatsTotal,
          busiestLegSeats: seats.length ? Math.max(...seats) : 0,
          bookings: open.filter((b) => b.kind === 'SEAT' && b.status !== 'WAITLIST').length,
          parcels: open.filter((b) => b.kind === 'PARCEL').length,
          waitlist: open.filter((b) => b.status === 'WAITLIST').length,
          gross: t.bookings.filter((b) => b.source === 'APP' && b.status !== 'CANCELLED').reduce((n, b) => n + b.fare, 0),
          route: t.stops.map((s) => s.name),
          fromCity: t.fromCity,
          toCity: t.toCity,
          recurring: Boolean(t.scheduleId),
          partner: t.driver.user,
          vehicle: adminVehicleSummary(t.vehicle),
          location: t.currentLat != null ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt } : null,
          cancelReason: t.cancelReason,
          cancelledBy: t.cancelledBy,
        };
      })
    );
  } catch (e) {
    next(e);
  }
});

router.get('/route-trips/:id', need('routes.view'), async (req, res, next) => {
  try {
    const t = await prisma.routeTrip.findUnique({
      where: { id: req.params.id },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        bookings: { orderBy: { createdAt: 'asc' }, include: { customer: { include: { user: { select: { id: true, name: true, phone: true } } } } } },
        driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
        vehicle: { include: { category: true } },
        schedule: true,
      },
    });
    if (!t) return fail(res, 'Trip not found', 404);
    const stopName = (seq) => t.stops[seq]?.name;
    return success(res, {
      ...t,
      driver: adminDriver(t.driver),
      bookings: t.bookings.map((b) => ({
        ...b,
        boardingOtp: undefined,
        receiverCode: undefined,
        from: stopName(b.fromSeq),
        to: stopName(b.toSeq),
        passenger: b.customer?.user || null,
        customer: undefined,
      })),
    });
  } catch (e) {
    next(e);
  }
});

router.get('/route-schedules', need('routes.view'), async (req, res, next) => {
  try {
    const rows = await prisma.routeSchedule.findMany({
      where: req.query.all === 'true' ? {} : { isActive: true },
      orderBy: { createdAt: 'desc' },
      include: { driver: { include: { user: { select: { name: true, phone: true } } } }, vehicle: true },
      take: 200,
    });
    return success(
      res,
      rows.map((r) => ({
        ...r,
        driver: adminDriver(r.driver),
      }))
    );
  } catch (e) {
    next(e);
  }
});

router.get('/corridor', need('routes.view'), async (req, res, next) => {
  try {
    const corridorMatchService = require('../services/corridorMatchService');
    return success(res, await corridorMatchService.adminList({ status: req.query.status, take: req.query.take }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
