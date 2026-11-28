/**
 * Support lookup: find a passenger or partner and see their schedule and history in one place.
 * Mounted inside routes/admin.js (already authenticated; phones masked without contacts.view).
 */
const express = require('express');
// Read-only lookups — served by the read replica when one is configured
const prisma = require('../config/dbRead');
const auditService = require('../services/auditService');
const { success, fail } = require('../utils/response');
const { requirePermission: need } = require('../middleware/auth');

const router = express.Router();
const SUPPORT_PERMS = ['customers.view', 'drivers.view', 'rides.view', 'complaints.view', 'complaints.handle'];
const ACTIVE_RIDE = ['REQUESTED', 'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
const OPEN_BOOKING = ['CONFIRMED', 'WAITLIST', 'BOARDED'];
const viewed = new Map();

const rideShape = (r) => ({
  id: r.id,
  rideNumber: r.rideNumber,
  type: r.type,
  status: r.status,
  pickup: r.pickupAddress,
  drop: r.dropAddress,
  fare: r.finalFare ?? r.estimatedFare ?? 0,
  paymentMethod: r.paymentMethod,
  paymentStatus: r.paymentStatus,
  category: r.category?.name || null,
  createdAt: r.createdAt,
  completedAt: r.completedAt,
  cancelReason: r.cancelReason,
  cancelledBy: r.cancelledBy,
  rating: r.rating?.score ?? null,
  otherParty: r.counterpart || null,
});

const stopName = (trip, seq) => trip.stops.find((s) => s.seq === seq)?.name || '—';
const stopTime = (trip, seq) => {
  const s = trip.stops.find((x) => x.seq === seq);
  return s ? new Date(s.scheduledAt.getTime() + (trip.delayMin || 0) * 60000) : null;
};

router.get('/support/search', need(...SUPPORT_PERMS), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 3) return success(res, []);
    const digits = q.replace(/\D/g, '');
    const users = await prisma.user.findMany({
      where: {
        role: { in: ['CUSTOMER', 'DRIVER'] },
        OR: [
          ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
          { name: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: {
        id: true, name: true, phone: true, role: true, isActive: true, createdAt: true,
        customer: { select: { id: true, city: true } },
        driver: { select: { id: true, city: true, kycStatus: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return success(res, users);
  } catch (e) {
    next(e);
  }
});

router.get('/support/users/:id', need(...SUPPORT_PERMS), async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, name: true, phone: true, email: true, role: true, isActive: true, createdAt: true,
        wallet: { select: { balance: true } },
        customer: { select: { id: true, city: true } },
        driver: {
          select: {
            id: true, city: true, kycStatus: true, kycRemarks: true, isOnline: true,
            vehicles: { select: { plateNumber: true, make: true, model: true, color: true, isCommercial: true, category: { select: { name: true } } } },
          },
        },
      },
    });
    if (!user) return fail(res, 'User not found', 404);

    const rideInclude = {
      category: { select: { name: true } },
      rating: { select: { score: true } },
      customer: { select: { user: { select: { name: true, phone: true } } } },
      driver: { select: { user: { select: { name: true, phone: true } } } },
      vehicle: { select: { plateNumber: true } },
    };
    const now = new Date();
    const out = { user, passenger: null, partner: null };

    if (user.customer) {
      const cid = user.customer.id;
      const [rides, bookings] = await Promise.all([
        prisma.ride.findMany({ where: { customerId: cid }, include: rideInclude, orderBy: { createdAt: 'desc' }, take: 40 }),
        prisma.routeBooking.findMany({
          where: { customerId: cid },
          include: {
            trip: {
              select: {
                id: true, tripNumber: true, status: true, departAt: true, delayMin: true,
                stops: { orderBy: { seq: 'asc' }, select: { seq: true, name: true, scheduledAt: true } },
                driver: { select: { user: { select: { name: true, phone: true } } } },
                vehicle: { select: { plateNumber: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 40,
        }),
      ]);
      const shaped = rides.map((r) => rideShape({
        ...r,
        counterpart: r.driver?.user ? { label: 'Partner', ...r.driver.user, plate: r.vehicle?.plateNumber } : null,
      }));
      const bookingShape = (b) => ({
        id: b.id,
        code: b.code,
        kind: b.kind,
        seats: b.seats,
        fare: b.fare,
        status: b.status,
        refundAmt: b.refundAmt,
        paymentStatus: b.paymentStatus,
        tripId: b.trip.id,
        tripNumber: b.trip.tripNumber,
        tripStatus: b.trip.status,
        from: stopName(b.trip, b.fromSeq),
        to: stopName(b.trip, b.toSeq),
        boardAt: stopTime(b.trip, b.fromSeq),
        delayMin: b.trip.delayMin,
        partner: b.trip.driver?.user || null,
        plate: b.trip.vehicle?.plateNumber || null,
        createdAt: b.createdAt,
      });
      out.passenger = {
        activeRides: shaped.filter((r) => ACTIVE_RIDE.includes(r.status)),
        upcoming: bookings.filter((b) => OPEN_BOOKING.includes(b.status) && ['SCHEDULED', 'RUNNING'].includes(b.trip.status)).map(bookingShape)
          .sort((a, b) => new Date(a.boardAt) - new Date(b.boardAt)),
        rides: shaped.filter((r) => !ACTIVE_RIDE.includes(r.status)),
        pastBookings: bookings.filter((b) => !(OPEN_BOOKING.includes(b.status) && ['SCHEDULED', 'RUNNING'].includes(b.trip.status))).map(bookingShape),
      };
    }

    if (user.driver) {
      const did = user.driver.id;
      const [rides, trips, schedules, withdrawals] = await Promise.all([
        prisma.ride.findMany({ where: { driverId: did }, include: rideInclude, orderBy: { createdAt: 'desc' }, take: 40 }),
        prisma.routeTrip.findMany({
          where: { driverId: did },
          include: {
            stops: { orderBy: { seq: 'asc' }, select: { seq: true, name: true } },
            bookings: { select: { kind: true, seats: true, status: true, fare: true } },
          },
          orderBy: { departAt: 'desc' },
          take: 40,
        }),
        prisma.routeSchedule.findMany({ where: { driverId: did, isActive: true }, select: { id: true, departTime: true, days: true, seatsTotal: true, stops: true } }),
        prisma.withdrawalRequest.findMany({ where: { driverId: did }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, amount: true, status: true, createdAt: true, payoutRef: true } }),
      ]);
      const shaped = rides.map((r) => rideShape({
        ...r,
        counterpart: r.customer?.user ? { label: 'Passenger', ...r.customer.user } : null,
      }));
      const tripShape = (t) => {
        const open = t.bookings.filter((b) => ['CONFIRMED', 'BOARDED', 'COMPLETED', 'NO_SHOW'].includes(b.status));
        return {
          id: t.id,
          tripNumber: t.tripNumber,
          status: t.status,
          departAt: t.departAt,
          delayMin: t.delayMin,
          route: t.stops.map((s) => s.name),
          seatsTotal: t.seatsTotal,
          seatBookings: open.filter((b) => b.kind === 'SEAT').length,
          parcels: open.filter((b) => b.kind === 'PARCEL').length,
          waitlist: t.bookings.filter((b) => b.status === 'WAITLIST').length,
          gross: open.reduce((n, b) => n + b.fare, 0),
          recurring: Boolean(t.scheduleId),
          cancelReason: t.cancelReason,
        };
      };
      const pointIds = [...new Set(schedules.flatMap((s) => (Array.isArray(s.stops) ? s.stops.map((x) => x.pointId) : [])))];
      const points = pointIds.length ? await prisma.pickupPoint.findMany({ where: { id: { in: pointIds } }, select: { id: true, name: true } }) : [];
      const pointName = Object.fromEntries(points.map((p) => [p.id, p.name]));
      out.partner = {
        activeRides: shaped.filter((r) => ACTIVE_RIDE.includes(r.status)),
        upcomingTrips: trips.filter((t) => ['SCHEDULED', 'RUNNING'].includes(t.status) && t.departAt > new Date(now.getTime() - 36 * 3600000))
          .map(tripShape)
          .sort((a, b) => new Date(a.departAt) - new Date(b.departAt)),
        schedules: schedules.map((s) => ({
          id: s.id,
          departTime: s.departTime,
          days: s.days,
          seatsTotal: s.seatsTotal,
          route: (Array.isArray(s.stops) ? s.stops : []).map((x) => pointName[x.pointId] || 'Stop'),
        })),
        rides: shaped.filter((r) => !ACTIVE_RIDE.includes(r.status)),
        pastTrips: trips.filter((t) => ['COMPLETED', 'CANCELLED'].includes(t.status)).map(tripShape),
        withdrawals,
      };
    }

    const [complaints, incidents] = await Promise.all([
      prisma.complaint.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, subject: true, status: true, createdAt: true, adminNotes: true },
      }),
      prisma.incident.findMany({
        where: { raisedById: user.id },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, number: true, status: true, createdAt: true },
      }),
    ]);
    out.complaints = complaints;
    out.incidents = incidents;

    const key = `${req.user.id}:${user.id}`;
    if (Date.now() - (viewed.get(key) || 0) > 30 * 60 * 1000) {
      viewed.set(key, Date.now());
      if (viewed.size > 5000) viewed.clear();
      await auditService.record(req, { action: 'SUPPORT_PROFILE_VIEWED', entity: 'User', entityId: user.id });
    }
    return success(res, out);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
