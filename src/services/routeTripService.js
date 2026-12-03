/**
 * Scheduled route trips — junction to junction, like trains.
 *
 * A partner publishes a trip through admin-approved pickup points (stops). Passengers book any
 * stretch fromSeq → toSeq. Seats are counted per leg (stop i → i+1), so a seat freed at
 * Bhatapara can be sold again for Bhatapara → Raipur:
 *   free(a, b) = seatsTotal − max(used[leg] for leg in a … b−1)
 * Payment is taken upfront from the wallet and held; it is released to the partner when the
 * passenger is dropped (or no-shows), or refunded on cancellation.
 */
const prisma = require('../config/db');
const config = require('../config');
const cache = require('../lib/cache');
const settingsService = require('./settingsService');
const notificationService = require('./notificationService');
const rideSelfieService = require('./rideSelfieService');
const ledger = require('./ledgerService');
const outbox = require('./outboxService');
const { haversineKm } = require('../lib/geo');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const IST_MIN = 330;
const SEAT_USING = ['CONFIRMED', 'BOARDED'];
const OPEN_BOOKING = ['CONFIRMED', 'WAITLIST', 'BOARDED'];
const MIN_LEAD_MIN = 30;
/** Shared-seat capacity by vehicle — all categories can publish shared seats (bike = 1 pillion). */
const SEAT_CAP_BY_CATEGORY = {
  bike: 1,
  auto: 3,
  'e-rick': 3,
  erick: 3,
  erickshaw: 3,
  car: 6,
  taxi: 6,
  cab: 6,
  bus: 50,
};
const MAX_SEATS_PER_BOOKING = 6;
const LOCATION_MIN_MS = 4000;
const AVG_HIGHWAY_KMH = 45;
const ROUTE_QR_PURPOSE = 'ROUTE_BOOKING_PAYMENT';
const ROUTE_QR_TTL_MIN = 15;

let razorpay = null;
if (config.razorpay?.keyId && config.razorpay?.keySecret) {
  try {
    const Razorpay = require('razorpay');
    razorpay = new Razorpay({ key_id: config.razorpay.keyId, key_secret: config.razorpay.keySecret });
  } catch {
    razorpay = null;
  }
}

// ---------- Time helpers (India time, independent of server TZ) ----------

function istParts(date) {
  const d = new Date(new Date(date).getTime() + IST_MIN * 60000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), dow: d.getUTCDay(), hh: d.getUTCHours(), mm: d.getUTCMinutes() };
}

function istDate(y, m, d, hh = 0, mm = 0) {
  return new Date(Date.UTC(y, m, d, hh, mm) - IST_MIN * 60000);
}

function istDayRange(ymd) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  const p = match ? { y: Number(match[1]), m: Number(match[2]) - 1, d: Number(match[3]) } : istParts(new Date());
  const start = istDate(p.y, p.m, p.d);
  return { start, end: new Date(start.getTime() + 86400000) };
}

function hhmm(date) {
  const p = istParts(date);
  return `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
}

// ---------- Codes ----------

function randomCode(len, chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
  return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function tripNumber(departAt) {
  const p = istParts(departAt);
  return `RT${String(p.y).slice(2)}${String(p.m + 1).padStart(2, '0')}${String(p.d).padStart(2, '0')}${randomCode(4)}`;
}

const otp4 = () => String(Math.floor(1000 + Math.random() * 9000));

// ---------- Fares ----------

function roadKm(a, b, s) {
  return haversineKm(a.lat, a.lng, b.lat, b.lng) * (Number(s.roadFactor) || 1.25);
}

function band(km, s) {
  const suggested = Math.max(Number(s.minSeatFare) || 0, Math.round(km * Number(s.seatRatePerKm)));
  return {
    km: Number(km.toFixed(1)),
    suggested,
    min: Math.max(1, Math.floor(suggested * Number(s.minFactor))),
    max: Math.ceil(suggested * Number(s.maxFactor)),
    suggestedMin: Math.max(5, Math.round((km / AVG_HIGHWAY_KMH) * 60)),
  };
}

function parcelFare(stretchKm, weightKg, s) {
  const w = Math.max(0.5, Number(weightKg) || 0.5);
  return Math.round(Number(s.parcelBase) + w * Number(s.parcelPerKg) + stretchKm * Number(s.parcelPerKm));
}

const round2 = (n) => Number(Number(n || 0).toFixed(2));

// ---------- Capacity ----------

function isStandingBooking(b) {
  return b && b.kind !== 'PARCEL' && String(b.accommodation || 'SEAT').toUpperCase() === 'STANDING';
}

function isBusTrip(trip) {
  const slug = String(trip?.vehicle?.category?.slug || trip?.category?.slug || '').toLowerCase();
  return slug === 'bus';
}

/** used[leg] seated seats, standing spots, and parcel kg for open bookings */
function legUsage(trip) {
  const legs = Math.max(0, trip.stops.length - 1);
  const seats = Array(legs).fill(0);
  const standing = Array(legs).fill(0);
  const kg = Array(legs).fill(0);
  for (const b of trip.bookings || []) {
    if (!SEAT_USING.includes(b.status)) continue;
    for (let i = b.fromSeq; i < b.toSeq && i < legs; i += 1) {
      if (b.kind === 'PARCEL') kg[i] += Number(b.parcelWeightKg) || 0;
      else if (isStandingBooking(b)) standing[i] += Math.max(1, Number(b.seats) || 1);
      else seats[i] += b.seats;
    }
  }
  return { seats, standing, kg };
}

function availability(trip, fromSeq, toSeq) {
  const { seats, standing, kg } = legUsage(trip);
  let maxSeats = 0;
  let maxStanding = 0;
  let maxKg = 0;
  for (let i = fromSeq; i < toSeq; i += 1) {
    maxSeats = Math.max(maxSeats, seats[i] || 0);
    maxStanding = Math.max(maxStanding, standing[i] || 0);
    maxKg = Math.max(maxKg, kg[i] || 0);
  }
  const waitlist = (trip.bookings || []).filter((b) => b.status === 'WAITLIST' && b.kind === 'SEAT' && b.fromSeq < toSeq && b.toSeq > fromSeq).length;
  const standingTotal = Math.max(0, Number(trip.standingTotal) || 0);
  return {
    seatsLeft: Math.max(0, trip.seatsTotal - maxSeats),
    standingLeft: Math.max(0, standingTotal - maxStanding),
    standingTotal,
    parcelKgLeft: trip.acceptParcels ? Math.max(0, round2(trip.parcelCapacityKg - maxKg)) : 0,
    waitlist,
  };
}

/** Normalize accommodation — STANDING only on bus trips */
function resolveAccommodation(trip, raw, { allowStanding = true } = {}) {
  const acc = String(raw || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  if (acc === 'STANDING') {
    if (!allowStanding || !isBusTrip(trip)) {
      throw bad('Travel without a seat is only available on bus trips', 400);
    }
    if (!(Number(trip.standingTotal) > 0)) {
      throw bad('This bus is not offering space without a seat', 409);
    }
  }
  return acc;
}

/** Treat the bus as already at a mid stop (standing in front of passenger). */
const AT_BOARD_STOP_KM = 0.25;

/**
 * Instant live join:
 * - Origin (seq 0): open until that stop is departed.
 * - Mid stops: open while the bus is still approaching; closed once it has
 *   arrived / is standing at the stop (arrivedAt or fresh GPS within ~250 m).
 * Earlier stops departing does NOT close later boarding.
 */
function canBookBoardStop(trip, boardStop) {
  if (!boardStop) return false;
  if (boardStop.departedAt) return false;

  const midStop = Number(boardStop.seq) > 0;
  if (midStop && boardStop.arrivedAt) return false;

  if (midStop && String(trip?.status || '') === 'RUNNING') {
    const gpsAge = trip.lastLocationAt
      ? Date.now() - new Date(trip.lastLocationAt).getTime()
      : Infinity;
    const gpsFresh = gpsAge < 2 * 60 * 60_000;
    if (
      gpsFresh
      && Number.isFinite(trip.currentLat)
      && Number.isFinite(trip.currentLng)
      && Number.isFinite(boardStop.lat)
      && Number.isFinite(boardStop.lng)
    ) {
      const distKm = haversineKm(trip.currentLat, trip.currentLng, boardStop.lat, boardStop.lng);
      if (distKm <= AT_BOARD_STOP_KM) return false;
    }
  }

  return true;
}

/**
 * ETA minutes until vehicle reaches a stop.
 * Prefer live GPS when fresh; else scheduled time + delay.
 * RUNNING trips keep GPS usable longer so demo / mid-trip pins don't vanish after 10 min.
 */
function etaMinutesToStop(trip, stop) {
  const now = Date.now();
  if (stop.departedAt) return -1;
  const gpsAge = trip.lastLocationAt ? now - new Date(trip.lastLocationAt).getTime() : Infinity;
  const gpsMaxAgeMs = trip.status === 'RUNNING' ? 2 * 60 * 60_000 : 10 * 60_000;
  if (
    Number.isFinite(trip.currentLat)
    && Number.isFinite(trip.currentLng)
    && gpsAge < gpsMaxAgeMs
  ) {
    const distKm = haversineKm(trip.currentLat, trip.currentLng, stop.lat, stop.lng);
    const speed = AVG_HIGHWAY_KMH;
    return Math.max(0, Math.round((distKm / speed) * 60));
  }
  const eta = stopEta(stop, trip.delayMin || 0).getTime();
  const mins = Math.round((eta - now) / 60000);
  // Still joinable mid-corridor even if timetable is already past
  if (trip.status === 'RUNNING' && mins < 0) return 0;
  return mins;
}

// ---------- Wallet inside a transaction ----------

async function walletTx(tx, userId, delta, { type, reference, notes, driverId = null, allowNegative = false, ledger: ledgerHint = null }) {
  let wallet = await tx.wallet.findUnique({ where: { userId } });
  if (!wallet) wallet = await tx.wallet.create({ data: { userId, balance: 0 } });
  const rows = await tx.$queryRaw`SELECT id, balance FROM "Wallet" WHERE id = ${wallet.id} FOR UPDATE`;
  const row = rows[0];
  const dup = await tx.walletTransaction.findFirst({ where: { walletId: wallet.id, reference, type } });
  if (dup) return dup;
  const balanceAfter = round2(Number(row.balance) + delta);
  if (delta < 0 && !allowNegative && balanceAfter < 0) {
    throw bad(`Not enough wallet balance. Add ₹${Math.ceil(-balanceAfter)} to your wallet and try again.`, 402);
  }
  await tx.wallet.update({ where: { id: wallet.id }, data: { balance: balanceAfter } });
  const txn = await tx.walletTransaction.create({
    data: { walletId: wallet.id, driverId, type, amount: round2(delta), balanceAfter, reference, notes },
  });
  await ledger.postWalletTxn(tx, txn, ledgerHint);
  await outbox.add(tx, 'socket.user', { userId, event: 'wallet:updated', data: { balance: balanceAfter, txnId: txn.id, type, amount: txn.amount } });
  return txn;
}

async function lockTrip(tx, tripId) {
  await tx.$queryRaw`SELECT id FROM "RouteTrip" WHERE id = ${tripId} FOR UPDATE`;
  const trip = await tx.routeTrip.findUnique({
    where: { id: tripId },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: true,
      driver: true,
      vehicle: { include: { category: true } },
    },
  });
  if (!trip) throw bad('Trip not found', 404);
  return trip;
}

const isPostpaidPending = (b) =>
  b.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(String(b.paymentMethod || '').toUpperCase());

/**
 * At drop-off for cash/UPI: book platform commission as dues (like city rides).
 * Booking stays PENDING until partner confirms cash or UPI QR settles.
 */
async function bookPostpaidDues(tx, trip, booking) {
  if (!isPostpaidPending(booking)) return;
  const commission = round2(booking.fare * (Number(booking.commissionPct) || 0) / 100);
  if (commission > 0) {
    await walletTx(tx, trip.driver.userId, -commission, {
      type: 'COMMISSION',
      reference: `RBC:${booking.id}`,
      notes: `Commission route ${trip.tripNumber} · ${booking.code}`,
      driverId: trip.driverId,
      allowNegative: true,
    });
    await ledger.postBookingCommission(tx, { bookingId: booking.id, code: booking.code, commissionAmt: commission });
  }
}

/** Partner earning for a wallet-held booking (idempotent by reference). */
async function releaseTx(tx, trip, booking, keep = booking.fare) {
  if (['RELEASED', 'REFUNDED', 'CANCELLED'].includes(booking.paymentStatus)) return;
  if (booking.paymentStatus === 'OFFLINE') {
    await tx.routeBooking.update({ where: { id: booking.id }, data: { paymentStatus: 'RELEASED' } });
    return;
  }
  // Cash/UPI: dues booked at drop; collect endpoints mark RELEASED — do not settle here
  if (isPostpaidPending(booking)) return;
  if (booking.paymentStatus !== 'HELD') return;
  if (keep > 0) {
    const earning = round2(keep * (1 - booking.commissionPct / 100));
    await walletTx(tx, trip.driver.userId, earning, {
      type: 'EARNING',
      reference: `RBE:${booking.id}`,
      notes: `Route trip ${trip.tripNumber} · ${booking.code}`,
      driverId: trip.driverId,
    });
    await ledger.postBookingCommission(tx, { bookingId: booking.id, code: booking.code, commissionAmt: round2(keep - earning) });
  }
  await tx.routeBooking.update({ where: { id: booking.id }, data: { paymentStatus: 'RELEASED' } });
}

async function settleCompletedBooking(tx, trip, booking) {
  if (isPostpaidPending(booking)) await bookPostpaidDues(tx, trip, booking);
  else await releaseTx(tx, trip, booking);
}

function bookingPaymentStatus(booking) {
  return {
    bookingId: booking.id,
    code: booking.code,
    paymentMethod: booking.paymentMethod,
    paymentStatus: booking.paymentStatus === 'RELEASED' ? 'PAID' : booking.paymentStatus,
    paidVia: booking.paymentStatus === 'RELEASED'
      ? (String(booking.paymentMethod).toUpperCase() === 'UPI' ? 'UPI_QR' : 'CASH')
      : null,
    amount: round2(booking.fare),
    commissionPct: booking.commissionPct,
  };
}

async function loadCollectBooking(bookingId, driverId) {
  const booking = await prisma.routeBooking.findUnique({
    where: { id: bookingId },
    include: {
      trip: { include: { driver: true } },
      customer: { include: { user: { select: { id: true } } } },
    },
  });
  if (!booking || booking.trip.driverId !== driverId) throw bad('Booking not found', 404);
  if (booking.source === 'OFFLINE' || !booking.customerId) throw bad('Offline seats need no app collection');
  if (booking.status !== 'COMPLETED') throw bad('Collect payment after the passenger’s drop-off');
  if (!['CASH', 'UPI'].includes(String(booking.paymentMethod || '').toUpperCase())) {
    throw bad('This booking was paid from the passenger wallet');
  }
  return booking;
}

async function closeBookingQrs(bookingId) {
  const open = await prisma.payment.findMany({
    where: { purpose: ROUTE_QR_PURPOSE, referenceId: bookingId, status: 'PENDING' },
  });
  if (!open.length) return;
  await prisma.payment.updateMany({
    where: { id: { in: open.map((p) => p.id) }, status: 'PENDING' },
    data: { status: 'FAILED' },
  });
  if (razorpay) {
    const breaker = require('../lib/breaker');
    await Promise.all(
      open.filter((p) => p.razorpayQrId).map((p) => breaker.razorpay(() => razorpay.qrCode.close(p.razorpayQrId)).catch(() => {}))
    );
  }
}

function bookingDevUpi(booking, amount) {
  const params = new URLSearchParams({
    pa: 'pathmitra.dev@upi',
    pn: 'Path Mitra India',
    am: amount.toFixed(2),
    cu: 'INR',
    tn: `Seat ${booking.code}`,
  });
  return `upi://pay?${params.toString()}`;
}

function bookingQrResponse(booking, payment) {
  return {
    ...bookingPaymentStatus(booking),
    paymentId: payment.id,
    imageUrl: payment.qrImageUrl || null,
    upiString: payment.qrImageUrl ? null : bookingDevUpi(booking, payment.amount),
    expiresAt: payment.expiresAt,
    mock: !razorpay,
  };
}

/** Partner confirms cash collected after drop (commission dues already booked). */
async function confirmBookingCash(user, bookingId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const booking = await loadCollectBooking(bookingId, user.driver.id);
  if (booking.paymentStatus === 'RELEASED') return bookingPaymentStatus(booking);
  if (booking.paymentStatus !== 'PENDING') throw bad('Nothing to collect for this booking', 409);
  await closeBookingQrs(booking.id);
  const updated = await prisma.routeBooking.update({
    where: { id: booking.id },
    data: { paymentStatus: 'RELEASED' },
  });
  return bookingPaymentStatus(updated);
}

/** Single-use UPI QR for a completed cash/UPI route booking. */
async function createBookingCollectQr(user, bookingId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const booking = await loadCollectBooking(bookingId, user.driver.id);
  if (booking.paymentStatus === 'RELEASED') return { ...bookingPaymentStatus(booking), alreadyPaid: true };
  if (booking.paymentStatus !== 'PENDING') throw bad('Nothing to collect for this booking', 409);
  const amount = round2(booking.fare);
  if (amount < 1) throw bad('Nothing to collect for this booking');

  const reusable = await prisma.payment.findFirst({
    where: { purpose: ROUTE_QR_PURPOSE, referenceId: booking.id, status: 'PENDING', expiresAt: { gt: new Date(Date.now() + 60_000) } },
    orderBy: { createdAt: 'desc' },
  });
  if (reusable) return bookingQrResponse(booking, reusable);

  if (!razorpay && config.isProd) throw bad('UPI collection is not configured', 503);

  const expiresAt = new Date(Date.now() + ROUTE_QR_TTL_MIN * 60_000);
  const payment = await prisma.payment.create({
    data: {
      userId: booking.customer.userId,
      amount,
      purpose: ROUTE_QR_PURPOSE,
      referenceId: booking.id,
      status: 'PENDING',
      expiresAt,
    },
  });

  if (razorpay) {
    const breaker = require('../lib/breaker');
    const qr = await breaker.razorpay(() =>
      razorpay.qrCode.create({
        type: 'upi_qr',
        name: 'Path Mitra India',
        usage: 'single_use',
        fixed_amount: true,
        payment_amount: Math.round(amount * 100),
        description: `Seat ${booking.code}`,
        close_by: Math.floor(expiresAt.getTime() / 1000),
        notes: { bookingId: booking.id, paymentId: payment.id, purpose: ROUTE_QR_PURPOSE },
      })
    );
    const saved = await prisma.payment.update({
      where: { id: payment.id },
      data: { razorpayQrId: qr.id, qrImageUrl: qr.image_url },
    });
    return bookingQrResponse(booking, saved);
  }
  return bookingQrResponse(booking, payment);
}

async function getBookingPayment(user, bookingId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const booking = await loadCollectBooking(bookingId, user.driver.id);
  return bookingPaymentStatus(booking);
}

/**
 * Razorpay QR credited for a route booking — credit full fare to partner
 * (commission dues already booked at drop → net = earning).
 */
async function settleBookingQrPayment(payment, razorpayPaymentId) {
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: { status: 'SUCCESS', razorpayPaymentId },
    });
    if (claimed.count === 0) return { duplicate: true };

    const booking = await tx.routeBooking.findUnique({
      where: { id: payment.referenceId },
      include: { trip: { include: { driver: true } } },
    });
    if (!booking?.trip?.driver) return { ignored: true };

    const marked = await tx.routeBooking.updateMany({
      where: { id: booking.id, paymentStatus: 'PENDING' },
      data: { paymentStatus: 'RELEASED' },
    });
    if (marked.count === 0) return { ignored: true, reason: 'already_collected' };

    await walletTx(tx, booking.trip.driver.userId, round2(payment.amount), {
      type: 'RIDE_CREDIT',
      reference: `RBQ:${booking.id}`,
      notes: `UPI ₹${payment.amount} for route booking ${booking.code}`,
      driverId: booking.trip.driverId,
    });
    return { settled: true, bookingId: booking.id, code: booking.code, userId: payment.userId, amount: payment.amount };
  });

  if (result.settled) {
    notificationService
      .notifyUser(result.userId, 'Payment successful', `₹${result.amount} paid for booking ${result.code}. Thank you!`, {
        type: 'ROUTE',
        bookingId: result.bookingId,
      })
      .catch(() => {});
  }
  return result;
}

async function handleBookingQrCredited(payment, razorpayPaymentId) {
  return settleBookingQrPayment(payment, razorpayPaymentId);
}

async function simulateBookingPaid(user, bookingId) {
  if (razorpay || config.isProd) throw bad('Not available', 404);
  if (!user.driver) throw bad('Partner profile required', 403);
  await loadCollectBooking(bookingId, user.driver.id);
  const payment = await prisma.payment.findFirst({
    where: { purpose: ROUTE_QR_PURPOSE, referenceId: bookingId, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  if (!payment) throw bad('Show the QR first');
  await settleBookingQrPayment(payment, `pay_dev_${payment.id.slice(0, 8)}`);
  return getBookingPayment(user, bookingId);
}

async function refundTx(tx, booking, amount, note) {
  const customer = await tx.customer.findUnique({ where: { id: booking.customerId } });
  if (amount > 0 && customer) {
    await walletTx(tx, customer.userId, round2(amount), { type: 'REFUND', reference: `RBR:${booking.id}`, notes: note });
  }
}

// ---------- Notifications ----------

async function customerUserIds(bookings) {
  const ids = [...new Set(bookings.map((b) => b.customerId).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, userId: true } });
  return Object.fromEntries(rows.map((r) => [r.id, r.userId]));
}

async function notifyBookings(bookings, title, body, data = {}) {
  const map = await customerUserIds(bookings);
  await Promise.all(
    bookings
      .filter((b) => map[b.customerId])
      .map((b) => notificationService
        .notifyUser(map[b.customerId], title, typeof body === 'function' ? body(b) : body, { type: 'ROUTE_BOOKING', bookingId: b.id, ...data }, { channelId: 'rides' })
        .catch(() => {}))
  );
}

function notifyPartner(trip, title, body, data = {}) {
  if (!trip.driver?.userId) return;
  notificationService
    .notifyUser(trip.driver.userId, title, body, { type: 'ROUTE_TRIP', tripId: trip.id, ...data }, { channelId: 'rides' })
    .catch(() => {});
}

// ---------- Shapes ----------

const stopEta = (stop, delayMin) => stop.departedAt || stop.arrivedAt || new Date(stop.scheduledAt.getTime() + delayMin * 60000);

function publicStop(stop, delayMin) {
  return {
    seq: stop.seq,
    pointId: stop.pointId,
    name: stop.name,
    city: stop.city,
    lat: stop.lat,
    lng: stop.lng,
    offsetMin: stop.offsetMin,
    fareFromStart: stop.fareFromStart,
    scheduledAt: stop.scheduledAt,
    eta: stopEta(stop, delayMin),
    arrivedAt: stop.arrivedAt,
    departedAt: stop.departedAt,
  };
}

async function partnerRatings(driverIds) {
  const ids = [...new Set(driverIds)];
  if (!ids.length) return {};
  const out = {};
  await Promise.all(ids.map(async (id) => {
    const agg = await prisma.rating.aggregate({ where: { ride: { driverId: id } }, _avg: { score: true }, _count: true });
    const trips = await prisma.routeTrip.count({ where: { driverId: id, status: 'COMPLETED' } });
    out[id] = { rating: agg._avg.score ? Number(agg._avg.score.toFixed(1)) : null, ratingCount: agg._count, routeTrips: trips };
  }));
  return out;
}

// ---------- Pickup points ----------

async function listPoints({ q, city, lat, lng, limit = 50 } = {}) {
  const where = { isActive: true };
  if (city) where.city = { equals: String(city), mode: 'insensitive' };
  if (q) where.OR = [{ name: { contains: String(q), mode: 'insensitive' } }, { city: { contains: String(q), mode: 'insensitive' } }];
  let points = await prisma.pickupPoint.findMany({ where, orderBy: [{ city: 'asc' }, { name: 'asc' }], take: 500 });
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    points = points
      .map((p) => ({ ...p, distanceKm: Number(haversineKm(Number(lat), Number(lng), p.lat, p.lng).toFixed(1)) }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }
  return points.slice(0, Math.min(Number(limit) || 50, 200));
}

// ---------- Publishing ----------

async function resolveStops(input, s) {
  if (!Array.isArray(input) || input.length < 2) throw bad('Add at least a start and an end point');
  if (input.length > Number(s.maxStops)) throw bad(`A trip can have at most ${s.maxStops} stops`);
  const ids = input.map((x) => String(x.pointId || ''));
  if (new Set(ids).size !== ids.length) throw bad('Each pickup point can appear only once');
  const points = await prisma.pickupPoint.findMany({ where: { id: { in: ids }, isActive: true } });
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  const stops = input.map((x, seq) => {
    const p = byId[String(x.pointId)];
    if (!p) throw bad('Choose stops from the pickup point list');
    return { seq, point: p, offsetMin: seq === 0 ? 0 : Math.round(Number(x.offsetMin)), stretchFare: x.fare == null ? null : Math.round(Number(x.fare)) };
  });
  let fareFromStart = 0;
  const stretches = [];
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1];
    const cur = stops[i];
    const b = band(roadKm(prev.point, cur.point, s), s);
    if (!Number.isFinite(cur.offsetMin) || cur.offsetMin <= prev.offsetMin) {
      throw bad(`Set a later time for ${cur.point.name} than ${prev.point.name}`);
    }
    const minutes = cur.offsetMin - prev.offsetMin;
    if (b.km / (minutes / 60) > 100) throw bad(`${prev.point.name} → ${cur.point.name} needs at least ${Math.ceil((b.km / 100) * 60)} min`);
    const fare = cur.stretchFare ?? b.suggested;
    if (!Number.isFinite(fare) || fare < b.min || fare > b.max) {
      throw bad(`Fare for ${prev.point.name} → ${cur.point.name} must be between ₹${b.min} and ₹${b.max}`);
    }
    fareFromStart += fare;
    stretches.push({ ...b, fare });
    cur.fareFromStart = fareFromStart;
  }
  stops[0].fareFromStart = 0;
  return { stops, stretches };
}

/** Fare band per stretch so the partner app can show limits before publishing */
async function quote({ stops }) {
  const s = await settingsService.get('routeTrips');
  const ids = (stops || []).map((x) => String(x.pointId || ''));
  const points = await prisma.pickupPoint.findMany({ where: { id: { in: ids } } });
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  const list = ids.map((id) => byId[id]).filter(Boolean);
  const stretches = [];
  let offset = 0;
  for (let i = 1; i < list.length; i += 1) {
    const b = band(roadKm(list[i - 1], list[i], s), s);
    offset += b.suggestedMin;
    stretches.push({ from: list[i - 1].name, to: list[i].name, ...b, suggestedOffsetMin: offset });
  }
  return { stretches, total: stretches.reduce((n, x) => n + x.suggested, 0), settings: publicSettings(s) };
}

function publicSettings(s) {
  return {
    maxSeats: s.maxSeats,
    maxStops: s.maxStops,
    publishDaysAhead: s.publishDaysAhead,
    commissionPct: s.commissionPct,
    allowPrivateVehicles: s.allowPrivateVehicles,
    refundRules: s.refundRules,
    parcel: { base: s.parcelBase, perKg: s.parcelPerKg, perKm: s.parcelPerKm },
    maxAskMarkupPct: Number(s.maxAskMarkupPct) || 0.1,
    flexiblePinRadiusKm: Number(s.flexiblePinRadiusKm) || 3,
    flexiblePinCategories: Array.isArray(s.flexiblePinCategories) ? s.flexiblePinCategories : ['bike', 'auto', 'e-rick'],
    boardRadiusKm: Number(s.boardRadiusKm) || 8,
    approachNotifyKm: Number(s.approachNotifyKm) || 3,
    nearNowMaxMin: Number(s.nearNowMaxMin) || 30,
    standingFareFactor: Number(s.standingFareFactor) || 0.7,
    maxStanding: Number(s.maxStanding) || 20,
    requestTtlMin: Number(s.requestTtlMin) || 30,
  };
}

async function assertPartnerReady(user) {
  const driver = await prisma.driver.findUnique({ where: { id: user.driver?.id || '' } });
  if (!driver) throw bad('Partner profile required', 403);
  if (driver.kycStatus !== 'APPROVED') throw bad('Your KYC must be approved before you publish trips', 403);
  return driver;
}

async function assertVehicle(driver, vehicleId, seats, s) {
  const vehicle = await prisma.vehicle.findFirst({
    where: { id: String(vehicleId || ''), driverId: driver.id, isActive: true },
    include: { category: true },
  });
  if (!vehicle) throw bad('Choose one of your active vehicles');
  if (!s.allowPrivateVehicles && !vehicle.isCommercial) {
    throw bad('Route trips need a commercial (yellow plate) vehicle. Ask support to verify your permit.', 403);
  }
  const cap = Math.min(Number(s.maxSeats), SEAT_CAP_BY_CATEGORY[vehicle.category?.slug] || Number(s.maxSeats));
  if (!Number.isInteger(seats) || seats < 1 || seats > cap) throw bad(`Seats must be between 1 and ${cap} for this vehicle`);
  return vehicle;
}

async function overlaps(driverId, departAt, durationMin, excludeId = null) {
  const end = new Date(departAt.getTime() + durationMin * 60000);
  const trips = await prisma.routeTrip.findMany({
    where: {
      driverId,
      status: { in: ['SCHEDULED', 'RUNNING'] },
      departAt: { lt: end, gte: new Date(departAt.getTime() - 24 * 3600 * 1000) },
      ...(excludeId && { id: { not: excludeId } }),
    },
    include: { stops: { orderBy: { seq: 'desc' }, take: 1 } },
  });
  return trips.find((t) => new Date(t.departAt.getTime() + (t.stops[0]?.offsetMin || 0) * 60000) > departAt) || null;
}

async function createTrip({ driver, vehicle, departAt, seats, standing, stops, opts, scheduleId = null }) {
  const first = stops[0].point;
  const last = stops[stops.length - 1].point;
  const isBus = String(vehicle.category?.slug || '').toLowerCase() === 'bus';
  const standingTotal = isBus
    ? Math.max(0, Math.min(Number(opts.maxStanding) || 50, Math.round(Number(standing) || 0)))
    : 0;
  const data = {
    tripNumber: tripNumber(departAt),
    driverId: driver.id,
    vehicleId: vehicle.id,
    scheduleId,
    seatsTotal: seats,
    standingTotal,
    departAt,
    fromCity: first.city,
    toCity: last.city,
    acceptParcels: opts.acceptParcels !== false,
    parcelCapacityKg: Math.max(0, Math.min(200, Number(opts.parcelCapacityKg) || 20)),
    womenOnly: Boolean(opts.womenOnly),
    notes: opts.notes ? String(opts.notes).slice(0, 300) : null,
    stops: {
      create: stops.map((x) => ({
        seq: x.seq,
        pointId: x.point.id,
        name: x.point.name,
        city: x.point.city,
        lat: x.point.lat,
        lng: x.point.lng,
        offsetMin: x.offsetMin,
        fareFromStart: x.fareFromStart,
        scheduledAt: new Date(departAt.getTime() + x.offsetMin * 60000),
      })),
    },
  };
  return prisma.routeTrip.create({ data, include: { stops: { orderBy: { seq: 'asc' } } } });
}

async function publish(user, body = {}) {
  const s = await settingsService.get('routeTrips');
  const driver = await assertPartnerReady(user);
  const seats = Math.round(Number(body.seats));
  const vehicle = await assertVehicle(driver, body.vehicleId, seats, s);
  const isBus = String(vehicle.category?.slug || '').toLowerCase() === 'bus';
  const standing = isBus ? Math.max(0, Math.round(Number(body.standingTotal ?? body.standing) || 0)) : 0;
  if (isBus && standing > (Number(s.maxStanding) || 20)) {
    throw bad(`Standing capacity cannot exceed ${s.maxStanding} for bus`);
  }
  const departAt = new Date(body.departAt);
  if (Number.isNaN(departAt.getTime())) throw bad('Choose the departure date and time');
  if (departAt.getTime() < Date.now() + MIN_LEAD_MIN * 60000) throw bad(`Departure must be at least ${MIN_LEAD_MIN} minutes from now`);
  if (departAt.getTime() > Date.now() + Number(s.publishDaysAhead) * 86400000) throw bad(`You can publish up to ${s.publishDaysAhead} days ahead`);
  const { stops } = await resolveStops(body.stops, s);
  const duration = stops[stops.length - 1].offsetMin;
  const opts = {
    acceptParcels: body.acceptParcels,
    parcelCapacityKg: body.parcelCapacityKg,
    womenOnly: Boolean(body.womenOnly),
    notes: body.notes,
    maxStanding: s.maxStanding,
  };

  const days = Array.isArray(body.repeatDays) ? [...new Set(body.repeatDays.map(Number))].filter((d) => d >= 0 && d <= 6) : [];
  if (days.length) {
    const schedule = await prisma.routeSchedule.create({
      data: {
        driverId: driver.id,
        vehicleId: vehicle.id,
        departTime: hhmm(departAt),
        days,
        seatsTotal: seats,
        standingTotal: standing,
        stops: stops.map((x) => ({ pointId: x.point.id, offsetMin: x.offsetMin, fareFromStart: x.fareFromStart })),
        acceptParcels: opts.acceptParcels !== false,
        parcelCapacityKg: Math.max(0, Math.min(200, Number(opts.parcelCapacityKg) || 20)),
        womenOnly: Boolean(opts.womenOnly),
        notes: opts.notes ? String(opts.notes).slice(0, 300) : null,
        validUntil: body.repeatUntil ? new Date(body.repeatUntil) : null,
      },
    });
    const created = await materializeSchedule(schedule.id, { from: departAt });
    return { schedule, trips: created };
  }

  const clash = await overlaps(driver.id, departAt, duration);
  if (clash) throw bad(`This overlaps your trip ${clash.tripNumber}`, 409);
  const trip = await createTrip({ driver, vehicle, departAt, seats, standing, stops, opts });
  return { trip };
}

/** Create trips for the coming days from a repeating schedule (idempotent) */
async function materializeSchedule(scheduleId, { from = new Date() } = {}) {
  const schedule = await prisma.routeSchedule.findUnique({
    where: { id: scheduleId },
    include: { driver: true, vehicle: { include: { category: true } } },
  });
  if (!schedule?.isActive) return [];
  const s = await settingsService.get('routeTrips');
  if (schedule.driver.kycStatus !== 'APPROVED' || !schedule.vehicle.isActive) return [];
  if (!s.allowPrivateVehicles && !schedule.vehicle.isCommercial) return [];
  const ids = schedule.stops.map((x) => x.pointId);
  const points = await prisma.pickupPoint.findMany({ where: { id: { in: ids } } });
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  if (points.length !== ids.length) return [];
  const stops = schedule.stops.map((x, seq) => ({ seq, point: byId[x.pointId], offsetMin: x.offsetMin, fareFromStart: x.fareFromStart }));
  const [hh, mm] = schedule.departTime.split(':').map(Number);
  const duration = stops[stops.length - 1].offsetMin;
  const created = [];
  const start = istParts(from);
  for (let i = 0; i < Number(s.recurringDaysAhead); i += 1) {
    const day = istDate(start.y, start.m, start.d + i);
    const dow = istParts(day).dow;
    if (!schedule.days.includes(dow)) continue;
    const p = istParts(day);
    const departAt = istDate(p.y, p.m, p.d, hh, mm);
    if (departAt.getTime() < Date.now() + MIN_LEAD_MIN * 60000) continue;
    if (schedule.validUntil && departAt > schedule.validUntil) break;
    const exists = await prisma.routeTrip.findFirst({ where: { scheduleId, departAt } });
    if (exists) continue;
    if (await overlaps(schedule.driverId, departAt, duration)) continue;
    try {
      created.push(await createTrip({
        driver: schedule.driver,
        vehicle: schedule.vehicle,
        departAt,
        seats: schedule.seatsTotal,
        standing: schedule.standingTotal || 0,
        stops,
        opts: { ...schedule, maxStanding: s.maxStanding },
        scheduleId,
      }));
    } catch (e) {
      if (e.code !== 'P2002') throw e;
    }
  }
  return created;
}

async function materializeAll() {
  const schedules = await prisma.routeSchedule.findMany({ where: { isActive: true }, select: { id: true, validUntil: true } });
  let created = 0;
  for (const sc of schedules) {
    if (sc.validUntil && sc.validUntil < new Date()) {
      await prisma.routeSchedule.update({ where: { id: sc.id }, data: { isActive: false } });
      continue;
    }
    created += (await materializeSchedule(sc.id).catch((e) => (console.warn('[routeTrips] schedule', sc.id, e.message), []))).length;
  }
  return created;
}

async function stopSchedule(user, id) {
  const schedule = await prisma.routeSchedule.findFirst({ where: { id, driverId: user.driver?.id || '' } });
  if (!schedule) throw bad('Schedule not found', 404);
  return prisma.routeSchedule.update({ where: { id }, data: { isActive: false } });
}

// ---------- Partner views ----------

async function partnerTrips(user, { scope = 'upcoming' } = {}) {
  const driverId = user.driver?.id || '';
  const upcoming = scope !== 'past';
  const trips = await prisma.routeTrip.findMany({
    where: upcoming
      ? { driverId, status: { in: ['SCHEDULED', 'RUNNING'] } }
      : { driverId, status: { in: ['COMPLETED', 'CANCELLED'] } },
    orderBy: { departAt: upcoming ? 'asc' : 'desc' },
    take: 60,
    include: { stops: { orderBy: { seq: 'asc' } }, bookings: true, vehicle: { include: { category: true } } },
  });
  const schedules = upcoming
    ? await prisma.routeSchedule.findMany({ where: { driverId, isActive: true }, orderBy: { createdAt: 'desc' } })
    : [];
  return {
    trips: trips.map((t) => {
      const { seats } = legUsage(t);
      const open = t.bookings.filter((b) => OPEN_BOOKING.includes(b.status));
      return {
        id: t.id,
        tripNumber: t.tripNumber,
        status: t.status,
        departAt: t.departAt,
        seatsTotal: t.seatsTotal,
        standingTotal: t.standingTotal || 0,
        busiestLegSeats: seats.length ? Math.max(...seats) : 0,
        bookings: open.filter((b) => b.kind === 'SEAT' && b.status !== 'WAITLIST').length,
        parcels: open.filter((b) => b.kind === 'PARCEL').length,
        waitlist: open.filter((b) => b.status === 'WAITLIST').length,
        earningsHeld: round2(t.bookings.filter((b) => b.paymentStatus === 'HELD' && b.status !== 'WAITLIST').reduce((n, b) => n + b.fare * (1 - b.commissionPct / 100), 0)),
        scheduleId: t.scheduleId,
        delayMin: t.delayMin,
        vehicle: { model: t.vehicle.model, plateNumber: t.vehicle.plateNumber, category: t.vehicle.category?.name },
        stops: t.stops.map((x) => publicStop(x, t.delayMin)),
      };
    }),
    schedules,
  };
}

async function ownTrip(user, id, include = {}) {
  const trip = await prisma.routeTrip.findFirst({
    where: { id, driverId: user.driver?.id || '' },
    include: { stops: { orderBy: { seq: 'asc' } }, bookings: true, driver: true, ...include },
  });
  if (!trip) throw bad('Trip not found', 404);
  return trip;
}

/** Who boards and gets off at every stop */
async function manifest(user, id) {
  const trip = await ownTrip(user, id, { vehicle: { include: { category: true } } });
  const custIds = [...new Set(trip.bookings.map((b) => b.customerId).filter(Boolean))];
  const customers = await prisma.customer.findMany({ where: { id: { in: custIds } }, include: { user: { select: { name: true, phone: true } } } });
  const byId = Object.fromEntries(customers.map((c) => [c.id, c.user]));
  const safety = await rideSelfieService.safetyCfg();
  const tripSelfie = rideSelfieService.routeGate(trip, null, safety);
  const row = (b) => {
    const { passengerSelfieUrl: _u, ...safe } = b;
    return {
      id: safe.id,
      code: safe.code,
      kind: safe.kind,
      source: safe.source,
      accommodation: safe.accommodation || 'SEAT',
      seats: safe.seats,
      status: safe.status,
      fromSeq: safe.fromSeq,
      toSeq: safe.toSeq,
      name: safe.source === 'OFFLINE' ? 'Offline passenger' : byId[safe.customerId]?.name || 'Passenger',
      phone: safe.source === 'OFFLINE' ? null : byId[safe.customerId]?.phone || null,
      parcelDesc: safe.parcelDesc,
      parcelWeightKg: safe.parcelWeightKg,
      receiverName: safe.receiverName,
      receiverPhone: safe.receiverPhone,
      fare: safe.fare,
      commissionPct: safe.commissionPct,
      paymentMethod: safe.paymentMethod,
      paymentStatus: safe.paymentStatus,
      needsCollect: safe.status === 'COMPLETED' && isPostpaidPending(safe),
      selfie: rideSelfieService.routeGate(trip, b, safety),
    };
  };
  const live = trip.bookings.filter((b) => b.status !== 'CANCELLED');
  const usage = legUsage(trip);
  return {
    id: trip.id,
    tripNumber: trip.tripNumber,
    status: trip.status,
    departAt: trip.departAt,
    seatsTotal: trip.seatsTotal,
    standingTotal: trip.standingTotal || 0,
    delayMin: trip.delayMin,
    acceptParcels: trip.acceptParcels,
    parcelCapacityKg: trip.parcelCapacityKg,
    vehicle: {
      model: trip.vehicle.model,
      plateNumber: trip.vehicle.plateNumber,
      category: trip.vehicle.category?.name,
      categorySlug: trip.vehicle.category?.slug,
    },
    selfie: tripSelfie,
    stops: trip.stops.map((x, i) => ({
      ...publicStop(x, trip.delayMin),
      boarding: live.filter((b) => b.fromSeq === x.seq && b.status !== 'WAITLIST').map(row),
      dropping: live.filter((b) => b.toSeq === x.seq && b.status !== 'WAITLIST').map(row),
      seatsOnboardAfter: i < usage.seats.length ? usage.seats[i] : 0,
      standingOnboardAfter: i < usage.standing.length ? usage.standing[i] : 0,
    })),
    waitlist: live.filter((b) => b.status === 'WAITLIST').map(row),
  };
}

// ---------- Search & booking (passenger) ----------

async function search(user, q = {}) {
  const s = await settingsService.get('routeTrips');
  const from = { lat: Number(q.fromLat), lng: Number(q.fromLng) };
  const to = { lat: Number(q.toLat), lng: Number(q.toLng) };
  if (![from.lat, from.lng, to.lat, to.lng].every(Number.isFinite)) throw bad('Pickup and drop locations are required');
  const seats = Math.max(1, Math.min(MAX_SEATS_PER_BOOKING, Math.round(Number(q.seats) || 1)));
  const kind = q.kind === 'PARCEL' ? 'PARCEL' : 'SEAT';
  const weight = Number(q.weightKg) || 1;
  const radius = Number(s.boardRadiusKm) || 8;
  const { start, end } = istDayRange(q.date);
  // Every search for the same day reads the same trips — cache them briefly and filter per passenger.
  // Seat counts may be a few seconds old here; book() re-checks them under the trip lock.
  const dayTrips = await cache.wrap(`rt:day:${start.toISOString()}`, config.cache.searchTtlSec, () =>
    prisma.routeTrip.findMany({
      where: {
        status: { in: ['SCHEDULED', 'RUNNING'] },
        departAt: { gte: new Date(start.getTime() - 24 * 3600 * 1000), lt: end },
      },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED', 'WAITLIST'] } } },
        driver: { include: { user: { select: { name: true } } } },
        vehicle: { include: { category: true } },
      },
      take: 300,
    })
  );
  const trips = user.driver ? dayTrips.filter((t) => t.driverId !== user.driver.id) : dayTrips;
  const ratings = await partnerRatings(trips.map((t) => t.driverId));
  const now = Date.now();
  const results = [];
  const passengerGender = user.customer?.gender || 'UNSPECIFIED';
  for (const t of trips) {
    // Women-only trips only appear for passengers who declared FEMALE
    if (t.womenOnly && passengerGender !== 'FEMALE') continue;
    let best = null;
    for (const a of t.stops) {
      if (a.departedAt) continue;
      const walkA = haversineKm(from.lat, from.lng, a.lat, a.lng);
      if (walkA > radius) continue;
      for (const b of t.stops) {
        if (b.seq <= a.seq) continue;
        const walkB = haversineKm(to.lat, to.lng, b.lat, b.lng);
        if (walkB > radius) continue;
        if (!best || walkA + walkB < best.cost) best = { a, b, walkA, walkB, cost: walkA + walkB };
      }
    }
    if (!best) continue;
    const boardAt = stopEta(best.a, t.delayMin);
    if (boardAt < start || boardAt >= end || boardAt.getTime() < now + 5 * 60000) continue;
    if (kind === 'PARCEL' && !t.acceptParcels) continue;
    const avail = availability(t, best.a.seq, best.b.seq);
    const stretchFare = best.b.fareFromStart - best.a.fareFromStart;
    const stretchKm = roadKm(best.a, best.b, s);
    results.push({
      tripId: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin: t.delayMin,
      womenOnly: t.womenOnly,
      acceptParcels: t.acceptParcels,
      from: publicStop(best.a, t.delayMin),
      to: publicStop(best.b, t.delayMin),
      walkToStopKm: Number(best.walkA.toFixed(1)),
      walkFromStopKm: Number(best.walkB.toFixed(1)),
      durationMin: best.b.offsetMin - best.a.offsetMin,
      farePerSeat: stretchFare,
      fareStandingPerSpot: Math.round(stretchFare * (Number(s.standingFareFactor) || 0.7)),
      fare: kind === 'PARCEL' ? parcelFare(stretchKm, weight, s) : stretchFare * seats,
      seatsTotal: t.seatsTotal,
      standingTotal: t.standingTotal || 0,
      isBus: isBusTrip(t),
      ...avail,
      route: { from: t.stops[0].name, to: t.stops[t.stops.length - 1].name, stops: t.stops.length },
      partner: { name: t.driver.user?.name || 'Partner', ...ratings[t.driverId] },
      vehicle: { model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name, color: t.vehicle.color, category: t.vehicle.category?.name },
    });
  }
  return results.sort((x, y) => new Date(x.from.eta) - new Date(y.from.eta)).slice(0, 40);
}

async function tripForPassenger(user, id, { from, to, kind, weightKg } = {}) {
  const s = await settingsService.get('routeTrips');
  const t = await prisma.routeTrip.findUnique({
    where: { id },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED', 'WAITLIST'] } } },
      driver: { include: { user: { select: { name: true } } } },
      vehicle: { include: { category: true } },
    },
  });
  if (!t || t.status === 'CANCELLED') throw bad('This trip is no longer available', 404);
  const a = Number.isInteger(Number(from)) ? Number(from) : 0;
  const b = Number.isInteger(Number(to)) ? Number(to) : t.stops.length - 1;
  const A = t.stops[a];
  const B = t.stops[b];
  const ratings = await partnerRatings([t.driverId]);
  const segment = A && B && b > a
    ? {
        fromSeq: a,
        toSeq: b,
        farePerSeat: B.fareFromStart - A.fareFromStart,
        parcelFare: parcelFare(roadKm(A, B, s), weightKg || 1, s),
        ...availability(t, a, b),
        boardable: !A.departedAt && stopEta(A, t.delayMin).getTime() > Date.now() - 5 * 60000,
      }
    : null;
  return {
    id: t.id,
    tripNumber: t.tripNumber,
    status: t.status,
    delayMin: t.delayMin,
    womenOnly: t.womenOnly,
    acceptParcels: t.acceptParcels,
    notes: t.notes,
    seatsTotal: t.seatsTotal,
    standingTotal: t.standingTotal || 0,
    standingFareFactor: Number(s.standingFareFactor) || 0.7,
    isBus: isBusTrip(t),
    stops: t.stops.map((x) => publicStop(x, t.delayMin)),
    segment,
    kind: kind === 'PARCEL' ? 'PARCEL' : 'SEAT',
    partner: { name: t.driver.user?.name || 'Partner', ...ratings[t.driverId] },
    vehicle: { model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name, color: t.vehicle.color, category: t.vehicle.category?.name },
    refundRules: s.refundRules,
  };
}

async function book(user, tripId, body = {}) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const s = await settingsService.get('routeTrips');
  const kind = body.kind === 'PARCEL' ? 'PARCEL' : 'SEAT';
  /**
   * SHARED — pay per seat (or standing spot) for `seats` (party size).
   * WHOLE_VEHICLE — pay for all seats on the stretch (private charter fare) but only
   * occupy `seats` (party size). Empty seats stay free for the partner to fill
   * (app / offline) so multi-city trips keep filling empty seats.
   * STANDING accommodation — bus only; fare = seated × standingFareFactor; no waitlist.
   */
  const bookingMode =
    kind === 'SEAT' && String(body.bookingMode || body.mode || '').toUpperCase() === 'WHOLE_VEHICLE'
      ? 'WHOLE_VEHICLE'
      : 'SHARED';
  const fromSeq = Math.round(Number(body.fromSeq));
  const toSeq = Math.round(Number(body.toSeq));
  const seats = kind === 'PARCEL' ? 0 : Math.round(Number(body.seats) || 1);
  if (kind === 'SEAT' && (seats < 1 || seats > MAX_SEATS_PER_BOOKING)) throw bad(`Book between 1 and ${MAX_SEATS_PER_BOOKING} seats`);
  const parcel = body.parcel || {};
  if (kind === 'PARCEL') {
    if (!String(parcel.desc || '').trim()) throw bad('Describe what you are sending');
    if (!(Number(parcel.weightKg) > 0) || Number(parcel.weightKg) > 50) throw bad('Parcel weight must be between 0.1 and 50 kg');
    if (!String(parcel.receiverName || '').trim()) throw bad('Enter the receiver’s name');
    if (!/^[6-9]\d{9}$/.test(String(parcel.receiverPhone || '').replace(/\D/g, '').slice(-10))) throw bad('Enter the receiver’s 10-digit mobile');
  }

  const result = await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, tripId);
    if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('This trip is no longer taking bookings', 409);
    if (trip.driver.userId === user.id) throw bad('You cannot book your own trip');
    const A = trip.stops[fromSeq];
    const B = trip.stops[toSeq];
    if (!A || !B || toSeq <= fromSeq) throw bad('Choose where you board and where you get off');
    if (A.departedAt || stopEta(A, trip.delayMin).getTime() < Date.now() - 5 * 60000) throw bad('This trip has already left that stop', 409);
    if (!canBookBoardStop(trip, A)) {
      throw bad(
        A.departedAt
          ? 'This bus has already left this stop — boarding here is closed'
          : 'This bus is already at this stop — new bookings are closed here',
        409
      );
    }
    if (kind === 'PARCEL' && !trip.acceptParcels) throw bad('This trip does not carry parcels');
    if (trip.womenOnly && user.customer?.gender !== 'FEMALE') {
      throw bad('This trip is women-only. Set your gender to Female in Profile to book.', 403);
    }
    const accommodation = kind === 'SEAT'
      ? resolveAccommodation(trip, body.accommodation || (body.withoutSeat ? 'STANDING' : 'SEAT'))
      : 'SEAT';
    if (accommodation === 'STANDING' && bookingMode === 'WHOLE_VEHICLE') {
      throw bad('Whole-vehicle booking is for seats only', 400);
    }
    if (kind === 'SEAT') {
      const dup = trip.bookings.find((b) => b.customerId === user.customer.id && b.kind === 'SEAT' && OPEN_BOOKING.includes(b.status));
      if (dup) throw bad(`You already have booking ${dup.code} on this trip`, 409);
    }

    const avail = availability(trip, fromSeq, toSeq);
    let status = 'CONFIRMED';
    if (kind === 'SEAT' && accommodation === 'STANDING') {
      if (avail.standingLeft < seats) {
        throw bad(
          avail.standingLeft
            ? `Only ${avail.standingLeft} spot(s) left without a seat on this stretch`
            : 'No space without a seat on this stretch',
          409
        );
      }
    } else if (kind === 'SEAT' && avail.seatsLeft < seats) {
      if (!body.joinWaitlist) throw bad(avail.seatsLeft ? `Only ${avail.seatsLeft} seat(s) left on this stretch` : 'This stretch is full. You can join the waitlist.', 409);
      status = 'WAITLIST';
    }
    if (kind === 'PARCEL' && avail.parcelKgLeft < Number(parcel.weightKg)) {
      throw bad(`Only ${avail.parcelKgLeft} kg parcel space left on this stretch`, 409);
    }

    const seatFare = B.fareFromStart - A.fareFromStart;
    const standingFactor = Number(s.standingFareFactor) || 0.7;
    let fare;
    if (kind === 'PARCEL') {
      fare = parcelFare(roadKm(A, B, s), parcel.weightKg, s);
    } else if (bookingMode === 'WHOLE_VEHICLE') {
      // Pay for the full vehicle on this stretch; inventory only holds the party size
      const billableSeats = Math.max(seats, avail.seatsLeft, trip.seatsTotal || seats);
      fare = seatFare * billableSeats;
    } else if (accommodation === 'STANDING') {
      fare = Math.round(seatFare * seats * standingFactor);
    } else {
      fare = seatFare * seats;
    }
    let code = randomCode(6);
    while (await tx.routeBooking.findUnique({ where: { code } })) code = randomCode(6);

    // Same pay options as corridor / city rides: wallet hold, or cash/UPI on the trip
    const pay = String(body.paymentMethod || 'WALLET').toUpperCase();
    if (!['WALLET', 'CASH', 'UPI'].includes(pay)) throw bad('Choose Wallet, Cash or UPI');
    const walletPay = pay === 'WALLET';

    const booking = await tx.routeBooking.create({
      data: {
        code,
        tripId: trip.id,
        customerId: user.customer.id,
        kind,
        source: 'APP',
        bookingMode,
        accommodation,
        fromSeq,
        toSeq,
        seats,
        fare,
        commissionPct: Number(s.commissionPct) || 0,
        status,
        boardingOtp: otp4(),
        ...(kind === 'PARCEL' && {
          parcelDesc: String(parcel.desc).trim().slice(0, 120),
          parcelWeightKg: Number(parcel.weightKg),
          receiverName: String(parcel.receiverName).trim().slice(0, 60),
          receiverPhone: String(parcel.receiverPhone).replace(/\D/g, '').slice(-10),
          receiverCode: otp4(),
        }),
        paymentMethod: pay,
        paymentStatus: walletPay ? 'HELD' : 'PENDING',
      },
    });
    if (walletPay) {
      await walletTx(tx, user.id, -fare, {
        type: 'RIDE_DEBIT',
        reference: `RB:${booking.id}`,
        notes:
          bookingMode === 'WHOLE_VEHICLE'
            ? `Route trip ${trip.tripNumber} · whole vehicle · ${A.name} → ${B.name}`
            : accommodation === 'STANDING'
              ? `Route trip ${trip.tripNumber} · without seat · ${A.name} → ${B.name}`
              : `Route trip ${trip.tripNumber} · ${A.name} → ${B.name}`,
      });
    }
    return { booking, trip, A, B, bookingMode, seats, accommodation };
  });

  const { booking, trip, A, B, bookingMode: mode, seats: partySeats, accommodation: acc } = result;
  if (booking.status === 'CONFIRMED') {
    notifyPartner(
      trip,
      kind === 'PARCEL'
        ? 'New parcel booking'
        : mode === 'WHOLE_VEHICLE'
          ? 'Whole-vehicle booking'
          : acc === 'STANDING'
            ? 'Standing booking'
            : 'New seat booking',
      kind === 'PARCEL'
        ? `${booking.parcelWeightKg} kg parcel ${A.name} → ${B.name}`
        : mode === 'WHOLE_VEHICLE'
          ? `Whole vehicle (${partySeats} travelling) ${A.name} → ${B.name} · empty seats still fillable`
          : acc === 'STANDING'
            ? `${partySeats} without seat ${A.name} → ${B.name}`
            : `${partySeats} seat(s) ${A.name} → ${B.name}`,
      { bookingId: booking.id }
    );
  }
  return bookingView(booking.id, user);
}

function refundFor(booking, boardAt, rules) {
  if (booking.status === 'WAITLIST') return { refund: booking.fare, pct: 100, fee: 0, label: 'Waitlisted bookings get a full refund' };
  const hours = (new Date(boardAt).getTime() - Date.now()) / 3600000;
  const rule = (Array.isArray(rules) ? rules : [])
    .slice()
    .sort((a, b) => b.minHours - a.minHours)
    .find((r) => hours >= Number(r.minHours));
  if (!rule) return { refund: 0, pct: 0, fee: 0, label: 'No refund this close to departure' };
  const refund = Math.max(0, round2((booking.fare * Number(rule.refundPct)) / 100 - Number(rule.fee || 0)));
  return {
    refund,
    pct: Number(rule.refundPct),
    fee: Number(rule.fee || 0),
    label: `${rule.refundPct}% refund${rule.fee ? ` minus ₹${rule.fee} fee` : ''} (more than ${rule.minHours} h before boarding)`,
  };
}

async function ownBooking(user, id) {
  const booking = await prisma.routeBooking.findFirst({ where: { id, customerId: user.customer?.id || '' } });
  if (!booking) throw bad('Booking not found', 404);
  return booking;
}

async function cancelPreview(user, id) {
  const s = await settingsService.get('routeTrips');
  const booking = await ownBooking(user, id);
  const stop = await prisma.routeTripStop.findFirst({ where: { tripId: booking.tripId, seq: booking.fromSeq } });
  const trip = await prisma.routeTrip.findUnique({ where: { id: booking.tripId }, select: { delayMin: true } });
  return { fare: booking.fare, ...refundFor(booking, stopEta(stop, 0), s.refundRules), boardAt: stopEta(stop, trip.delayMin) };
}

async function cancelBooking(user, id, { reason } = {}) {
  const s = await settingsService.get('routeTrips');
  const mine = await ownBooking(user, id);
  const out = await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, mine.tripId);
    const booking = trip.bookings.find((b) => b.id === mine.id);
    if (!['CONFIRMED', 'WAITLIST'].includes(booking.status)) throw bad('This booking can no longer be cancelled', 409);
    const stop = trip.stops[booking.fromSeq];
    if (stop.departedAt) throw bad('The trip has already left your stop', 409);
    const postpaidPending = booking.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(booking.paymentMethod);
    const r = postpaidPending
      ? { refund: 0, pct: 0, fee: 0, label: 'No wallet charge — cash/UPI was never collected' }
      : refundFor(booking, stop.scheduledAt, s.refundRules);
    await tx.routeBooking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: 'CUSTOMER',
        cancelReason: reason ? String(reason).slice(0, 200) : null,
        refundAmt: r.refund,
        ...(postpaidPending && { paymentStatus: 'CANCELLED' }),
      },
    });
    if (!postpaidPending) {
      await refundTx(tx, booking, r.refund, `Refund · ${trip.tripNumber} · ${booking.code}`);
    }
    // The cancellation fee stays with the platform; the non-refunded share goes to the partner
    const partnerShare = postpaidPending ? 0 : round2((booking.fare * (100 - r.pct)) / 100);
    if (partnerShare > 0) {
      await releaseTx(tx, trip, booking, partnerShare);
    } else if (!postpaidPending) {
      await tx.routeBooking.update({ where: { id: booking.id }, data: { paymentStatus: 'REFUNDED' } });
    }
    const promoted = booking.status === 'CONFIRMED' ? await promoteWaitlistTx(tx, trip.id) : [];
    return { r, trip, booking, promoted };
  });
  if (out.booking.status === 'CONFIRMED') {
    notifyPartner(out.trip, 'Booking cancelled', `${out.booking.code} cancelled by the passenger`, { bookingId: out.booking.id });
  }
  notifyPromoted(out.promoted);
  return { refund: out.r.refund, label: out.r.label };
}

/** Confirm waitlisted bookings that now fit, oldest first. Must run inside a trip-locked tx. */
async function promoteWaitlistTx(tx, tripId) {
  const trip = await tx.routeTrip.findUnique({ where: { id: tripId }, include: { stops: { orderBy: { seq: 'asc' } }, bookings: true } });
  const waiting = trip.bookings.filter((b) => b.status === 'WAITLIST').sort((a, b) => a.createdAt - b.createdAt);
  const promoted = [];
  for (const w of waiting) {
    if (trip.stops[w.fromSeq]?.departedAt) continue;
    if (availability(trip, w.fromSeq, w.toSeq).seatsLeft >= w.seats) {
      await tx.routeBooking.update({ where: { id: w.id }, data: { status: 'CONFIRMED' } });
      w.status = 'CONFIRMED';
      promoted.push({ ...w, tripNumber: trip.tripNumber });
    }
  }
  return promoted;
}

function notifyPromoted(list) {
  if (!list?.length) return;
  notifyBookings(list, 'Booking confirmed', (b) => `Your waitlisted booking ${b.code} on ${b.tripNumber} is now confirmed.`).catch(() => {});
}

async function bookingView(id, user) {
  const booking = await prisma.routeBooking.findFirst({ where: { id, ...(user && { customerId: user.customer?.id || '' }) } });
  if (!booking) throw bad('Booking not found', 404);
  const t = await prisma.routeTrip.findUnique({
    where: { id: booking.tripId },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      driver: { include: { user: { select: { name: true, phone: true } } } },
      vehicle: { include: { category: true } },
      bookings: { where: { status: 'WAITLIST' }, select: { id: true, createdAt: true } },
    },
  });
  const A = t.stops[booking.fromSeq];
  const B = t.stops[booking.toSeq];
  const next = t.stops.find((x) => !x.departedAt && !(x.seq === t.stops.length - 1 && x.arrivedAt));
  let nextStopEtaMin = null;
  if (t.status === 'RUNNING' && next && t.currentLat != null) {
    nextStopEtaMin = Math.max(1, Math.round((roadKm({ lat: t.currentLat, lng: t.currentLng }, next, { roadFactor: 1.25 }) / AVG_HIGHWAY_KMH) * 60));
  }
  const showContact = ['CONFIRMED', 'BOARDED'].includes(booking.status) && ['SCHEDULED', 'RUNNING'].includes(t.status);
  const waitlistPosition = booking.status === 'WAITLIST'
    ? t.bookings.sort((a, b) => a.createdAt - b.createdAt).findIndex((w) => w.id === booking.id) + 1
    : null;
  const safety = await rideSelfieService.safetyCfg();
  const { passengerSelfieUrl: _ps, ...safeBooking } = booking;
  return {
    ...safeBooking,
    boardingOtp: ['CONFIRMED', 'BOARDED'].includes(booking.status) ? booking.boardingOtp : null,
    waitlistPosition,
    selfie: rideSelfieService.routeGate(t, booking, safety),
    trip: {
      id: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin: t.delayMin,
      departAt: t.departAt,
      womenOnly: t.womenOnly,
      stops: t.stops.map((x) => publicStop(x, t.delayMin)),
      location: t.status === 'RUNNING' && t.currentLat != null ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt } : null,
      nextStop: next ? { seq: next.seq, name: next.name, etaMin: nextStopEtaMin } : null,
    },
    from: publicStop(A, t.delayMin),
    to: publicStop(B, t.delayMin),
    partner: { name: t.driver.user?.name || 'Partner', phone: showContact ? t.driver.user?.phone : null },
    vehicle: {
      model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name,
      color: t.vehicle.color,
      plateNumber: showContact ? t.vehicle.plateNumber : null,
      category: t.vehicle.category?.name,
      categorySlug: t.vehicle.category?.slug,
    },
  };
}

async function myBookings(user) {
  const rows = await prisma.routeBooking.findMany({
    // APP = direct book · CORRIDOR = seat ask / invite accept (partner offline stays off this list)
    where: {
      customerId: user.customer?.id || '',
      source: { in: ['APP', 'CORRIDOR'] },
    },
    orderBy: { createdAt: 'desc' },
    take: 60,
    include: { trip: { include: { stops: { orderBy: { seq: 'asc' } } } } },
  });
  return rows.map((b) => ({
    id: b.id,
    code: b.code,
    kind: b.kind,
    seats: b.seats,
    fare: b.fare,
    status: b.status,
    source: b.source,
    refundAmt: b.refundAmt,
    createdAt: b.createdAt,
    tripNumber: b.trip.tripNumber,
    tripStatus: b.trip.status,
    from: publicStop(b.trip.stops[b.fromSeq], b.trip.delayMin),
    to: publicStop(b.trip.stops[b.toSeq], b.trip.delayMin),
  }));
}

// ---------- Running the trip (partner) ----------

async function start(user, id) {
  const trip = await ownTrip(user, id, { vehicle: { include: { category: true } } });
  if (trip.status !== 'SCHEDULED') throw bad('This trip has already started or ended', 409);
  if (trip.departAt.getTime() - Date.now() > 60 * 60000) throw bad('You can start the trip up to 1 hour before departure');
  const running = await prisma.routeTrip.findFirst({ where: { driverId: trip.driverId, status: 'RUNNING', id: { not: trip.id } } });
  if (running) throw bad(`Finish trip ${running.tripNumber} first`, 409);
  await rideSelfieService.assertRouteTripCanStart(trip);
  await prisma.$transaction([
    prisma.routeTrip.update({ where: { id }, data: { status: 'RUNNING', startedAt: new Date() } }),
    prisma.routeTripStop.update({ where: { tripId_seq: { tripId: id, seq: 0 } }, data: { arrivedAt: new Date() } }),
  ]);
  notifyBookings(
    trip.bookings.filter((b) => b.status === 'CONFIRMED'),
    'Your route trip has started',
    (b) => `Trip ${trip.tripNumber} is on the way. Be at ${trip.stops[b.fromSeq].name} on time.`
  ).catch(() => {});
  return manifest(user, id);
}

function nextStop(trip) {
  return trip.stops.find((x) => !x.arrivedAt || (!x.departedAt && x.seq < trip.stops.length - 1));
}

async function arrive(user, id, seq) {
  const trip = await ownTrip(user, id);
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409);
  const stop = trip.stops[Number(seq)];
  if (!stop) throw bad('Stop not found', 404);
  const expected = nextStop(trip);
  if (stop.arrivedAt) throw bad('Already marked arrived here', 409);
  if (!expected || expected.seq !== stop.seq) throw bad(`Depart ${expected?.name || 'the previous stop'} first`, 409);
  const now = new Date();
  const delayMin = Math.max(0, Math.round((now - stop.scheduledAt) / 60000));
  const out = await prisma.$transaction(async (tx) => {
    const locked = await lockTrip(tx, id);
    await tx.routeTripStop.update({ where: { id: stop.id }, data: { arrivedAt: now } });
    await tx.routeTrip.update({ where: { id }, data: { delayMin } });
    const dropping = locked.bookings.filter((b) => b.toSeq === stop.seq && b.status === 'BOARDED' && b.kind === 'SEAT');
    for (const b of dropping) {
      await tx.routeBooking.update({ where: { id: b.id }, data: { status: 'COMPLETED', completedAt: now } });
      await settleCompletedBooking(tx, locked, b);
    }
    return dropping;
  });
  notifyBookings(out.filter((b) => b.customerId), 'You have arrived', (b) => `Thanks for travelling with Path Mitra. Booking ${b.code} is complete.`).catch(() => {});
  return manifest(user, id);
}

async function depart(user, id, seq) {
  const trip = await ownTrip(user, id);
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409);
  const stop = trip.stops[Number(seq)];
  if (!stop) throw bad('Stop not found', 404);
  if (!stop.arrivedAt) throw bad('Mark arrived at this stop first', 409);
  if (stop.departedAt) throw bad('Already departed this stop', 409);
  if (stop.seq === trip.stops.length - 1) throw bad('This is the last stop. Finish the trip instead.', 409);
  const now = new Date();
  const delayMin = Math.max(0, Math.round((now - stop.scheduledAt) / 60000));
  const out = await prisma.$transaction(async (tx) => {
    const locked = await lockTrip(tx, id);
    await tx.routeTripStop.update({ where: { id: stop.id }, data: { departedAt: now } });
    const noShows = locked.bookings.filter((b) => b.fromSeq === stop.seq && b.status === 'CONFIRMED');
    for (const b of noShows) {
      const postpaidPending = isPostpaidPending(b);
      await tx.routeBooking.update({
        where: { id: b.id },
        data: { status: 'NO_SHOW', ...(postpaidPending && { paymentStatus: 'CANCELLED' }) },
      });
      // Wallet-held no-shows settle; unpaid cash/UPI never collected — no commission
      if (!postpaidPending) await releaseTx(tx, locked, b);
    }
    const expired = locked.bookings.filter((b) => b.fromSeq === stop.seq && b.status === 'WAITLIST');
    for (const b of expired) {
      const postpaidPending = isPostpaidPending(b);
      await tx.routeBooking.update({
        where: { id: b.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          cancelledBy: 'SYSTEM',
          cancelReason: 'Waitlist not confirmed',
          refundAmt: postpaidPending ? null : b.fare,
          paymentStatus: postpaidPending ? 'CANCELLED' : 'REFUNDED',
        },
      });
      if (!postpaidPending) await refundTx(tx, b, b.fare, `Waitlist refund · ${locked.tripNumber} · ${b.code}`);
    }
    const shouldNotify = delayMin >= 15 && delayMin - locked.delayNotifiedMin >= 10;
    await tx.routeTrip.update({ where: { id }, data: { delayMin, ...(shouldNotify && { delayNotifiedMin: delayMin }) } });
    const downstream = shouldNotify
      ? locked.bookings.filter((b) => b.fromSeq > stop.seq && ['CONFIRMED', 'WAITLIST'].includes(b.status))
      : [];
    return { noShows, expired, downstream, tripNumber: locked.tripNumber, stops: locked.stops };
  });
  notifyBookings(out.expired, 'Waitlist not confirmed', (b) => `No seat freed up on ${out.tripNumber}. ₹${b.fare} refunded to your wallet.`).catch(() => {});
  notifyBookings(out.downstream, 'Your ride is running late', (b) => `Trip ${out.tripNumber} is about ${delayMin} min late. New time at ${out.stops[b.fromSeq].name}: ${hhmm(new Date(out.stops[b.fromSeq].scheduledAt.getTime() + delayMin * 60000))}.`).catch(() => {});
  return manifest(user, id);
}

async function board(user, id, { otp, bookingId }) {
  const trip = await ownTrip(user, id, { vehicle: { include: { category: true } } });
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409);
  const code = String(otp || '').trim();
  const booking = trip.bookings.find((b) => b.status === 'CONFIRMED' && (bookingId ? b.id === bookingId : true) && b.boardingOtp === code);
  if (!booking) throw bad('Code does not match any waiting booking', 404);
  const stop = trip.stops[booking.fromSeq];
  if (!stop.arrivedAt) throw bad(`This passenger boards at ${stop.name}`, 409);
  await rideSelfieService.assertRouteBookingCanBoard(trip, booking);
  await prisma.routeBooking.update({ where: { id: booking.id }, data: { status: 'BOARDED', boardedAt: new Date() } });
  return manifest(user, id);
}

async function deliverParcel(user, id, bookingId, { receiverCode }) {
  const trip = await ownTrip(user, id);
  const booking = trip.bookings.find((b) => b.id === bookingId && b.kind === 'PARCEL');
  if (!booking) throw bad('Parcel not found', 404);
  if (booking.status !== 'BOARDED') throw bad('Pick up the parcel first', 409);
  if (!trip.stops[booking.toSeq].arrivedAt) throw bad(`Deliver at ${trip.stops[booking.toSeq].name}`, 409);
  if (String(receiverCode || '').trim() !== booking.receiverCode) throw bad('Receiver code does not match');
  await prisma.$transaction(async (tx) => {
    const locked = await lockTrip(tx, id);
    await tx.routeBooking.update({ where: { id: booking.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
    await settleCompletedBooking(tx, locked, booking);
  });
  notifyBookings([booking], 'Parcel delivered', `Your parcel ${booking.code} was delivered to ${booking.receiverName}.`).catch(() => {});
  return manifest(user, id);
}

/** Seats / standing spots the partner filled at the roadside — keeps the app from overbooking */
async function addOffline(user, id, body = {}) {
  const a = Math.round(Number(body.fromSeq));
  const b = Math.round(Number(body.toSeq));
  const n = Math.round(Number(body.seats) || 1);
  if (n < 1 || n > MAX_SEATS_PER_BOOKING) throw bad(`Add between 1 and ${MAX_SEATS_PER_BOOKING}`);
  await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, id);
    if (trip.driver.userId !== user.id) throw bad('Trip not found', 404);
    if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('This trip has ended', 409);
    if (!trip.stops[a] || !trip.stops[b] || b <= a) throw bad('Choose the stretch');
    const accommodation = resolveAccommodation(
      trip,
      body.accommodation || (body.withoutSeat ? 'STANDING' : 'SEAT')
    );
    const avail = availability(trip, a, b);
    if (accommodation === 'STANDING') {
      if (avail.standingLeft < n) throw bad('Not enough standing space on that stretch', 409);
    } else if (avail.seatsLeft < n) {
      throw bad('Not enough free seats on that stretch', 409);
    }
    const s = await settingsService.get('routeTrips');
    const seatFare = trip.stops[b].fareFromStart - trip.stops[a].fareFromStart;
    const fare = accommodation === 'STANDING'
      ? Math.round(seatFare * n * (Number(s.standingFareFactor) || 0.7))
      : seatFare * n;
    let code = randomCode(6);
    while (await tx.routeBooking.findUnique({ where: { code } })) code = randomCode(6);
    await tx.routeBooking.create({
      data: {
        code,
        tripId: id,
        kind: 'SEAT',
        source: 'OFFLINE',
        accommodation,
        fromSeq: a,
        toSeq: b,
        seats: n,
        fare,
        status: trip.stops[a].arrivedAt ? 'BOARDED' : 'CONFIRMED',
        boardedAt: trip.stops[a].arrivedAt ? new Date() : null,
        paymentMethod: 'CASH',
        paymentStatus: 'OFFLINE',
      },
    });
  });
  return manifest(user, id);
}

/**
 * Live / imminent shared trips with seats left (all vehicle types).
 * Board-soon ETA ≤ nearNowMaxMin. Uses GPS when fresh. Not Ola-style hail —
 * join a published corridor trip that still has empty seats.
 */
async function searchNearNow(user, q = {}) {
  const s = await settingsService.get('routeTrips');
  const lat = Number(q.lat ?? q.fromLat);
  const lng = Number(q.lng ?? q.fromLng);
  if (![lat, lng].every(Number.isFinite)) throw bad('Your location is required');
  const toLat = Number(q.toLat);
  const toLng = Number(q.toLng);
  const hasDrop = Number.isFinite(toLat) && Number.isFinite(toLng);
  const seats = Math.max(1, Math.min(MAX_SEATS_PER_BOOKING, Math.round(Number(q.seats) || 1)));
  const accommodationWanted = String(q.accommodation || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  const categorySlug = String(q.categorySlug || q.category || '').trim().toLowerCase() || null;
  const radius = Number(s.boardRadiusKm) || 8;
  const maxEta = Math.max(5, Number(s.nearNowMaxMin) || 30);
  const standingFactor = Number(s.standingFareFactor) || 0.7;

  // Prefer RUNNING first — large schedule inventory can otherwise push live trips past `take`
  const { start: dayStart, end: dayEnd } = istDayRange();
  const trips = await prisma.routeTrip.findMany({
    where: {
      OR: [
        { status: 'RUNNING' },
        {
          status: 'SCHEDULED',
          departAt: { gte: new Date(dayStart.getTime() - 6 * 3600 * 1000), lt: dayEnd },
        },
      ],
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED', 'WAITLIST'] } } },
      driver: { include: { user: { select: { name: true } } } },
      vehicle: { include: { category: true } },
    },
    orderBy: [{ status: 'asc' }, { departAt: 'asc' }], // RUNNING before SCHEDULED alphabetically? R before S — yes
    take: 400,
  });

  const ratings = await partnerRatings(trips.map((t) => t.driverId));
  const passengerGender = user.customer?.gender || 'UNSPECIFIED';
  const results = [];

  for (const t of trips) {
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    if (categorySlug && slug !== categorySlug && !(categorySlug === 'car' && slug === 'taxi')) continue;
    if (user.driver && t.driverId === user.driver.id) continue;
    if (t.womenOnly && passengerGender !== 'FEMALE') continue;
    const bus = isBusTrip(t);
    if (accommodationWanted === 'STANDING' && !bus) continue;

    let bestBoard = null;
    for (const stop of t.stops) {
      if (stop.departedAt) continue;
      if (stop.seq >= t.stops.length - 1) continue;
      // Close board only after this stop itself has been departed
      if (!canBookBoardStop(t, stop)) continue;
      const walk = haversineKm(lat, lng, stop.lat, stop.lng);
      if (walk > radius) continue;
      const etaMin = etaMinutesToStop(t, stop);
      // Live RUNNING trips: allow a slightly wider ETA window so mid-corridor GPS still lists
      const etaCap = t.status === 'RUNNING' ? Math.max(maxEta, 90) : maxEta;
      if (etaMin < 0 || etaMin > etaCap) continue;
      if (!bestBoard || etaMin < bestBoard.etaMin || (etaMin === bestBoard.etaMin && walk < bestBoard.walk)) {
        bestBoard = { stop, walk, etaMin };
      }
    }
    if (!bestBoard) continue;

    let drop = null;
    if (hasDrop) {
      for (const b of t.stops) {
        if (b.seq <= bestBoard.stop.seq) continue;
        const walkB = haversineKm(toLat, toLng, b.lat, b.lng);
        if (walkB > radius) continue;
        if (!drop || walkB < drop.walk) drop = { stop: b, walk: walkB };
      }
      if (!drop) continue;
    } else {
      drop = { stop: t.stops[t.stops.length - 1], walk: null };
    }

    const avail = availability(t, bestBoard.stop.seq, drop.stop.seq);
    const canSeat = avail.seatsLeft >= seats;
    const canStanding = bus && avail.standingLeft >= seats && avail.standingTotal > 0;
    if (accommodationWanted === 'STANDING' && !canStanding) continue;
    if (accommodationWanted === 'SEAT' && !canSeat && !(bus && canStanding)) continue;
    // Shared inventory only — hide full vehicles
    if (avail.seatsLeft < 1 && !(bus && avail.standingLeft >= 1)) continue;

    const stretchFare = drop.stop.fareFromStart - bestBoard.stop.fareFromStart;
    const gpsFresh =
      Number.isFinite(t.currentLat)
      && Number.isFinite(t.currentLng)
      && t.lastLocationAt
      && Date.now() - new Date(t.lastLocationAt).getTime()
        < (t.status === 'RUNNING' ? 2 * 60 * 60_000 : 15 * 60_000);
    const live = t.status === 'RUNNING' || gpsFresh;
    const operatorName = t.vehicle?.operatorName || null;
    const modelBits = [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ');
    const fromPub = publicStop(bestBoard.stop, t.delayMin);
    const toPub = publicStop(drop.stop, t.delayMin);

    results.push({
      tripId: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin: t.delayMin,
      nearNow: true,
      live,
      etaMin: bestBoard.etaMin,
      womenOnly: t.womenOnly,
      isDirect: drop.stop.seq - bestBoard.stop.seq === 1,
      from: fromPub,
      to: toPub,
      walkToStopKm: Number(bestBoard.walk.toFixed(1)),
      walkFromStopKm: drop.walk != null ? Number(drop.walk.toFixed(1)) : null,
      durationMin: Math.max(1, drop.stop.offsetMin - bestBoard.stop.offsetMin),
      farePerSeat: stretchFare,
      fare: {
        publishedPerSeat: stretchFare,
        systemPerSeat: stretchFare,
        maxAskPerSeat: stretchFare,
      },
      fareStandingPerSpot: Math.round(stretchFare * standingFactor),
      seatsTotal: t.seatsTotal,
      standingTotal: t.standingTotal || 0,
      isBus: bus,
      ...avail,
      canSeat,
      canStanding,
      route: {
        from: t.stops[0].name,
        to: t.stops[t.stops.length - 1].name,
        stops: t.stops.map((x) => ({
          seq: x.seq,
          name: x.name,
          city: x.city,
          lat: x.lat,
          lng: x.lng,
          offsetMin: x.offsetMin,
          scheduledAt: x.scheduledAt,
          departedAt: x.departedAt,
        })),
      },
      map: {
        path: t.stops.map((x) => ({ lat: x.lat, lng: x.lng })),
        pickupApprox: { lat: bestBoard.stop.lat, lng: bestBoard.stop.lng },
        dropApprox: { lat: drop.stop.lat, lng: drop.stop.lng },
      },
      location: gpsFresh
        ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt }
        : null,
      partner: {
        name: operatorName || t.driver.user?.name || 'Partner',
        rating: ratings[t.driverId]?.rating ?? null,
        routeTrips: ratings[t.driverId]?.routeTrips ?? 0,
      },
      vehicle: {
        model: modelBits || t.vehicle.category?.name,
        color: t.vehicle.color,
        category: t.vehicle.category?.name,
        categorySlug: t.vehicle.category?.slug,
        plateNumber: bus ? t.vehicle.plateNumber || null : null,
        isAc: t.vehicle.isAc == null ? null : Boolean(t.vehicle.isAc),
        seatingType: t.vehicle.seatingType || null,
        operatorName,
      },
    });
  }

  return results
    .sort((x, y) => {
      if (x.live !== y.live) return x.live ? -1 : 1;
      return x.etaMin - y.etaMin || new Date(x.from.eta) - new Date(y.from.eta);
    })
    .slice(0, 40);
}

/**
 * Instant bus map: boarding points with how many joinable trips still serve them.
 */
async function liveBoardSummary(user, q = {}) {
  const categorySlug = String(q.categorySlug || 'bus').trim().toLowerCase() || 'bus';
  const { start: dayStart, end: dayEnd } = istDayRange();
  const trips = await prisma.routeTrip.findMany({
    where: {
      OR: [
        { status: 'RUNNING' },
        {
          status: 'SCHEDULED',
          departAt: { gte: new Date(dayStart.getTime() - 6 * 3600 * 1000), lt: dayEnd },
        },
      ],
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED', 'WAITLIST'] } } },
      vehicle: { include: { category: true } },
    },
    orderBy: [{ status: 'asc' }, { departAt: 'asc' }],
    take: 400,
  });

  const byKey = new Map();
  for (const t of trips) {
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    if (slug !== categorySlug && !slug.includes(categorySlug)) continue;
    if (t.womenOnly && user?.customer?.gender !== 'FEMALE') continue;

    for (const stop of t.stops) {
      if (stop.seq >= t.stops.length - 1) continue;
      if (!canBookBoardStop(t, stop)) continue;
      if (t.status === 'SCHEDULED') {
        const eta = etaMinutesToStop(t, stop);
        if (eta < 0 || eta > 120) continue;
      }
      const last = t.stops[t.stops.length - 1];
      const avail = availability(t, stop.seq, last.seq);
      if (avail.seatsLeft < 1 && !(isBusTrip(t) && (avail.standingLeft || 0) >= 1)) continue;

      const key = `${Number(stop.lat).toFixed(4)},${Number(stop.lng).toFixed(4)}`;
      let row = byKey.get(key);
      if (!row) {
        row = {
          key,
          name: stop.name,
          city: stop.city,
          lat: stop.lat,
          lng: stop.lng,
          pointId: stop.pointId || null,
          tripCount: 0,
          liveCount: 0,
        };
        byKey.set(key, row);
      }
      row.tripCount += 1;
      if (t.status === 'RUNNING') row.liveCount += 1;
    }
  }

  return {
    points: [...byKey.values()].sort((a, b) => b.tripCount - a.tripCount || a.name.localeCompare(b.name)),
    categorySlug,
  };
}

async function removeOffline(user, id, bookingId) {
  const trip = await ownTrip(user, id);
  const booking = trip.bookings.find((b) => b.id === bookingId && b.source === 'OFFLINE');
  if (!booking) throw bad('Offline seat not found', 404);
  await prisma.routeBooking.update({ where: { id: booking.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'DRIVER' } });
  await prisma.$transaction(async (tx) => {
    await lockTrip(tx, id);
    notifyPromoted(await promoteWaitlistTx(tx, id));
  });
  return manifest(user, id);
}

async function complete(user, id) {
  const trip = await ownTrip(user, id);
  if (trip.status !== 'RUNNING') throw bad('This trip is not running', 409);
  const last = trip.stops[trip.stops.length - 1];
  if (!last.arrivedAt) throw bad(`Mark arrived at ${last.name} first`, 409);
  await finishTrip(id);
  rideSelfieService.purgeForRouteTrip(id).catch((e) => console.warn('[selfie] route purge', e.message));
  return manifest(user, id);
}

async function finishTrip(id) {
  await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, id);
    const now = new Date();
    for (const b of trip.bookings) {
      if (b.kind === 'SEAT' && b.status === 'BOARDED') {
        await tx.routeBooking.update({ where: { id: b.id }, data: { status: 'COMPLETED', completedAt: now } });
        await settleCompletedBooking(tx, trip, b);
      } else if (b.status === 'CONFIRMED') {
        const postpaidPending = isPostpaidPending(b);
        await tx.routeBooking.update({
          where: { id: b.id },
          data: { status: 'NO_SHOW', ...(postpaidPending && { paymentStatus: 'CANCELLED' }) },
        });
        // Wallet-held no-shows still settle; unpaid cash/UPI no-shows do not charge the partner
        if (!postpaidPending) await releaseTx(tx, trip, b);
      } else if (b.status === 'WAITLIST') {
        const postpaidPending = isPostpaidPending(b);
        await tx.routeBooking.update({
          where: { id: b.id },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            cancelledBy: 'SYSTEM',
            cancelReason: 'Waitlist not confirmed',
            refundAmt: postpaidPending ? null : b.fare,
            paymentStatus: postpaidPending ? 'CANCELLED' : 'REFUNDED',
          },
        });
        if (!postpaidPending) await refundTx(tx, b, b.fare, `Waitlist refund · ${trip.tripNumber} · ${b.code}`);
      }
    }
    await tx.routeTrip.update({ where: { id }, data: { status: 'COMPLETED', completedAt: now } });
  });
}

/**
 * Cancel a trip (partner, admin or system). Every passenger gets a full refund.
 * Partners who cancel close to departure with bookings pay the configured penalty.
 */
async function cancelTrip(id, { by, reason, penalty }) {
  const s = await settingsService.get('routeTrips');
  const out = await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, id);
    if (trip.status !== 'SCHEDULED') throw bad('Only trips that have not started can be cancelled', 409);
    const now = new Date();
    const affected = trip.bookings.filter((b) => ['CONFIRMED', 'WAITLIST'].includes(b.status));
    for (const b of affected) {
      const offline = b.source === 'OFFLINE' || !b.customerId;
      const walletHeld = !offline && b.paymentStatus === 'HELD';
      const postpaidPending = !offline && b.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(b.paymentMethod);
      await tx.routeBooking.update({
        where: { id: b.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          cancelledBy: by,
          cancelReason: 'Trip cancelled',
          refundAmt: walletHeld ? b.fare : null,
          paymentStatus: offline
            ? b.paymentStatus
            : walletHeld
              ? 'REFUNDED'
              : postpaidPending
                ? 'CANCELLED'
                : b.paymentStatus,
        },
      });
      // Wallet holds from direct book (APP) and corridor accept (CORRIDOR) both refund
      if (walletHeld) await refundTx(tx, b, b.fare, `Trip cancelled · ${trip.tripNumber} · ${b.code}`);
    }
    await tx.routeTrip.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledAt: now, cancelledBy: by, cancelReason: reason ? String(reason).slice(0, 200) : null },
    });
    const paying = affected.filter((b) => b.customerId && b.source !== 'OFFLINE' && b.status === 'CONFIRMED');
    const close = trip.departAt.getTime() - Date.now() < Number(s.partnerCancelPenaltyHours) * 3600000;
    let charged = 0;
    if (penalty && paying.length && close && Number(s.partnerCancelPenalty) > 0) {
      charged = Number(s.partnerCancelPenalty);
      await walletTx(tx, trip.driver.userId, -charged, {
        type: 'ADMIN_ADJUSTMENT',
        reference: `RTP:${trip.id}`,
        notes: `Late cancellation penalty · ${trip.tripNumber}`,
        driverId: trip.driverId,
        allowNegative: true,
        ledger: 'PENALTY_REVENUE',
      });
    }
    return { trip, affected, charged };
  });
  notifyBookings(
    out.affected.filter((b) => b.customerId && b.source !== 'OFFLINE'),
    'Trip cancelled',
    (b) => (b.paymentStatus === 'HELD'
      ? `Trip ${out.trip.tripNumber} was cancelled. ₹${b.fare} has been refunded to your wallet.`
      : `Trip ${out.trip.tripNumber} was cancelled. No wallet charge applied.`),
  ).catch(() => {});
  if (by !== 'DRIVER') notifyPartner(out.trip, 'Trip cancelled', `${out.trip.tripNumber} was cancelled${reason ? `: ${reason}` : ''}.`);
  rideSelfieService.purgeForRouteTrip(id).catch((e) => console.warn('[selfie] route purge', e.message));
  return { cancelled: true, refunded: out.affected.length, penalty: out.charged };
}

async function partnerCancel(user, id, { reason }) {
  await ownTrip(user, id);
  return cancelTrip(id, { by: 'DRIVER', reason, penalty: true });
}

const lastLoc = new Map();

/**
 * Once per booking: when the vehicle is within approachNotifyKm of that
 * passenger’s pickup, send a mobile push.
 * Bus / car → boarding stop; bike / auto / e-rick may use a corridor flexible pin.
 */
async function notifyApproachingPickups(tripId, lat, lng) {
  const s = await settingsService.get('routeTrips');
  const radiusKm = Math.max(0.2, Number(s.approachNotifyKm) || 1);
  const trip = await prisma.routeTrip.findUnique({
    where: { id: tripId },
    select: {
      id: true,
      status: true,
      tripNumber: true,
      stops: { select: { seq: true, name: true, lat: true, lng: true }, orderBy: { seq: 'asc' } },
      bookings: {
        where: {
          status: 'CONFIRMED',
          customerId: { not: null },
          approachNotifiedAt: null,
          kind: 'SEAT',
        },
        select: {
          id: true,
          code: true,
          fromSeq: true,
          customer: { select: { userId: true } },
        },
      },
      corridorRequests: {
        where: { status: 'ACCEPTED', bookingId: { not: null } },
        select: { bookingId: true, pickupLat: true, pickupLng: true, pickupLabel: true },
      },
    },
  });
  if (!trip || trip.status !== 'RUNNING' || !trip.bookings.length) return;

  const pinByBooking = new Map(
    trip.corridorRequests
      .filter((r) => r.bookingId && Number.isFinite(r.pickupLat) && Number.isFinite(r.pickupLng))
      .map((r) => [r.bookingId, r])
  );
  const stopBySeq = new Map(trip.stops.map((stop) => [stop.seq, stop]));

  for (const booking of trip.bookings) {
    const pin = pinByBooking.get(booking.id);
    const stop = stopBySeq.get(booking.fromSeq);
    const plat = pin?.pickupLat ?? stop?.lat;
    const plng = pin?.pickupLng ?? stop?.lng;
    if (!Number.isFinite(plat) || !Number.isFinite(plng)) continue;
    if (haversineKm(lat, lng, plat, plng) > radiusKm) continue;

    const claimed = await prisma.routeBooking.updateMany({
      where: { id: booking.id, approachNotifiedAt: null, status: 'CONFIRMED' },
      data: { approachNotifiedAt: new Date() },
    });
    if (!claimed.count || !booking.customer?.userId) continue;

    const place = pin?.pickupLabel || stop?.name || 'your pickup';
    const kmLabel = radiusKm === 1 ? '1 km' : `${radiusKm} km`;
    notificationService
      .notifyUser(
        booking.customer.userId,
        'Your ride is nearby',
        `Vehicle is within ${kmLabel} of ${place}. Get ready to board.`,
        {
          type: 'ROUTE_BOOKING',
          bookingId: booking.id,
          tripId,
          event: 'APPROACHING_PICKUP',
          tripNumber: trip.tripNumber,
        },
        { channelId: 'rides' }
      )
      .catch((e) => console.warn('[routeTrips] approach notify', booking.id, e.message));
  }
}

async function updateLocation(user, id, { lat, lng }, io) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) throw bad('lat and lng are required');
  if (Date.now() - (lastLoc.get(id) || 0) < LOCATION_MIN_MS) return { ok: true };
  const trip = await prisma.routeTrip.findFirst({ where: { id, driverId: user.driver?.id || '', status: 'RUNNING' }, select: { id: true } });
  if (!trip) throw bad('No running trip', 404);
  lastLoc.set(id, Date.now());
  if (lastLoc.size > 5000) lastLoc.clear();
  const at = new Date();
  await prisma.routeTrip.update({ where: { id }, data: { currentLat: la, currentLng: ln, lastLocationAt: at } });
  io?.to(`routeTrip:${id}`).emit('routeTrip:location', { tripId: id, lat: la, lng: ln, at });
  // Fire-and-forget — do not slow the location ping
  notifyApproachingPickups(id, la, ln).catch((e) => console.warn('[routeTrips] approach check', id, e.message));
  return { ok: true };
}

// ---------- Housekeeping (jobs/maintenance) ----------

async function housekeeping() {
  const created = await materializeAll();
  const stale = await prisma.routeTrip.findMany({
    where: { status: 'SCHEDULED', departAt: { lt: new Date(Date.now() - 3 * 3600 * 1000) } },
    select: { id: true },
  });
  for (const t of stale) {
    await cancelTrip(t.id, { by: 'SYSTEM', reason: 'Trip was not started', penalty: true }).catch((e) => console.warn('[routeTrips] stale', t.id, e.message));
  }
  const old = await prisma.routeTrip.findMany({
    where: { status: 'RUNNING', departAt: { lt: new Date(Date.now() - 36 * 3600 * 1000) } },
    select: { id: true },
  });
  for (const t of old) await finishTrip(t.id).catch((e) => console.warn('[routeTrips] auto-finish', t.id, e.message));
  return { created, cancelled: stale.length, finished: old.length };
}

module.exports = {
  istDayRange,
  band,
  legUsage,
  availability,
  refundFor,
  listPoints,
  partnerRatings,
  quote,
  publish,
  materializeSchedule,
  materializeAll,
  stopSchedule,
  partnerTrips,
  manifest,
  search,
  searchNearNow,
  liveBoardSummary,
  etaMinutesToStop,
  canBookBoardStop,
  tripForPassenger,
  book,
  cancelPreview,
  cancelBooking,
  bookingView,
  myBookings,
  start,
  arrive,
  depart,
  board,
  deliverParcel,
  addOffline,
  removeOffline,
  complete,
  cancelTrip,
  partnerCancel,
  updateLocation,
  housekeeping,
  publicSettings,
  confirmBookingCash,
  createBookingCollectQr,
  getBookingPayment,
  simulateBookingPaid,
  handleBookingQrCredited,
  ROUTE_QR_PURPOSE,
};
