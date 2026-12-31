/**
 * Scheduled route trips — junction to junction, like trains.
 *
 * A partner publishes a trip through admin-approved pickup points (stops). Passengers book any
 * stretch fromSeq → toSeq. Seats are counted per leg (stop i → i+1), so a seat freed at
 * Bhatapara can be sold again for Bhatapara → Raipur:
 *   free(a, b) = seatsTotal − max(used[leg] for leg in a … b−1)
 * Seat / charter payment is taken upfront (wallet hold or prepaid UPI) and held; it is released to the partner
 * when the passenger is dropped (or no-shows), or refunded to the original method on cancellation.
 * Route parcels follow the same lock as door parcels: sender pays at handover (wallet / cash / UPI QR).
 */
const prisma = require('../config/db');
const config = require('../config');
const cache = require('../lib/cache');
const settingsService = require('./settingsService');
const notificationService = require('./notificationService');
const rideSelfieService = require('./rideSelfieService');
const ledger = require('./ledgerService');
const outbox = require('./outboxService');
const { haversineKm, decodePolyline, distanceToPolylineKm } = require('../lib/geo');
const { fareFor, isOutstation } = require('../lib/fares');
const routeService = require('./routeService');
const { appError } = require('../lib/i18n');

const bad = (message, status = 400, code = null, vars = null) => {
  if (code) return appError(code, status, vars, message);
  return Object.assign(new Error(message), { status });
};
const IST_MIN = 330;
/** Live DB round-trips are slow; Prisma’s 5s interactive timeout aborts cancel/refund. */
const ROUTE_TX = { maxWait: 10000, timeout: 20000 };
const SEAT_USING = ['CONFIRMED', 'BOARDED'];
const OPEN_BOOKING = ['PENDING_PAYMENT', 'CONFIRMED', 'WAITLIST', 'BOARDED'];
/** Live / go-live soft publish (partner starts within ~1h window). */
const MIN_LEAD_MIN = 30;
/** Schedule inventory for passenger Schedule board (≥ ~1h ahead). */
const SCHEDULE_MIN_LEAD_MIN = 60;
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

const FLEX_PARCEL_SLUGS = ['bike', 'scooter', 'auto', 'e-rick', 'erick', 'erickshaw'];
const FIXED_PARCEL_SLUGS = new Set(['car', 'taxi', 'cab', 'bus']);

function isFlexibleParcelCategory(slug, s) {
  const key = String(slug || '').toLowerCase();
  if (!key || FIXED_PARCEL_SLUGS.has(key) || key.includes('bus')) return false;
  const list = (s?.flexiblePinCategories || FLEX_PARCEL_SLUGS).map((x) => String(x).toLowerCase());
  return list.includes(key) || key.includes('bike') || key.includes('auto') || key.includes('rick') || key.includes('scooter');
}

function parcelFreeDetourKm(s) {
  const n = Number(s?.parcelFreeDetourKm);
  return Number.isFinite(n) && n >= 0 ? n : 0.5;
}

function parcelDetourMaxKm(s) {
  const n = Number(s?.parcelDetourMaxKm);
  if (Number.isFinite(n) && n > 0) return n;
  return Number(s?.flexiblePinRadiusKm) || 3;
}

/** Match radius: bike/auto parcel up to detour max; car/bus stay on boarding-stop radius. */
function parcelMatchRadiusKm(slug, s) {
  if (isFlexibleParcelCategory(slug, s)) return parcelDetourMaxKm(s);
  return Number(s?.boardRadiusKm) || 8;
}

/**
 * Bike/auto: first parcelFreeDetourKm of pickup and drop walk is included.
 * Extra km on either side is billed as a round-trip detour at parcelPerKm.
 * Beyond parcelDetourMaxKm the trip is not offered.
 * Car/bus stay stop-based — no detour surcharge.
 */
function parcelDetourCharge({ walkA, walkB, categorySlug, s }) {
  const freeKm = parcelFreeDetourKm(s);
  const maxKm = parcelDetourMaxKm(s);
  const a = Math.max(0, Number(walkA) || 0);
  const b = Math.max(0, Number(walkB) || 0);
  if (!isFlexibleParcelCategory(categorySlug, s)) {
    return { flexible: false, freeKm, maxKm, extraKm: 0, extraFare: 0, offered: true };
  }
  if (a > maxKm || b > maxKm) {
    return { flexible: true, freeKm, maxKm, extraKm: 0, extraFare: 0, offered: false };
  }
  const extraKm = Math.max(0, a - freeKm) + Math.max(0, b - freeKm);
  const extraFare = extraKm > 0 ? Math.round(extraKm * 2 * (Number(s?.parcelPerKm) || 0.6)) : 0;
  return {
    flexible: true,
    freeKm,
    maxKm,
    extraKm: Number(extraKm.toFixed(2)),
    extraFare,
    offered: true,
  };
}

function quotedParcelFare(stretchKm, weightKg, detour, s) {
  return parcelFare(stretchKm, weightKg, s) + (Number(detour?.extraFare) || 0);
}

const round2 = (n) => Number(Number(n || 0).toFixed(2));
const CHARTER_DEPOSIT_PCT = 20;

function isTruckSlug(slug) {
  return String(slug || '').toLowerCase().includes('truck');
}

function isTruckTrip(trip) {
  const slug = String(trip?.vehicle?.category?.slug || trip?.vehicle?.categorySlug || '').toLowerCase();
  const name = String(trip?.vehicle?.category?.name || trip?.vehicle?.category || '').toLowerCase();
  return isTruckSlug(slug) || name.includes('truck');
}

/** Amount the passenger has actually paid. Legacy rows with 0 paid + HELD count as full fare. */
function charterPaid(booking) {
  const paid = Number(booking?.amountPaid) || 0;
  if (paid > 0) return round2(paid);
  if (['HELD', 'RELEASED', 'OFFLINE'].includes(String(booking?.paymentStatus || ''))) {
    return round2(booking?.fare);
  }
  return 0;
}

function charterDue(booking) {
  const due = Number(booking?.amountDue);
  if (Number.isFinite(due) && due > 0) return round2(due);
  if (Number(booking?.depositPct) > 0) {
    return Math.max(0, round2(Number(booking.fare || 0) - charterPaid(booking)));
  }
  return 0;
}

function charterFullyPaid(booking) {
  return charterDue(booking) <= 0.009;
}

function charterMoneyView(booking) {
  const fare = round2(booking?.fare);
  const paid = charterPaid(booking);
  const due = charterDue(booking);
  const fullyPaid = due <= 0.009;
  return {
    depositPct: Number(booking?.depositPct) || 0,
    amountPaid: paid,
    amountDue: due,
    balanceMethod: booking?.balanceMethod || null,
    cargoNote: booking?.cargoNote || null,
    fullyPaid,
    receiptReady:
      fullyPaid && !['CANCELLED', 'WAITLIST', 'PENDING_PAYMENT'].includes(String(booking?.status || '')),
    fare,
  };
}

function charterChargeNow(fare, payPlan) {
  const total = Math.max(0, round2(fare));
  if (String(payPlan || '').toUpperCase() === 'FULL') return total;
  const deposit = Math.max(1, round2((total * CHARTER_DEPOSIT_PCT) / 100));
  return Math.min(total, deposit);
}

// ---------- Capacity ----------

function isStandingBooking(b) {
  return b && b.kind !== 'PARCEL' && String(b.accommodation || 'SEAT').toUpperCase() === 'STANDING';
}

function isBusTrip(trip) {
  const slug = String(
    trip?.vehicle?.category?.slug || trip?.vehicle?.categorySlug || trip?.category?.slug || ''
  ).toLowerCase();
  const name = String(
    trip?.vehicle?.category?.name || trip?.vehicle?.category || trip?.category?.name || ''
  ).toLowerCase();
  return slug === 'bus' || slug.includes('bus') || name === 'bus' || name.includes('bus');
}

/**
 * Optional early-start minutes before departAt (0 = Start only at/after departAt).
 * Product default is 0 — reminder popup/push fire when departure time has arrived.
 */
function startWindowMin(s) {
  const n = Number(s?.startWindowMin);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(180, Math.floor(n));
}

/** True when partner may Start / soft-start (default: now >= departAt). */
function canStartByDepartAt(trip, s) {
  if (!trip?.departAt) return false;
  const earlyMs = startWindowMin(s) * 60000;
  return Date.now() >= new Date(trip.departAt).getTime() - earlyMs;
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
function resolveAccommodation(trip, raw, { allowStanding = true, seatsLeft = null, standingWhenSeatsEmpty = false } = {}) {
  const acc = String(raw || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  if (acc === 'STANDING') {
    if (!allowStanding || !isBusTrip(trip)) {
      throw bad('Travel without a seat is only available on bus trips', 400);
    }
    const seatsGone = seatsLeft != null && Number(seatsLeft) < 1;
    if (!(Number(trip.standingTotal) > 0) && !(standingWhenSeatsEmpty && seatsGone)) {
      throw bad('This bus is not offering space without a seat', 409);
    }
  }
  return acc;
}

/** Path for hitch matching: stored road polyline, else stop-to-stop chain. */
function tripPathCoords(trip) {
  if (trip?.routePolyline) {
    const decoded = decodePolyline(trip.routePolyline);
    if (decoded.length >= 2) {
      // Live GPS often sits off the cached polyline (snapped start ≠ actual pin)
      if (
        String(trip.status) === 'RUNNING'
        && Number.isFinite(trip.currentLat)
        && Number.isFinite(trip.currentLng)
      ) {
        const v = { lat: trip.currentLat, lng: trip.currentLng };
        const d0 = haversineKm(v.lat, v.lng, decoded[0].lat, decoded[0].lng);
        if (d0 > 0.15) return [v, ...decoded];
      }
      return decoded;
    }
  }
  const stops = (trip?.stops || [])
    .slice()
    .sort((a, b) => a.seq - b.seq)
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng))
    .map((s) => ({ lat: s.lat, lng: s.lng }));
  if (stops.length < 2) return [];
  // Live trip: include vehicle GPS so passengers next to the partner hitch even when
  // "From" was snapped to a nearby approved stop ~1–2 km away
  if (
    String(trip.status) === 'RUNNING'
    && Number.isFinite(trip.currentLat)
    && Number.isFinite(trip.currentLng)
  ) {
    const v = { lat: trip.currentLat, lng: trip.currentLng };
    const d0 = haversineKm(v.lat, v.lng, stops[0].lat, stops[0].lng);
    if (d0 > 0.15) return [v, ...stops];
  }
  return stops;
}

/** Soft capacity for standing when seats are empty (client rule). */
function standingCapacity(trip, avail, s) {
  const configured = Math.max(0, Number(avail.standingTotal) || 0);
  if (configured > 0) return { standingTotal: configured, standingLeft: Math.max(0, Number(avail.standingLeft) || 0) };
  if (s?.standingWhenSeatsEmpty !== false && isBusTrip(trip) && Number(avail.seatsLeft) < 1) {
    const soft = Math.max(10, Number(s.maxStanding) || 20);
    return { standingTotal: soft, standingLeft: soft };
  }
  return { standingTotal: 0, standingLeft: 0 };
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
  const eta = stopEta(stop, effectiveDelayMin(trip)).getTime();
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

/** Route parcel not yet paid at handover (wallet / cash / UPI). */
const isUnpaidParcel = (b) =>
  String(b?.kind || '').toUpperCase() === 'PARCEL' && String(b?.paymentStatus || '').toUpperCase() === 'PENDING';

const isParcelPaid = (b) =>
  ['HELD', 'RELEASED', 'PAID', 'OFFLINE'].includes(String(b?.paymentStatus || '').toUpperCase());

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
  // Charter remainder still unpaid — keep the deposit held until the fare is fully paid.
  if (booking.charterExclusive && charterDue(booking) > 0.009 && keep === booking.fare) return;
  if (booking.charterExclusive && String(booking.balanceMethod || '').toUpperCase() === 'CASH' && keep === booking.fare) {
    const fare = round2(booking.fare);
    let pct = Number(booking.commissionPct) || 0;
    if (!(pct > 0)) {
      const s = await settingsService.get('routeTrips');
      pct = Number(s.commissionPct) || 0;
    }
    const deposit = Number(booking.depositPct) >= 100
      ? fare
      : round2(fare * Math.min(100, Number(booking.depositPct) || CHARTER_DEPOSIT_PCT) / 100);
    const cashRemainder = round2(Math.max(0, fare - deposit));
    const commission = round2(fare * pct / 100);
    // Partner already holds the cash remainder; platform pays (or takes) the rest of earning from the deposit hold.
    const fromHold = round2(fare * (1 - pct / 100) - cashRemainder);
    if (fromHold !== 0) {
      await walletTx(tx, trip.driver.userId, fromHold, {
        type: fromHold > 0 ? 'EARNING' : 'COMMISSION',
        reference: fromHold > 0 ? `RBE:${booking.id}` : `RBC:${booking.id}`,
        notes: `Route trip ${trip.tripNumber} · ${booking.code}`,
        driverId: trip.driverId,
        allowNegative: fromHold < 0,
      });
    }
    if (commission > 0) {
      await ledger.postBookingCommission(tx, { bookingId: booking.id, code: booking.code, commissionAmt: commission });
    }
    await tx.routeBooking.update({ where: { id: booking.id }, data: { paymentStatus: 'RELEASED' } });
    return;
  }
  if (booking.paymentStatus === 'OFFLINE') {
    // Roadside cash: partner already holds the fare, same as city cash — take commission only.
    let pct = Number(booking.commissionPct) || 0;
    if (!(pct > 0)) {
      const s = await settingsService.get('routeTrips');
      pct = Number(s.commissionPct) || 0;
    }
    const commission = round2(booking.fare * pct / 100);
    if (commission > 0) {
      await walletTx(tx, trip.driver.userId, -commission, {
        type: 'COMMISSION',
        reference: `RBC:${booking.id}`,
        notes: `Commission route ${trip.tripNumber} · ${booking.code}`,
        driverId: trip.driverId,
        allowNegative: true,
      });
      await ledger.postBookingCommission(tx, {
        bookingId: booking.id,
        code: booking.code,
        commissionAmt: commission,
      });
    }
    await tx.routeBooking.update({
      where: { id: booking.id },
      data: { paymentStatus: 'RELEASED', ...(pct > 0 && !(Number(booking.commissionPct) > 0) ? { commissionPct: pct } : {}) },
    });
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
  const due = charterDue(booking);
  const charterOpen = Boolean(booking.charterExclusive) && due > 0.009;
  return {
    bookingId: booking.id,
    code: booking.code,
    paymentMethod: charterOpen ? 'CASH' : booking.paymentMethod,
    paymentStatus: charterOpen ? 'PENDING' : booking.paymentStatus === 'RELEASED' ? 'PAID' : booking.paymentStatus,
    paidVia: !charterOpen && (booking.paymentStatus === 'RELEASED' || (booking.charterExclusive && due <= 0.009))
      ? (booking.balanceMethod || (booking.razorpayPaymentId
        ? 'UPI'
        : String(booking.paymentMethod).toUpperCase() === 'UPI' ? 'UPI_QR' : String(booking.paymentMethod).toUpperCase() === 'WALLET' ? 'WALLET' : 'CASH'))
      : null,
    amount: round2(charterOpen ? due : booking.fare),
    amountPaid: charterPaid(booking),
    amountDue: due,
    fare: round2(booking.fare),
    commissionPct: booking.commissionPct,
    breakdown: [{ key: 'trip', amount: round2(booking.fare) }],
  };
}

async function loadCollectBooking(bookingId, driverId) {
  const booking = await prisma.routeBooking.findUnique({
    where: { id: bookingId },
    include: {
      trip: { include: { driver: true, stops: { orderBy: { seq: 'asc' } } } },
      customer: { include: { user: { select: { id: true } } } },
    },
  });
  if (!booking || booking.trip.driverId !== driverId) throw bad('Booking not found', 404);
  if (booking.source === 'OFFLINE' || !booking.customerId) throw bad('Offline seats need no app collection');
  if (booking.charterExclusive) {
    if (!['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(booking.status)) {
      throw bad('This booking is not open for collection', 409);
    }
    return booking;
  }
  if (!['CASH', 'UPI'].includes(String(booking.paymentMethod || '').toUpperCase())) {
    throw bad('This booking was paid from the passenger wallet');
  }
  if (booking.kind === 'PARCEL') {
    if (booking.status !== 'CONFIRMED') {
      throw bad('Collect parcel payment from the sender at handover', 409, 'COLLECT_PARCEL_PAYMENT');
    }
    if (booking.trip.status !== 'RUNNING') throw bad('Start the trip first', 409, 'TRIP_NOT_RUNNING');
    const stop = booking.trip.stops[booking.fromSeq];
    if (!stop?.arrivedAt || stop.departedAt) {
      throw bad('Collect parcel payment from the sender at the handover stop', 409, 'COLLECT_PARCEL_PAYMENT');
    }
    return booking;
  }
  if (booking.status !== 'COMPLETED') throw bad('Collect payment after the passenger’s drop-off');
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
async function markCharterBalancePaid(booking, { method, razorpayPaymentId = null } = {}) {
  const fare = round2(booking.fare);
  const updated = await prisma.routeBooking.update({
    where: { id: booking.id },
    data: {
      amountPaid: fare,
      amountDue: 0,
      balanceMethod: method,
      ...(razorpayPaymentId ? { balanceRazorpayPaymentId: razorpayPaymentId } : {}),
    },
  });
  const trip = await prisma.routeTrip.findUnique({
    where: { id: booking.tripId },
    include: { driver: true, bookings: true },
  });
  if (trip && ['COMPLETED'].includes(updated.status) && trip.status === 'COMPLETED') {
    await prisma.$transaction(async (tx) => {
      await releaseTx(tx, trip, updated);
    });
  }
  return updated;
}

async function confirmBookingCash(user, bookingId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const booking = await loadCollectBooking(bookingId, user.driver.id);
  if (booking.charterExclusive) {
    if (charterDue(booking) <= 0.009) return bookingPaymentStatus(booking);
    await closeBookingQrs(booking.id);
    const updated = await markCharterBalancePaid(booking, { method: 'CASH' });
    return bookingPaymentStatus(updated);
  }
  if (booking.paymentStatus === 'RELEASED') return bookingPaymentStatus(booking);
  if (booking.paymentStatus !== 'PENDING') throw bad('Nothing to collect for this booking', 409);
  const paidQr = await prisma.payment.findFirst({
    where: { purpose: ROUTE_QR_PURPOSE, referenceId: booking.id, status: 'SUCCESS' },
    orderBy: { createdAt: 'desc' },
  });
  if (paidQr) {
    await settleBookingQrPayment(paidQr, paidQr.razorpayPaymentId);
    const updated = await prisma.routeBooking.findUnique({ where: { id: booking.id } });
    return bookingPaymentStatus(updated);
  }
  await closeBookingQrs(booking.id);
  await prisma.$transaction(async (tx) => {
    if (booking.kind === 'PARCEL' && booking.paymentStatus === 'PENDING') {
      const trip = await lockTrip(tx, booking.tripId);
      const row = trip.bookings.find((b) => b.id === booking.id);
      if (row) await bookPostpaidDues(tx, trip, row);
    }
    await tx.routeBooking.updateMany({
      where: { id: booking.id, paymentStatus: 'PENDING' },
      data: { paymentStatus: 'RELEASED' },
    });
  });
  const updated = await prisma.routeBooking.findUnique({ where: { id: booking.id } });
  return bookingPaymentStatus(updated);
}

/** Single-use UPI QR for a completed cash/UPI route booking. */
async function createBookingCollectQr(user, bookingId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const booking = await loadCollectBooking(bookingId, user.driver.id);
  if (booking.charterExclusive) {
    if (charterDue(booking) <= 0.009) return { ...bookingPaymentStatus(booking), alreadyPaid: true };
  } else {
    if (booking.paymentStatus === 'RELEASED') return { ...bookingPaymentStatus(booking), alreadyPaid: true };
    if (booking.paymentStatus !== 'PENDING') throw bad('Nothing to collect for this booking', 409);
  }
  const amount = round2(booking.charterExclusive ? charterDue(booking) : booking.fare);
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
    if (claimed.count === 0) {
      const booking = await tx.routeBooking.findUnique({ where: { id: payment.referenceId } });
      const credited = booking
        ? await tx.walletTransaction.findFirst({ where: { reference: `RBQ:${booking.id}`, type: 'RIDE_CREDIT' } })
        : null;
      if (booking && booking.paymentStatus === 'RELEASED' && !credited) {
        return { ignored: true, reason: 'already_collected', refundCashRace: true };
      }
      return { duplicate: true };
    }

    const booking = await tx.routeBooking.findUnique({
      where: { id: payment.referenceId },
      include: { trip: { include: { driver: true, vehicle: { include: { category: true } } } } },
    });
    if (!booking?.trip?.driver) return { ignored: true };

    if (booking.kind === 'PARCEL' && booking.paymentStatus === 'PENDING') {
      const trip = await lockTrip(tx, booking.tripId);
      await bookPostpaidDues(tx, trip, booking);
    }

    if (booking.charterExclusive && charterDue(booking) > 0.009) {
      const fare = round2(booking.fare);
      await tx.routeBooking.update({
        where: { id: booking.id },
        data: {
          amountPaid: fare,
          amountDue: 0,
          balanceMethod: 'UPI_QR',
          balanceRazorpayPaymentId: razorpayPaymentId || null,
        },
      });
      return {
        settled: true,
        charterBalance: true,
        bookingId: booking.id,
        code: booking.code,
        userId: payment.userId,
        amount: payment.amount,
      };
    }

    const marked = await tx.routeBooking.updateMany({
      where: { id: booking.id, paymentStatus: 'PENDING' },
      data: { paymentStatus: 'RELEASED' },
    });
    if (marked.count === 0) {
      return { ignored: true, reason: 'already_collected', refundCashRace: true, paymentId: payment.id };
    }

    await walletTx(tx, booking.trip.driver.userId, round2(payment.amount), {
      type: 'RIDE_CREDIT',
      reference: `RBQ:${booking.id}`,
      notes: `UPI ₹${payment.amount} for route booking ${booking.code}`,
      driverId: booking.trip.driverId,
    });
    return {
      settled: true,
      bookingId: booking.id,
      code: booking.code,
      userId: payment.userId,
      amount: payment.amount,
      categorySlug: booking.trip.vehicle?.category?.slug || null,
      vehicleCategory: booking.trip.vehicle?.category?.name || booking.trip.vehicle?.category?.slug || null,
    };
  });

  if (result.charterBalance && result.bookingId) {
    const booking = await prisma.routeBooking.findUnique({ where: { id: result.bookingId } });
    const trip = booking
      ? await prisma.routeTrip.findUnique({ where: { id: booking.tripId }, include: { driver: true } })
      : null;
    if (booking && trip && booking.status === 'COMPLETED' && trip.status === 'COMPLETED') {
      await prisma.$transaction((tx) => releaseTx(tx, trip, booking));
    }
  }

  if (result.refundCashRace) {
    const prepaid = require('./prepaidPayService');
    const fresh = await prisma.payment.findUnique({ where: { id: payment.id } });
    const payId = razorpayPaymentId || fresh?.razorpayPaymentId;
    if (fresh && payId && fresh.status !== 'REFUNDED') {
      await prisma.payment.update({
        where: { id: fresh.id },
        data: { status: 'SUCCESS', razorpayPaymentId: payId },
      });
    }
    const latest = await prisma.payment.findUnique({ where: { id: payment.id } });
    const out = await prepaid.refundCaptured({
      payment: { ...latest, razorpayPaymentId: payId || latest?.razorpayPaymentId },
      amount: Number(latest?.amount || payment.amount),
      notes: 'QR paid after cash for route booking',
      bookingId: payment.referenceId,
    }).catch((e) => {
      console.warn('[razorpay] route QR refund after cash failed', payment.id, e.message);
      return { fallbackWallet: true };
    });
    if (out?.fallbackWallet && payment.userId) {
      const walletService = require('./walletService');
      const wallet = await walletService.ensureWallet(payment.userId);
      await walletService
        .credit(
          wallet.id,
          Number(latest?.amount || payment.amount),
          'REFUND',
          null,
          'UPI QR refund after cash payment',
          null,
          null,
          { reference: `RBQRF:${payment.id}` }
        )
        .catch((e) => console.warn('[razorpay] route QR wallet fallback failed', e.message));
    }
  }

  if (result.settled) {
    const { t, getUserLocale } = require('../lib/notifyI18n');
    getUserLocale(result.userId)
      .then((locale) => {
        const vars = { amount: result.amount, code: result.code };
        return notificationService.notifyUser(
          result.userId,
          t(locale, 'notify.payment.booking.title', vars),
          t(locale, 'notify.payment.booking.body', vars),
          {
            type: 'WALLET',
            channel: 'payments',
            bookingId: result.bookingId,
            ...(result.categorySlug ? { categorySlug: result.categorySlug } : {}),
            ...(result.vehicleCategory ? { vehicleCategory: result.vehicleCategory } : {}),
            i18nTitleKey: 'notify.payment.booking.title',
            i18nBodyKey: 'notify.payment.booking.body',
            i18nVars: vars,
          }
        );
      })
      .catch(() => {});
  }
  return result;
}

async function handleBookingQrCredited(payment, razorpayPaymentId) {
  return settleBookingQrPayment(payment, razorpayPaymentId);
}

async function simulateBookingPaid(user, bookingId) {
  if (razorpay || config.isProd || !config.allowPaymentSimulation) throw bad('Not available', 404);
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

const isPrepaidUpiHeld = (b) =>
  String(b?.paymentMethod || '').toUpperCase() === 'UPI' &&
  Boolean(b?.razorpayPaymentId) &&
  b.paymentStatus === 'HELD';

async function refundTx(tx, booking, amount, note) {
  // Prepaid UPI returns to the original Razorpay payment after this transaction.
  if (isPrepaidUpiHeld(booking) || (String(booking?.paymentMethod || '').toUpperCase() === 'UPI' && booking?.razorpayPaymentId)) {
    return;
  }
  const customer = await tx.customer.findUnique({ where: { id: booking.customerId } });
  if (amount > 0 && customer) {
    await walletTx(tx, customer.userId, round2(amount), { type: 'REFUND', reference: `RBR:${booking.id}`, notes: note });
  }
}

async function flushPrepaidRefunds(items) {
  const prepaid = require('./prepaidPayService');
  for (const item of items || []) {
    const booking = item.booking || item;
    const amount = item.amount != null ? item.amount : booking.fare;
    if (!(amount > 0) || !booking?.customerId) continue;
    if (!(isPrepaidUpiHeld(booking) || (String(booking.paymentMethod || '').toUpperCase() === 'UPI' && booking.razorpayPaymentId))) {
      continue;
    }
    const out = await prepaid.refundBookingHold(booking, amount, item.note || `Refund · ${booking.code}`);
    if (out.fallbackWallet) {
      await prisma.$transaction((tx) => refundTxWalletOnly(tx, booking, amount, item.note || `Refund · ${booking.code}`));
    }
  }
}

async function refundTxWalletOnly(tx, booking, amount, note) {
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

/**
 * @param {object} [i18n] { titleKey, bodyKey, vars: (booking) => object }
 */
async function notifyBookings(bookings, title, body, data = {}, i18n = null) {
  const map = await customerUserIds(bookings);
  await Promise.all(
    bookings
      .filter((b) => map[b.customerId])
      .map((b) => {
        const vars = i18n?.vars ? i18n.vars(b) : undefined;
        return notificationService
          .notifyUser(
            map[b.customerId],
            typeof title === 'function' ? title(b) : title,
            typeof body === 'function' ? body(b) : body,
            {
              type: 'ROUTE_BOOKING',
              bookingId: b.id,
              ...data,
              ...(i18n?.titleKey
                ? {
                    i18nTitleKey: i18n.titleKey,
                    i18nBodyKey: i18n.bodyKey,
                    i18nVars: vars || {},
                  }
                : {}),
            },
            { channelId: 'rides' }
          )
          .catch(() => {});
      })
  );
}

function tripCategorySlug(trip) {
  return (
    trip?.vehicle?.category?.slug ||
    trip?.vehicle?.categorySlug ||
    trip?.category?.slug ||
    null
  );
}

function notifyPartner(trip, title, body, data = {}) {
  if (!trip.driver?.userId) return;
  const categorySlug = tripCategorySlug(trip);
  notificationService
    .notifyUser(
      trip.driver.userId,
      title,
      body,
      {
        type: 'ROUTE_TRIP',
        tripId: trip.id,
        ...(categorySlug ? { categorySlug, vehicleCategory: trip.vehicle?.category?.name || categorySlug } : {}),
        ...data,
      },
      { channelId: 'rides' }
    )
    .catch(() => {});
}

// ---------- Shapes ----------

const stopEta = (stop, delayMin) => stop.departedAt || stop.arrivedAt || new Date(stop.scheduledAt.getTime() + delayMin * 60000);

/**
 * Stored delay, or virtual overdue minutes while still SCHEDULED past departAt.
 * Keeps ticket banners + live board/book windows open until the bus actually leaves.
 */
function effectiveDelayMin(trip) {
  const stored = Math.max(0, Number(trip?.delayMin) || 0);
  if (String(trip?.status || '') !== 'SCHEDULED' || !trip?.departAt) return stored;
  const overdue = Math.max(0, Math.round((Date.now() - new Date(trip.departAt).getTime()) / 60000));
  return Math.max(stored, overdue);
}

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
  await Promise.all(
    ids.map(async (id) => {
      // City rides (Rating) + completed route / charter bookings (passengerRating)
      const [rideAgg, routeAgg, trips] = await Promise.all([
        prisma.rating.aggregate({
          where: { ride: { driverId: id } },
          _avg: { score: true },
          _count: true,
        }),
        prisma.routeBooking.aggregate({
          where: {
            passengerRating: { gte: 1 },
            status: 'COMPLETED',
            trip: { driverId: id },
          },
          _avg: { passengerRating: true },
          _count: true,
        }),
        prisma.routeTrip.count({ where: { driverId: id, status: 'COMPLETED' } }),
      ]);
      const rideCount = rideAgg._count || 0;
      const routeCount = routeAgg._count || 0;
      const ratingCount = rideCount + routeCount;
      let rating = null;
      if (ratingCount > 0) {
        const sum =
          (Number(rideAgg._avg.score) || 0) * rideCount +
          (Number(routeAgg._avg.passengerRating) || 0) * routeCount;
        rating = Number((sum / ratingCount).toFixed(1));
      }
      out[id] = { rating, ratingCount, routeTrips: trips };
    })
  );
  return out;
}

// ---------- Pickup points ----------

async function listPoints({ q, city, lat, lng, limit = 50 } = {}) {
  const where = { isActive: true };
  if (city) where.city = { equals: String(city), mode: 'insensitive' };
  const term = String(q || '').trim();
  if (term) {
    where.OR = [
      { name: { contains: term, mode: 'insensitive' } },
      { city: { contains: term, mode: 'insensitive' } },
      { corridor: { contains: term, mode: 'insensitive' } },
      { address: { contains: term, mode: 'insensitive' } },
    ];
  }
  let points = await prisma.pickupPoint.findMany({ where, orderBy: [{ city: 'asc' }, { name: 'asc' }], take: 500 });
  // Soft match: if exact contains missed (typos like "raiput"), fall back to full list for client filter
  if (term && !points.length) {
    points = await prisma.pickupPoint.findMany({
      where: { isActive: true },
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
      take: 500,
    });
  }
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    points = points
      .map((p) => ({ ...p, distanceKm: Number(haversineKm(Number(lat), Number(lng), p.lat, p.lng).toFixed(1)) }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }
  return points.slice(0, Math.min(Number(limit) || 50, 200));
}

/**
 * Partner fleet / route stops → upsert into PickupPoint catalog for future search.
 * Skips near-duplicates (same name+city or within ~80 m).
 */
async function upsertPartnerPoints(user, stops = []) {
  if (!user?.id) throw bad('Sign in required', 401);
  const rows = Array.isArray(stops) ? stops : [];
  if (!rows.length) return { created: [], reused: [] };

  const created = [];
  const reused = [];
  const nearM = 0.08; // ~80 m

  for (const raw of rows.slice(0, 40)) {
    const name = String(raw?.name || raw?.label || '')
      .trim()
      .slice(0, 120);
    const lat = Number(raw?.lat);
    const lng = Number(raw?.lng);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < 6 || lat > 38 || lng < 68 || lng > 98) continue;

    let city = String(raw?.city || '')
      .trim()
      .slice(0, 120);
    if (!city) {
      const bits = String(raw?.address || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      city = bits.length >= 2 ? bits[bits.length - 2] : bits[0] || 'Local';
      city = city.slice(0, 120);
    }
    const address = raw?.address != null ? String(raw.address).trim().slice(0, 120) || null : null;
    const corridor = raw?.corridor != null ? String(raw.corridor).trim().slice(0, 120) || null : null;
    const state = raw?.state != null ? String(raw.state).trim().slice(0, 120) || null : null;

    // Existing UUID already in catalog
    const existingId = String(raw?.pointId || raw?.id || '');
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(existingId)) {
      const hit = await prisma.pickupPoint.findUnique({ where: { id: existingId } });
      if (hit) {
        reused.push(hit);
        continue;
      }
    }

    const candidates = await prisma.pickupPoint.findMany({
      where: {
        isActive: true,
        OR: [
          { AND: [{ name: { equals: name, mode: 'insensitive' } }, { city: { equals: city, mode: 'insensitive' } }] },
          {
            lat: { gte: lat - 0.01, lte: lat + 0.01 },
            lng: { gte: lng - 0.01, lte: lng + 0.01 },
          },
        ],
      },
      take: 40,
    });

    const near = candidates.find(
      (p) =>
        (p.name.toLowerCase() === name.toLowerCase() && p.city.toLowerCase() === city.toLowerCase()) ||
        haversineKm(lat, lng, p.lat, p.lng) <= nearM
    );
    if (near) {
      reused.push(near);
      continue;
    }

    const point = await prisma.pickupPoint.create({
      data: {
        name,
        city,
        state,
        corridor,
        address,
        lat,
        lng,
        isActive: true,
      },
    });
    created.push(point);
  }

  return { created, reused };
}

// ---------- Publishing ----------

/** Approved PickupPoint UUID — free Places / map pins are not these. */
function isPickupPointId(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(id || '')
  );
}

function freeStopPoint(x) {
  const lat = Number(x.lat);
  const lng = Number(x.lng);
  const name = String(x.name || '').trim();
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !name) return null;
  return {
    id: String(x.pointId || x.id || `free:${lat.toFixed(5)},${lng.toFixed(5)}`),
    name,
    city: x.city ? String(x.city).trim() : null,
    lat,
    lng,
    address: x.address ? String(x.address).trim() : null,
    isFree: true,
  };
}

async function resolveStops(input, s) {
  if (!Array.isArray(input) || input.length < 2) throw bad('Add at least a start and an end point');
  if (input.length > Number(s.maxStops)) throw bad(`A trip can have at most ${s.maxStops} stops`);
  const dbIds = input.map((x) => String(x.pointId || '')).filter((id) => isPickupPointId(id));
  if (new Set(dbIds).size !== dbIds.length) throw bad('Each pickup point can appear only once');
  const points = dbIds.length
    ? await prisma.pickupPoint.findMany({ where: { id: { in: dbIds }, isActive: true } })
    : [];
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  const seenFree = new Set();
  const stops = input.map((x, seq) => {
    const pid = String(x.pointId || '');
    let p = null;
    if (isPickupPointId(pid)) {
      p = byId[pid];
      if (!p) throw bad('Choose a valid stop');
    } else {
      p = freeStopPoint(x);
      if (!p) throw bad('Choose a stop with a name and map location');
      const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
      if (seenFree.has(key)) throw bad('Each stop can appear only once');
      seenFree.add(key);
    }
    return {
      seq,
      point: p,
      offsetMin: seq === 0 ? 0 : Math.round(Number(x.offsetMin)),
      stretchFare: x.fare == null ? null : Math.round(Number(x.fare)),
    };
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
  const rows = Array.isArray(stops) ? stops : [];
  const dbIds = rows.map((x) => String(x.pointId || '')).filter((id) => isPickupPointId(id));
  const points = dbIds.length
    ? await prisma.pickupPoint.findMany({ where: { id: { in: dbIds } } })
    : [];
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  const list = rows.map((x) => {
    const pid = String(x.pointId || '');
    if (isPickupPointId(pid) && byId[pid]) return byId[pid];
    return freeStopPoint(x);
  }).filter(Boolean);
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
    parcel: {
      base: s.parcelBase,
      perKg: s.parcelPerKg,
      perKm: s.parcelPerKm,
      freeDetourKm: parcelFreeDetourKm(s),
      detourMaxKm: parcelDetourMaxKm(s),
    },
    maxAskMarkupPct: Number(s.maxAskMarkupPct) || 0.1,
    flexiblePinRadiusKm: Number(s.flexiblePinRadiusKm) || 3,
    flexiblePinCategories: Array.isArray(s.flexiblePinCategories) ? s.flexiblePinCategories : ['bike', 'auto', 'e-rick'],
    boardRadiusKm: Number(s.boardRadiusKm) || 8,
    hitchRadiusKm: Math.max(0.2, Number(s.hitchRadiusKm) || 1),
    approachNotifyKm: Number(s.approachNotifyKm) || 3,
    nearNowMaxMin: Number(s.nearNowMaxMin) || 30,
    standingFareFactor: Number(s.standingFareFactor) || 0.7,
    maxStanding: Number(s.maxStanding) || 20,
    requestTtlMin: Number(s.requestTtlMin) || 30,
    startWindowMin: startWindowMin(s),
    /** Minutes after due departAt we still send the once-off start push (not early) */
    partnerStartRemindMin: Math.max(1, Number(s.partnerStartRemindMin) || 180),
    lateStartNotifyMin: Number(s.lateStartNotifyMin) || 15,
    softStartEnabled: s.softStartEnabled !== false,
    softStartLeaveRadiusM: Number(s.softStartLeaveRadiusM) || 300,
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
  const slug = String(vehicle.category?.slug || '').toLowerCase();
  const categoryCap = SEAT_CAP_BY_CATEGORY[slug] || Number(s.maxSeats) || 6;
  const registered = Number(vehicle.seats);
  // Prefer this vehicle's registered seats (e.g. bus with 42); else category / settings cap.
  const HARD_MAX = 80; // matches drivers vehicle seats validation
  const cap =
    Number.isFinite(registered) && registered >= 1
      ? Math.min(Math.floor(registered), HARD_MAX)
      : Math.min(Number(s.maxSeats) || 12, categoryCap);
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
        pointId: x.point?.isFree || !isPickupPointId(x.point?.id) ? null : x.point.id,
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
  const goLive = Boolean(body.goLive || body.live);
  const leadMin = goLive ? MIN_LEAD_MIN : SCHEDULE_MIN_LEAD_MIN;
  if (departAt.getTime() < Date.now() + leadMin * 60000) {
    throw bad(
      goLive
        ? `Departure must be at least ${MIN_LEAD_MIN} minutes from now`
        : `Schedule trips at least ${SCHEDULE_MIN_LEAD_MIN} minutes ahead`,
      400,
      goLive ? 'LIVE_LEAD' : 'SCHEDULE_LEAD'
    );
  }
  if (departAt.getTime() > Date.now() + Number(s.publishDaysAhead) * 86400000) throw bad(`You can publish up to ${s.publishDaysAhead} days ahead`);
  const { stops } = await resolveStops(body.stops, s);
  const duration = stops[stops.length - 1].offsetMin;
  const notesRaw = body.notes ? String(body.notes).slice(0, 300) : '';
  const fleetRouteId = body.fleetRouteId ? String(body.fleetRouteId).slice(0, 64) : '';
  const opts = {
    acceptParcels: body.acceptParcels,
    parcelCapacityKg: body.parcelCapacityKg,
    womenOnly: Boolean(body.womenOnly),
    notes: fleetRouteId
      ? [notesRaw, `fleetRoute:${fleetRouteId}`].filter(Boolean).join(' · ').slice(0, 300)
      : (notesRaw || null),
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
        stops: stops.map((x) => ({
          pointId: x.point?.isFree || !isPickupPointId(x.point?.id) ? null : x.point.id,
          name: x.point.name,
          city: x.point.city,
          lat: x.point.lat,
          lng: x.point.lng,
          offsetMin: x.offsetMin,
          fareFromStart: x.fareFromStart,
        })),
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

/**
 * Edit an upcoming SCHEDULED trip (stops / time / seats).
 * Blocked once RUNNING/COMPLETED/CANCELLED. Open bookings block route changes
 * so passengers are not left on removed stops — cancel bookings first.
 */
async function updateTrip(user, id, body = {}) {
  const s = await settingsService.get('routeTrips');
  const driver = await assertPartnerReady(user);
  const trip = await ownTrip(user, id, { vehicle: { include: { category: true } } });
  if (trip.status !== 'SCHEDULED') {
    throw bad('Only upcoming trips that have not started can be edited', 409, 'TRIP_NOT_EDITABLE');
  }
  const open = (trip.bookings || []).filter((b) => OPEN_BOOKING.includes(b.status));
  if (open.length && Array.isArray(body.stops) && body.stops.length) {
    const sameCount = body.stops.length === trip.stops.length;
    const samePoints = sameCount
      && body.stops.every((row, i) => {
        const cur = trip.stops[i];
        const pid = String(row.pointId || '');
        if (isPickupPointId(pid) && cur.pointId) return pid === cur.pointId;
        const lat = Number(row.lat);
        const lng = Number(row.lng);
        return (
          Number.isFinite(lat)
          && Number.isFinite(lng)
          && Math.abs(lat - cur.lat) < 0.00015
          && Math.abs(lng - cur.lng) < 0.00015
        );
      });
    if (!samePoints) {
      throw bad(
        'This trip already has bookings. Cancel them first to change stops or the route.',
        409,
        'TRIP_HAS_BOOKINGS'
      );
    }
  }

  const seats = body.seats != null ? Math.round(Number(body.seats)) : trip.seatsTotal;
  const vehicle = await assertVehicle(driver, body.vehicleId || trip.vehicleId, seats, s);
  const isBus = String(vehicle.category?.slug || '').toLowerCase() === 'bus';
  const standingRaw = body.standingTotal ?? body.standing;
  const standing = isBus
    ? Math.max(
        0,
        Math.round(
          standingRaw != null ? Number(standingRaw) : Number(trip.standingTotal) || 0
        )
      )
    : 0;
  if (isBus && standing > (Number(s.maxStanding) || 20)) {
    throw bad(`Standing capacity cannot exceed ${s.maxStanding} for bus`);
  }

  const departAt = body.departAt != null ? new Date(body.departAt) : trip.departAt;
  if (Number.isNaN(departAt.getTime())) throw bad('Choose the departure date and time');
  if (departAt.getTime() < Date.now() + SCHEDULE_MIN_LEAD_MIN * 60000) {
    throw bad(`Schedule trips at least ${SCHEDULE_MIN_LEAD_MIN} minutes ahead`, 400, 'SCHEDULE_LEAD');
  }
  if (departAt.getTime() > Date.now() + Number(s.publishDaysAhead) * 86400000) {
    throw bad(`You can publish up to ${s.publishDaysAhead} days ahead`);
  }

  const stopInput = Array.isArray(body.stops) && body.stops.length
    ? body.stops
    : trip.stops.map((x) => ({
        pointId: x.pointId,
        name: x.name,
        city: x.city,
        lat: x.lat,
        lng: x.lng,
        offsetMin: x.offsetMin,
        fare: null,
      }));
  const { stops } = await resolveStops(stopInput, s);
  // When reusing existing stops without fares, keep prior fareFromStart if stretch fare omitted
  if (!Array.isArray(body.stops) || !body.stops.length) {
    for (let i = 0; i < stops.length; i += 1) {
      stops[i].fareFromStart = trip.stops[i]?.fareFromStart ?? stops[i].fareFromStart;
      stops[i].offsetMin = trip.stops[i]?.offsetMin ?? stops[i].offsetMin;
    }
  } else if (open.length) {
    // Bookings: keep previous fares if client omitted them (times may still change)
    for (let i = 1; i < stops.length; i += 1) {
      const row = body.stops[i];
      if (row?.fare == null && trip.stops[i] && trip.stops[i - 1]) {
        const prevFare = Number(trip.stops[i].fareFromStart) - Number(trip.stops[i - 1].fareFromStart);
        const b = band(roadKm(stops[i - 1].point, stops[i].point, s), s);
        const fare = Number.isFinite(prevFare) ? prevFare : b.suggested;
        stops[i].fareFromStart = (stops[i - 1].fareFromStart || 0) + fare;
      }
    }
  }

  const duration = stops[stops.length - 1].offsetMin;
  const clash = await overlaps(driver.id, departAt, duration, trip.id);
  if (clash) throw bad(`This overlaps your trip ${clash.tripNumber}`, 409);

  const first = stops[0].point;
  const last = stops[stops.length - 1].point;
  const acceptParcels =
    body.acceptParcels != null ? body.acceptParcels !== false : trip.acceptParcels;
  const parcelCapacityKg =
    body.parcelCapacityKg != null
      ? Math.max(0, Math.min(200, Number(body.parcelCapacityKg) || 20))
      : trip.parcelCapacityKg;
  const notes =
    body.notes != null
      ? body.notes
        ? String(body.notes).slice(0, 300)
        : null
      : trip.notes;
  const departChanged = departAt.getTime() !== trip.departAt.getTime();

  const updated = await prisma.$transaction(async (tx) => {
    await tx.routeTripStop.deleteMany({ where: { tripId: id } });
    return tx.routeTrip.update({
      where: { id },
      data: {
        vehicleId: vehicle.id,
        seatsTotal: seats,
        standingTotal: standing,
        departAt,
        fromCity: first.city,
        toCity: last.city,
        acceptParcels,
        parcelCapacityKg,
        notes,
        routePolyline: null,
        ...(departChanged && {
          partnerStartRemindedAt: null,
          lateStartNotifiedAt: null,
        }),
        stops: {
          create: stops.map((x) => ({
            seq: x.seq,
            pointId: x.point?.isFree || !isPickupPointId(x.point?.id) ? null : x.point.id,
            name: x.point.name,
            city: x.point.city,
            lat: x.point.lat,
            lng: x.point.lng,
            offsetMin: x.offsetMin,
            fareFromStart: x.fareFromStart,
            scheduledAt: new Date(departAt.getTime() + x.offsetMin * 60000),
          })),
        },
      },
      include: { stops: { orderBy: { seq: 'asc' } }, vehicle: { include: { category: true } } },
    });
  });
  return { trip: updated };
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
  const ids = (schedule.stops || []).map((x) => x.pointId).filter((id) => isPickupPointId(id));
  const points = ids.length
    ? await prisma.pickupPoint.findMany({ where: { id: { in: ids } } })
    : [];
  const byId = Object.fromEntries(points.map((p) => [p.id, p]));
  const stops = [];
  for (let seq = 0; seq < (schedule.stops || []).length; seq += 1) {
    const x = schedule.stops[seq];
    let point = isPickupPointId(x.pointId) ? byId[x.pointId] : null;
    if (!point) point = freeStopPoint(x);
    if (!point) return [];
    stops.push({ seq, point, offsetMin: x.offsetMin, fareFromStart: x.fareFromStart });
  }
  if (stops.length < 2) return [];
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

function mapPartnerTrip(t) {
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
    vehicle: {
      model: t.vehicle.model,
      plateNumber: t.vehicle.plateNumber,
      category: t.vehicle.category?.name,
      categorySlug: t.vehicle.category?.slug || null,
    },
    stops: t.stops.map((x) => publicStop(x, t.delayMin)),
  };
}

async function partnerTrips(user, { scope = 'upcoming', limit, skip, from, to } = {}) {
  const driverId = user.driver?.id || '';
  const upcoming = String(scope || 'upcoming') !== 'past';
  const paged = limit != null && String(limit) !== '';
  const take = paged ? Math.min(Math.max(Number(limit) || 20, 1), 50) : 60;
  const offset = Math.max(Number(skip) || 0, 0);
  const departAt = {};
  const fromDate = from ? new Date(from) : null;
  const toDate = to ? new Date(to) : null;
  if (fromDate && !Number.isNaN(fromDate.getTime())) departAt.gte = fromDate;
  if (toDate && !Number.isNaN(toDate.getTime())) departAt.lte = toDate;
  const trips = await prisma.routeTrip.findMany({
    where: {
      driverId,
      status: { in: upcoming ? ['SCHEDULED', 'RUNNING'] : ['COMPLETED', 'CANCELLED'] },
      ...(Object.keys(departAt).length ? { departAt } : {}),
    },
    orderBy: [{ departAt: upcoming ? 'asc' : 'desc' }, { id: upcoming ? 'asc' : 'desc' }],
    skip: offset,
    take: paged ? take + 1 : take,
    include: { stops: { orderBy: { seq: 'asc' } }, bookings: true, vehicle: { include: { category: true } } },
  });
  const hasMore = paged && trips.length > take;
  const page = hasMore ? trips.slice(0, take) : trips;
  const schedules = upcoming && offset === 0
    ? await prisma.routeSchedule.findMany({ where: { driverId, isActive: true }, orderBy: { createdAt: 'desc' } })
    : [];
  return {
    trips: page.map(mapPartnerTrip),
    schedules,
    hasMore,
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
      bookingMode: safe.bookingMode || 'SHARED',
      charterExclusive: Boolean(safe.charterExclusive),
      roundTrip: Boolean(safe.roundTrip),
      requestedPickupAt: safe.requestedPickupAt || null,
      ...charterMoneyView(safe),
      accommodation: safe.accommodation || 'SEAT',
      seats: safe.seats,
      status: safe.status,
      fromSeq: safe.fromSeq,
      toSeq: safe.toSeq,
      name:
        safe.kind === 'PARCEL'
          ? 'Parcel'
          : safe.source === 'OFFLINE'
            ? 'Offline passenger'
            : safe.riderName || byId[safe.customerId]?.name || 'Passenger',
      phone:
        safe.kind === 'PARCEL'
          ? null
          : safe.source === 'OFFLINE'
            ? null
            : safe.riderPhone || byId[safe.customerId]?.phone || null,
      riderPhone: safe.riderPhone || null,
      parcelDesc: undefined,
      parcelWeightKg: safe.parcelWeightKg,
      receiverName: undefined,
      receiverPhone: safe.kind === 'PARCEL' ? safe.receiverPhone : undefined,
      fare: safe.fare,
      commissionPct: safe.commissionPct,
      paymentMethod: safe.paymentMethod,
      paymentStatus: safe.paymentStatus,
      needsCollect:
        (safe.status === 'COMPLETED' && isPostpaidPending(safe)) ||
        (safe.kind === 'PARCEL' && safe.status === 'CONFIRMED' && isPostpaidPending(safe)) ||
        (Boolean(safe.charterExclusive) &&
          charterDue(safe) > 0.009 &&
          ['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(safe.status)),
      selfie: rideSelfieService.routeGate(trip, b, safety),
    };
  };
  const live = trip.bookings.filter((b) => b.status !== 'CANCELLED' && b.status !== 'PENDING_PAYMENT');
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
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    const radius = kind === 'PARCEL' ? parcelMatchRadiusKm(slug, s) : Number(s.boardRadiusKm) || 8;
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
    const delayMin = effectiveDelayMin(t);
    const boardAt = stopEta(best.a, delayMin);
    if (boardAt < start || boardAt >= end || boardAt.getTime() < now + 5 * 60000) continue;
    if (kind === 'PARCEL' && !t.acceptParcels) continue;
    const avail = availability(t, best.a.seq, best.b.seq);
    if (kind === 'PARCEL' && avail.parcelKgLeft < weight) continue;
    const stretchFare = best.b.fareFromStart - best.a.fareFromStart;
    const stretchKm = roadKm(best.a, best.b, s);
    const detour = kind === 'PARCEL'
      ? parcelDetourCharge({ walkA: best.walkA, walkB: best.walkB, categorySlug: slug, s })
      : null;
    if (kind === 'PARCEL' && detour && !detour.offered) continue;
    const parcelTotal = kind === 'PARCEL' ? quotedParcelFare(stretchKm, weight, detour, s) : null;
    results.push({
      tripId: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin,
      womenOnly: t.womenOnly,
      acceptParcels: t.acceptParcels,
      from: publicStop(best.a, delayMin),
      to: publicStop(best.b, delayMin),
      walkToStopKm: Number(best.walkA.toFixed(1)),
      walkFromStopKm: Number(best.walkB.toFixed(1)),
      durationMin: best.b.offsetMin - best.a.offsetMin,
      farePerSeat: stretchFare,
      fareStandingPerSpot: Math.round(stretchFare * (Number(s.standingFareFactor) || 0.7)),
      fare: kind === 'PARCEL' ? parcelTotal : stretchFare * seats,
      parcelFare: parcelTotal,
      parcelDetourSurcharge: detour?.extraFare || 0,
      parcelDetourKm: detour?.extraKm || 0,
      seatsTotal: t.seatsTotal,
      standingTotal: t.standingTotal || 0,
      isBus: isBusTrip(t),
      ...avail,
      route: { from: t.stops[0].name, to: t.stops[t.stops.length - 1].name, stops: t.stops.length },
      partner: { name: t.driver.user?.name || 'Partner', ...ratings[t.driverId] },
      vehicle: {
        make: t.vehicle.make || null,
        modelName: t.vehicle.model || null,
        model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name,
        color: t.vehicle.color,
        category: t.vehicle.category?.name,
      },
    });
  }
  return results.sort((x, y) => new Date(x.from.eta) - new Date(y.from.eta)).slice(0, 40);
}

async function tripForPassenger(user, id, { from, to, kind, weightKg, fromLat, fromLng, toLat, toLng } = {}) {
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
  const delayMin = effectiveDelayMin(t);
  const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
  const walkA = Number.isFinite(Number(fromLat)) && A ? haversineKm(Number(fromLat), Number(fromLng), A.lat, A.lng) : 0;
  const walkB = Number.isFinite(Number(toLat)) && B ? haversineKm(Number(toLat), Number(toLng), B.lat, B.lng) : 0;
  const detour = kind === 'PARCEL'
    ? parcelDetourCharge({ walkA, walkB, categorySlug: slug, s })
    : null;
  const segment = A && B && b > a
    ? {
        fromSeq: a,
        toSeq: b,
        farePerSeat: B.fareFromStart - A.fareFromStart,
        parcelFare: quotedParcelFare(roadKm(A, B, s), weightKg || 1, detour, s),
        parcelBaseFare: parcelFare(roadKm(A, B, s), weightKg || 1, s),
        parcelDetourSurcharge: detour?.extraFare || 0,
        parcelDetourKm: detour?.extraKm || 0,
        ...availability(t, a, b),
        boardable: !A.departedAt && stopEta(A, delayMin).getTime() > Date.now() - 5 * 60000,
      }
    : null;
  return {
    id: t.id,
    tripNumber: t.tripNumber,
    status: t.status,
    delayMin,
    womenOnly: t.womenOnly,
    acceptParcels: t.acceptParcels,
    notes: t.notes,
    seatsTotal: t.seatsTotal,
    standingTotal: t.standingTotal || 0,
    standingFareFactor: Number(s.standingFareFactor) || 0.7,
    isBus: isBusTrip(t),
    stops: t.stops.map((x) => publicStop(x, delayMin)),
    segment,
    kind: kind === 'PARCEL' ? 'PARCEL' : 'SEAT',
    partner: { name: t.driver.user?.name || 'Partner', ...ratings[t.driverId] },
    vehicle: {
      make: t.vehicle.make || null,
      modelName: t.vehicle.model || null,
      model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name,
      color: t.vehicle.color,
      category: t.vehicle.category?.name,
    },
    refundRules: s.refundRules,
  };
}

async function book(user, tripId, body = {}) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const duesService = require('./duesService');
  await duesService.assertPassengerClear(user.id);
  const s = await settingsService.get('routeTrips');
  const kind = body.kind === 'PARCEL' ? 'PARCEL' : 'SEAT';
  /**
   * SHARED — pay per seat (or standing spot) for `seats` (party size).
   * WHOLE_VEHICLE — charter the vehicle for the stretch:
   *   - Corridor (default): seatFare × capacity (empties stay fillable).
   *   - Instant charter (`exclusive` / `charterExclusive`): vehicle must be fully free;
   *     inventory holds seatsTotal; fare is day-hire by distance (category rates), not per seat.
   * STANDING accommodation — bus only; fare = seated × standingFareFactor; no waitlist.
   */
  const bookingMode =
    kind === 'SEAT' && String(body.bookingMode || body.mode || '').toUpperCase() === 'WHOLE_VEHICLE'
      ? 'WHOLE_VEHICLE'
      : 'SHARED';
  const charterExclusive =
    bookingMode === 'WHOLE_VEHICLE' &&
    (body.exclusive === true ||
      body.exclusive === 1 ||
      body.exclusive === '1' ||
      body.charterExclusive === true ||
      body.charterExclusive === 1 ||
      body.charterExclusive === '1' ||
      body.instantWholeVehicle === true ||
      body.instantWholeVehicle === 1 ||
      body.instantWholeVehicle === '1');
  const roundTrip =
    body.roundTrip === true || body.roundTrip === 1 || body.roundTrip === '1';
  let requestedPickupAt = null;
  if (charterExclusive && body.requestedPickupAt) {
    const at = new Date(body.requestedPickupAt);
    if (Number.isNaN(at.getTime())) throw bad('Pickup time is invalid', 400, 'INVALID_PICKUP_TIME');
    requestedPickupAt = at;
  }
  const requestedBillable = Math.max(0, Math.round(Number(body.billableSeats) || 0));
  const fromSeq = Math.round(Number(body.fromSeq));
  const toSeq = Math.round(Number(body.toSeq));
  /** Party size from client; exclusive charter may raise inventory seats inside the lock. */
  const partySeatsIn = kind === 'PARCEL' ? 0 : Math.round(Number(body.seats) || 1);
  if (
    kind === 'SEAT' &&
    !charterExclusive &&
    (partySeatsIn < 1 || partySeatsIn > MAX_SEATS_PER_BOOKING)
  ) {
    throw bad(`Book between 1 and ${MAX_SEATS_PER_BOOKING} seats`);
  }
  if (kind === 'SEAT' && charterExclusive && partySeatsIn < 1) {
    throw bad('Party size must be at least 1');
  }
  const parcel = body.parcel || {};
  if (kind === 'PARCEL') {
    if (!String(parcel.desc || '').trim()) throw bad('Describe what you are sending');
    if (!(Number(parcel.weightKg) > 0) || Number(parcel.weightKg) > 50) throw bad('Parcel weight must be between 0.1 and 50 kg');
    if (!String(parcel.receiverName || '').trim()) throw bad('Enter the receiver’s name');
    if (!/^[6-9]\d{9}$/.test(String(parcel.receiverPhone || '').replace(/\D/g, '').slice(-10))) throw bad('Enter the receiver’s 10-digit mobile');
    const parcelMedia = require('./parcelMediaService');
    const media = parcelMedia.parseIncomingMedia(parcel, user.id);
    parcel.photoUrls = media.photos;
    parcel.videoUrl = media.videoUrl;
  }

  const result = await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, tripId);
    if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('This trip is no longer taking bookings', 409);
    if (trip.driver.userId === user.id) throw bad('You cannot book your own trip');
    const A = trip.stops[fromSeq];
    const B = trip.stops[toSeq];
    if (!A || !B || toSeq <= fromSeq) throw bad('Choose where you board and where you get off');
    const hitchKmBook = Math.max(0.2, Number(s.hitchRadiusKm) || 1);
    const pickupLat = Number(body.pickupLat ?? body.flexiblePickupLat);
    const pickupLng = Number(body.pickupLng ?? body.flexiblePickupLng);
    const nearLiveVehicle =
      trip.status === 'RUNNING'
      && Number.isFinite(trip.currentLat)
      && Number.isFinite(trip.currentLng)
      && Number.isFinite(pickupLat)
      && Number.isFinite(pickupLng)
      && haversineKm(pickupLat, pickupLng, trip.currentLat, trip.currentLng) <= hitchKmBook;
    // Live hitch: partner may have tapped Depart on a 2-stop trip while still beside the passenger
    const hitchJoinOk =
      nearLiveVehicle
      && !B.arrivedAt
      && A.seq < B.seq;
    if (!hitchJoinOk) {
      if (A.departedAt || stopEta(A, effectiveDelayMin(trip)).getTime() < Date.now() - 5 * 60000) {
        throw bad('This trip has already left that stop', 409);
      }
      if (!canBookBoardStop(trip, A)) {
        throw bad(
          A.departedAt
            ? 'This bus has already left this stop — boarding here is closed'
            : 'This bus is already at this stop — new bookings are closed here',
          409
        );
      }
    }
    if (kind === 'PARCEL' && !trip.acceptParcels) throw bad('This trip does not carry parcels');
    if (isTruckTrip(trip) && kind === 'PARCEL') {
      throw bad('Book this truck as whole-vehicle transport', 400, 'TRUCK_CHARTER_ONLY');
    }
    if (isTruckTrip(trip) && !(bookingMode === 'WHOLE_VEHICLE' && charterExclusive)) {
      throw bad('Trucks are booked as exclusive whole-vehicle transport', 400, 'TRUCK_CHARTER_ONLY');
    }
    if (trip.womenOnly && user.customer?.gender !== 'FEMALE') {
      throw bad('This trip is women-only. Set your gender to Female in Profile to book.', 403);
    }
    /**
     * Schedule / shared seats product:
     * - Bus SCHEDULED SHARED → direct inventory book (no partner accept).
     * - Bike / auto / car (etc.) SHARED → corridor seat request only; partner must accept.
     * Whole-vehicle charter still books directly for every category.
     */
    if (
      kind === 'SEAT' &&
      bookingMode === 'SHARED' &&
      trip.status === 'SCHEDULED' &&
      !isBusTrip(trip)
    ) {
      throw bad(
        'Send a seat request for this vehicle — the partner must accept first',
        409,
        'REQUIRES_PARTNER_ACCEPT'
      );
    }
    if (kind === 'SEAT') {
      const dup = trip.bookings.find((b) => b.customerId === user.customer.id && b.kind === 'SEAT' && OPEN_BOOKING.includes(b.status));
      if (dup) throw bad(`You already have booking ${dup.code} on this trip`, 409);
    }

    const avail = availability(trip, fromSeq, toSeq);
    const standCap = standingCapacity(trip, avail, s);
    const accommodation = kind === 'SEAT'
      ? resolveAccommodation(trip, body.accommodation || (body.withoutSeat ? 'STANDING' : 'SEAT'), {
          seatsLeft: avail.seatsLeft,
          standingWhenSeatsEmpty: s.standingWhenSeatsEmpty !== false,
        })
      : 'SEAT';
    if (accommodation === 'STANDING' && bookingMode === 'WHOLE_VEHICLE') {
      throw bad('Whole-vehicle booking is for seats only', 400);
    }

    const seatsTotal = Math.max(1, Number(trip.seatsTotal) || 1);
    /** Inventory seats held on this stretch. */
    let seats = partySeatsIn;
    let billableSeats = partySeatsIn;

    if (bookingMode === 'WHOLE_VEHICLE' && charterExclusive) {
      if (avail.seatsLeft < seatsTotal) {
        throw bad('This vehicle isn’t fully free for whole-vehicle booking', 409);
      }
      // Lock the full coach so no other passenger can join this stretch.
      seats = seatsTotal;
      const preferred = requestedBillable > 0 ? requestedBillable : seatsTotal;
      billableSeats = Math.min(Math.max(1, preferred), Math.max(seatsTotal, avail.seatsLeft));
    } else if (bookingMode === 'WHOLE_VEHICLE') {
      seats = partySeatsIn;
      // Corridor charter fare: full stretch capacity; inventory only holds party size.
      billableSeats = Math.max(seats, avail.seatsLeft, seatsTotal);
    }

    let status = 'CONFIRMED';
    if (kind === 'SEAT' && accommodation === 'STANDING') {
      if (standCap.standingLeft < seats) {
        throw bad(
          standCap.standingLeft
            ? `Only ${standCap.standingLeft} spot(s) left without a seat on this stretch`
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
    const stretchKmOneWay = roadKm(A, B, s);
    let fare;
    if (kind === 'PARCEL') {
      const catSlug = String(trip.vehicle?.category?.slug || '').toLowerCase();
      const pLat = Number(body.pickupLat ?? body.fromLat);
      const pLng = Number(body.pickupLng ?? body.fromLng);
      const dLat = Number(body.dropLat ?? body.toLat);
      const dLng = Number(body.dropLng ?? body.toLng);
      const walkA = Number.isFinite(pLat) && Number.isFinite(pLng) ? haversineKm(pLat, pLng, A.lat, A.lng) : 0;
      const walkB = Number.isFinite(dLat) && Number.isFinite(dLng) ? haversineKm(dLat, dLng, B.lat, B.lng) : 0;
      const detour = parcelDetourCharge({ walkA, walkB, categorySlug: catSlug, s });
      if (!detour.offered) {
        throw bad('Pickup or drop is too far from this route for a parcel handover', 400, 'PARCEL_DETOUR_TOO_FAR');
      }
      fare = quotedParcelFare(stretchKmOneWay, parcel.weightKg, detour, s);
    } else if (bookingMode === 'WHOLE_VEHICLE' && charterExclusive) {
      // Day-hire whole vehicle: category distance fare for billed km (×2 if round trip).
      const billKm = Math.max(0.5, stretchKmOneWay * (roundTrip ? 2 : 1));
      const cat = trip.vehicle?.category || {};
      const multi = isOutstation({
        fromCity: A.city,
        toCity: B.city,
        distanceKm: billKm,
      });
      const quoted = fareFor(cat, multi ? 'MULTI_CITY' : 'CITY_RIDE', billKm, {
        openDestination: true,
      });
      const fallback = Math.round(
        Math.max(
          Number(cat.minFare) || Number(s.minSeatFare) || 50,
          billKm * (Number(cat.perKmRate) || Number(s.seatRatePerKm) || 5)
        )
      );
      fare = Math.max(1, Math.round(Number(quoted) || fallback));
    } else if (bookingMode === 'WHOLE_VEHICLE') {
      fare = seatFare * billableSeats;
      if (roundTrip) fare = fare * 2;
    } else if (accommodation === 'STANDING') {
      fare = Math.round(seatFare * seats * standingFactor);
    } else {
      fare = seatFare * seats;
    }

    // Optional coupon (same Coupon table / one-use rules as city rides)
    let discountAmt = 0;
    let couponCode = null;
    let couponId = null;
    if (body.couponCode && kind === 'SEAT') {
      const rideService = require('./rideService');
      const { discountAmt: d, coupon } = await rideService.resolveCoupon(
        body.couponCode,
        fare,
        user.customer.id
      );
      discountAmt = d;
      couponCode = coupon?.code || null;
      couponId = coupon?.id || null;
      fare = Number((fare - discountAmt).toFixed(2));
    }

    let code = randomCode(6);
    while (await tx.routeBooking.findUnique({ where: { code } })) code = randomCode(6);

    // Seats / charter: prepaid WALLET hold or captured UPI. Parcels: sender pays at handover.
    const pay = String(body.paymentMethod || (kind === 'PARCEL' ? 'CASH' : 'WALLET')).toUpperCase();
    if (!['WALLET', 'CASH', 'UPI'].includes(pay)) throw bad('Choose Wallet, Cash or UPI');
    const parcelPayAtHandover = kind === 'PARCEL';
    const prepaidPolicy = await duesService.getPassengerPolicy();
    if (!parcelPayAtHandover && prepaidPolicy.requirePrepaidRouteBookings) {
      await duesService.assertRoutePrepaid(pay);
    }
    const prepaidUpi = !parcelPayAtHandover && prepaidPolicy.requirePrepaidRouteBookings && pay === 'UPI';
    const intendedStatus = status;
    if (prepaidUpi) status = 'PENDING_PAYMENT';
    const walletPay = !parcelPayAtHandover && pay === 'WALLET';
    const charterDeposit = Boolean(charterExclusive);
    const payPlan = String(body.payPlan || (body.payFull ? 'FULL' : 'DEPOSIT')).toUpperCase();
    const chargeNow = charterDeposit ? charterChargeNow(fare, payPlan) : round2(fare);
    const depositPct = charterDeposit ? (payPlan === 'FULL' ? 100 : CHARTER_DEPOSIT_PCT) : 0;
    const cargoNote = charterDeposit && body.cargoNote
      ? String(body.cargoNote).trim().slice(0, 200)
      : null;
    if (parcelPayAtHandover && pay === 'WALLET') {
      let wallet = await tx.wallet.findUnique({ where: { userId: user.id } });
      if (!wallet) wallet = await tx.wallet.create({ data: { userId: user.id, balance: 0 } });
      if (Number(wallet.balance) < fare) {
        throw bad(`Wallet balance ₹${Number(wallet.balance)} is low for this parcel (₹${fare}). Top up or pay by cash.`, 402, 'INSUFFICIENT_BALANCE');
      }
    }

    if (couponId && !prepaidUpi) {
      const cRow = await tx.coupon.findUnique({ where: { id: couponId }, select: { usageLimit: true } });
      const claimed = await tx.coupon.updateMany({
        where: {
          id: couponId,
          ...(cRow?.usageLimit != null ? { usedCount: { lt: cRow.usageLimit } } : {}),
        },
        data: { usedCount: { increment: 1 } },
      });
      if (!claimed.count) throw bad('Coupon usage limit reached', 409);
    }

    const booking = await tx.routeBooking.create({
      data: {
        code,
        tripId: trip.id,
        customerId: user.customer.id,
        kind,
        source: 'APP',
        bookingMode,
        charterExclusive,
        roundTrip,
        requestedPickupAt,
        accommodation,
        fromSeq,
        toSeq,
        seats,
        fare,
        couponCode,
        discountAmt,
        commissionPct: Number(s.commissionPct) || 0,
        status,
        boardingOtp: otp4(),
        depositPct: parcelPayAtHandover ? 0 : depositPct,
        amountPaid: walletPay ? chargeNow : 0,
        amountDue: parcelPayAtHandover
          ? 0
          : walletPay
            ? round2(Math.max(0, fare - chargeNow))
            : round2(fare),
        cargoNote,
        ...(kind === 'PARCEL' && {
          parcelDesc: String(parcel.desc).trim().slice(0, 120),
          parcelWeightKg: Number(parcel.weightKg),
          receiverName: String(parcel.receiverName).trim().slice(0, 60),
          receiverPhone: String(parcel.receiverPhone).replace(/\D/g, '').slice(-10),
          receiverCode: otp4(),
          parcelPhotoUrls: parcel.photoUrls || [],
          parcelVideoUrl: parcel.videoUrl || null,
        }),
        paymentMethod: pay,
        paymentStatus: walletPay ? 'HELD' : 'PENDING',
      },
    });
    if (walletPay) {
      await walletTx(tx, user.id, -chargeNow, {
        type: 'RIDE_DEBIT',
        reference: `RB:${booking.id}`,
        notes:
          bookingMode === 'WHOLE_VEHICLE'
            ? `Route trip ${trip.tripNumber} · whole vehicle${roundTrip ? ' · round trip' : ''} · ${A.name} → ${B.name}`
            : accommodation === 'STANDING'
              ? `Route trip ${trip.tripNumber} · without seat · ${A.name} → ${B.name}`
              : `Route trip ${trip.tripNumber} · ${A.name} → ${B.name}`,
      });
    }
    return {
      booking,
      trip,
      A,
      B,
      bookingMode,
      seats,
      accommodation,
      charterExclusive,
      roundTrip,
      partySeats: partySeatsIn,
      intendedStatus,
      joinWaitlist: Boolean(body.joinWaitlist),
      couponId,
      chargeNow,
      payPlan: charterDeposit ? payPlan : 'FULL',
    };
  });

  if (result.booking.status === 'PENDING_PAYMENT') {
    const prepaid = require('./prepaidPayService');
    const chargeNow = round2(result.chargeNow || result.booking.fare);
    const order = await prepaid.createPrepaidOrder(
      user.id,
      chargeNow,
      prepaid.ROUTE_PREPAID,
      result.booking.id,
      {
        intendedStatus: result.intendedStatus,
        joinWaitlist: result.joinWaitlist,
        couponId: result.couponId || null,
        chargeNow,
        payPlan: result.payPlan || 'FULL',
      }
    );
    return {
      needsPayment: true,
      bookingId: result.booking.id,
      status: 'PENDING_PAYMENT',
      fare: result.booking.fare,
      chargeNow,
      amountDue: round2(Math.max(0, result.booking.fare - chargeNow)),
      ...order,
    };
  }

  const {
    booking,
    trip,
    A,
    B,
    bookingMode: mode,
    seats: heldSeats,
    accommodation: acc,
    charterExclusive: exclusive,
    roundTrip: isRound,
    partySeats,
  } = result;
  if (booking.status === 'CONFIRMED') {
    notifyPartner(
      trip,
      kind === 'PARCEL'
        ? 'New parcel booking'
        : mode === 'WHOLE_VEHICLE'
          ? exclusive
            ? 'Whole-vehicle charter'
            : 'Whole-vehicle booking'
          : acc === 'STANDING'
            ? 'Standing booking'
            : 'New seat booking',
      kind === 'PARCEL'
        ? `${booking.parcelWeightKg} kg parcel ${A.name} → ${B.name}`
        : mode === 'WHOLE_VEHICLE'
          ? exclusive
            ? `Charter${isRound ? ' (round trip)' : ''} · ${partySeats || 1} travelling · ${A.name} → ${B.name} · vehicle locked`
            : `Whole vehicle (${heldSeats} travelling) ${A.name} → ${B.name} · empty seats still fillable`
          : acc === 'STANDING'
            ? `${heldSeats} without seat ${A.name} → ${B.name}`
            : `${heldSeats} seat(s) ${A.name} → ${B.name}`,
      { bookingId: booking.id }
    );
  }
  return bookingView(booking.id, user);
}

async function claimCouponTx(tx, couponId) {
  if (!couponId) return;
  const cRow = await tx.coupon.findUnique({ where: { id: couponId }, select: { usageLimit: true } });
  const claimed = await tx.coupon.updateMany({
    where: {
      id: couponId,
      ...(cRow?.usageLimit != null ? { usedCount: { lt: cRow.usageLimit } } : {}),
    },
    data: { usedCount: { increment: 1 } },
  });
  if (!claimed.count) throw bad('Coupon usage limit reached', 409);
}

async function confirmCharterBalancePayment(payment, booking, user) {
  const prepaid = require('./prepaidPayService');
  if (!booking.charterExclusive) {
    await prepaid.refundCaptured({ payment, amount: payment.amount, notes: 'Not a charter booking' });
    throw bad('This payment cannot be applied', 409);
  }
  if (charterDue(booking) <= 0.009) return bookingView(booking.id, user);
  const due = charterDue(booking);
  if (round2(payment.amount) + 0.009 < due) {
    await prepaid.refundCaptured({ payment, amount: payment.amount, notes: 'Charter balance amount mismatch' });
    throw bad('Payment amount does not match the remaining fare', 409);
  }
  const updated = await prisma.routeBooking.update({
    where: { id: booking.id },
    data: {
      amountPaid: round2(booking.fare),
      amountDue: 0,
      balanceMethod: 'UPI',
      balanceRazorpayPaymentId: payment.razorpayPaymentId || null,
    },
  });
  await prisma.$transaction(async (tx) => {
    await prepaid.postPrepaidCapture(tx, {
      bookingId: updated.id,
      fare: payment.amount,
      code: `${updated.code}-BAL`,
      ref: `${updated.id}:BAL`,
    });
  });
  const trip = await prisma.routeTrip.findUnique({
    where: { id: updated.tripId },
    include: { driver: true },
  });
  if (trip && updated.status === 'COMPLETED' && trip.status === 'COMPLETED') {
    await prisma.$transaction((tx) => releaseTx(tx, trip, updated));
  }
  return bookingView(updated.id, user);
}

/** Passenger pays the remaining charter fare (Wallet or UPI). Cash is collected by the partner. */
async function payCharterBalance(user, id, body = {}) {
  const booking = await ownBooking(user, id);
  if (!booking.charterExclusive) throw bad('This booking has no remaining charter fare', 409);
  if (!['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(booking.status)) {
    throw bad('This booking can no longer be paid', 409);
  }
  const due = charterDue(booking);
  if (!(due > 0.009)) return bookingView(booking.id, user);
  const pay = String(body.paymentMethod || 'WALLET').toUpperCase();
  if (pay === 'WALLET') {
    await prisma.$transaction(async (tx) => {
      const row = await tx.routeBooking.findUnique({ where: { id: booking.id } });
      const left = charterDue(row);
      if (!(left > 0.009)) return;
      await walletTx(tx, user.id, -left, {
        type: 'RIDE_DEBIT',
        reference: `RBB:${row.id}`,
        notes: `Remaining fare · ${row.code}`,
      });
      await tx.routeBooking.update({
        where: { id: row.id },
        data: { amountPaid: round2(row.fare), amountDue: 0, balanceMethod: 'WALLET' },
      });
    });
    const fresh = await prisma.routeBooking.findUnique({ where: { id: booking.id } });
    const trip = await prisma.routeTrip.findUnique({
      where: { id: booking.tripId },
      include: { driver: true },
    });
    if (fresh && trip && fresh.status === 'COMPLETED' && trip.status === 'COMPLETED') {
      await prisma.$transaction((tx) => releaseTx(tx, trip, fresh));
    }
    return bookingView(booking.id, user);
  }
  if (pay === 'UPI') {
    const prepaid = require('./prepaidPayService');
    const order = await prepaid.createPrepaidOrder(
      user.id,
      due,
      prepaid.ROUTE_PREPAID,
      booking.id,
      { kind: 'CHARTER_BALANCE', chargeNow: due }
    );
    return {
      needsPayment: true,
      bookingId: booking.id,
      fare: due,
      chargeNow: due,
      ...order,
    };
  }
  throw bad('Pay the remaining fare with Wallet or UPI. Cash is collected by the partner.', 400, 'PREPAID_REQUIRED');
}

/** After Razorpay capture: lock seats (or waitlist) and hold the prepaid UPI fare. */
async function confirmPrepaidBooking(payment) {
  const prepaid = require('./prepaidPayService');
  const booking = await prisma.routeBooking.findUnique({ where: { id: String(payment.referenceId || '') } });
  const user = await prisma.user.findUnique({
    where: { id: payment.userId },
    include: { customer: true, driver: true },
  });
  if (!booking || !user?.customer) {
    await prepaid.refundCaptured({ payment, amount: payment.amount, notes: 'Booking missing after pay' });
    throw bad('Booking not found', 404, 'NOT_FOUND');
  }
  const payloadEarly = payment.payload && typeof payment.payload === 'object' ? payment.payload : {};
  if (payloadEarly.kind === 'CHARTER_BALANCE') {
    return confirmCharterBalancePayment(payment, booking, user);
  }
  if (['CONFIRMED', 'WAITLIST', 'BOARDED', 'COMPLETED'].includes(booking.status) && booking.paymentStatus === 'HELD') {
    return bookingView(booking.id, user);
  }
  if (booking.status !== 'PENDING_PAYMENT') {
    await prepaid.refundBookingHold(
      { ...booking, razorpayPaymentId: payment.razorpayPaymentId },
      payment.amount,
      'Booking no longer payable'
    );
    throw bad('This booking can no longer be confirmed', 409, 'BOOKING_NOT_CANCELLABLE');
  }

  const payload = payment.payload && typeof payment.payload === 'object' ? payment.payload : {};
  const joinWaitlist = Boolean(payload.joinWaitlist);
  let lockedOut;
  try {
    lockedOut = await prisma.$transaction(async (tx) => {
      const trip = await lockTrip(tx, booking.tripId);
      const row = trip.bookings.find((b) => b.id === booking.id);
      if (!row) throw bad('Booking not found', 404, 'NOT_FOUND');
      if (['CONFIRMED', 'WAITLIST'].includes(row.status) && row.paymentStatus === 'HELD') {
        return { booking: row, trip, already: true };
      }
      if (row.status !== 'PENDING_PAYMENT') throw bad('This booking can no longer be confirmed', 409);

      let next = payload.intendedStatus === 'WAITLIST' ? 'WAITLIST' : 'CONFIRMED';
      if (row.kind === 'SEAT') {
        const acc = String(row.accommodation || 'SEAT').toUpperCase();
        if (acc === 'STANDING') {
          const s = await settingsService.get('routeTrips');
          const standCap = standingCapacity(trip, availability(trip, row.fromSeq, row.toSeq), s);
          if (standCap.standingLeft < row.seats) throw bad('No space without a seat on this stretch', 409);
        } else {
          const left = availability(trip, row.fromSeq, row.toSeq).seatsLeft;
          if (left < row.seats) {
            if (joinWaitlist || next === 'WAITLIST') next = 'WAITLIST';
            else throw bad(left ? `Only ${left} seat(s) left on this stretch` : 'This stretch is full.', 409);
          } else {
            next = 'CONFIRMED';
          }
        }
      } else if (row.kind === 'PARCEL') {
        const leftKg = availability(trip, row.fromSeq, row.toSeq).parcelKgLeft;
        if (leftKg < Number(row.parcelWeightKg)) throw bad(`Only ${leftKg} kg parcel space left on this stretch`, 409);
      }

      await claimCouponTx(tx, payload.couponId);
      const chargeNow = round2(payload.chargeNow || payment.amount || row.fare);
      const updated = await tx.routeBooking.update({
        where: { id: row.id },
        data: {
          status: next,
          paymentStatus: 'HELD',
          razorpayPaymentId: payment.razorpayPaymentId,
          amountPaid: chargeNow,
          amountDue: round2(Math.max(0, Number(row.fare) - chargeNow)),
        },
      });
      await prepaid.postPrepaidCapture(tx, { bookingId: updated.id, fare: chargeNow, code: updated.code });
      return { booking: updated, trip, already: false };
    });
  } catch (e) {
    await prisma.routeBooking.updateMany({
      where: { id: booking.id, status: 'PENDING_PAYMENT' },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'SYSTEM', cancelReason: 'Payment captured but seats unavailable', paymentStatus: 'REFUNDED', refundAmt: payment.amount },
    });
    await prepaid.refundBookingHold(
      { ...booking, razorpayPaymentId: payment.razorpayPaymentId, paymentMethod: 'UPI' },
      payment.amount,
      'Seats unavailable after payment'
    );
    throw e;
  }

  const confirmed = lockedOut.booking;
  const trip = lockedOut.trip;
  if (!lockedOut.already && confirmed.status === 'CONFIRMED') {
    const A = trip.stops[confirmed.fromSeq];
    const B = trip.stops[confirmed.toSeq];
    notifyPartner(
      trip,
      confirmed.kind === 'PARCEL' ? 'New parcel booking' : 'New seat booking',
      confirmed.kind === 'PARCEL'
        ? `${confirmed.parcelWeightKg} kg parcel ${A?.name} → ${B?.name}`
        : `${confirmed.seats} seat(s) ${A?.name} → ${B?.name}`,
      { bookingId: confirmed.id }
    );
  }
  return bookingView(confirmed.id, user);
}

async function expirePendingPayments() {
  const prepaid = require('./prepaidPayService');
  const cutoff = new Date(Date.now() - prepaid.PREPAID_TTL_MIN * 60000);
  const stale = await prisma.routeBooking.findMany({
    where: { status: 'PENDING_PAYMENT', createdAt: { lt: cutoff } },
    take: 80,
  });
  for (const b of stale) {
    await prisma.routeBooking.updateMany({
      where: { id: b.id, status: 'PENDING_PAYMENT' },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: 'SYSTEM',
        cancelReason: 'Payment not completed',
        paymentStatus: 'CANCELLED',
      },
    });
    await prisma.payment.updateMany({
      where: { purpose: prepaid.ROUTE_PREPAID, referenceId: b.id, status: 'PENDING' },
      data: { status: 'FAILED' },
    });
    if (b.kind === 'PARCEL') {
      require('./parcelTrackLinkService')
        .onRouteBookingEnded(b.id, { status: 'CANCELLED' })
        .catch(() => {});
    }
  }
  return stale.length;
}

function refundFor(booking, boardAt, rules) {
  const paid = charterPaid(booking);
  if (booking.status === 'WAITLIST') return { refund: paid, pct: 100, fee: 0, label: 'Waitlisted bookings get a full refund' };
  const hours = (new Date(boardAt).getTime() - Date.now()) / 3600000;
  const rule = (Array.isArray(rules) ? rules : [])
    .slice()
    .sort((a, b) => b.minHours - a.minHours)
    .find((r) => hours >= Number(r.minHours));
  if (!rule) return { refund: 0, pct: 0, fee: 0, label: 'No refund this close to departure' };
  const refund = Math.max(0, round2((paid * Number(rule.refundPct)) / 100 - Number(rule.fee || 0)));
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
  if (isUnpaidParcel(booking) || (booking.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(booking.paymentMethod))) {
    return {
      fare: booking.fare,
      refund: 0,
      pct: 0,
      fee: 0,
      label: booking.kind === 'PARCEL' ? 'No charge — parcel payment is taken at handover' : 'No wallet charge — cash/UPI was never collected',
      boardAt: stopEta(stop, trip.delayMin),
    };
  }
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
    const unpaid = isUnpaidParcel(booking) || (booking.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(booking.paymentMethod));
    const r = unpaid
      ? { refund: 0, pct: 0, fee: 0, label: 'No charge — parcel payment is taken at handover' }
      : refundFor(booking, stop.scheduledAt, s.refundRules);
    await tx.routeBooking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: 'CUSTOMER',
        cancelReason: reason ? String(reason).slice(0, 200) : null,
        refundAmt: r.refund,
        ...(unpaid && { paymentStatus: 'CANCELLED' }),
      },
    });
    if (booking.couponCode) {
      await tx.coupon.updateMany({
        where: { code: booking.couponCode, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    }
    if (!unpaid) {
      await refundTx(tx, booking, r.refund, `Refund · ${trip.tripNumber} · ${booking.code}`);
      if (booking.kind === 'PARCEL' && booking.paymentStatus === 'RELEASED' && r.refund > 0) {
        await walletTx(tx, trip.driver.userId, -r.refund, {
          type: 'REFUND',
          reference: `RBP:${booking.id}`,
          notes: `Parcel cancel refund · ${booking.code}`,
          driverId: trip.driverId,
          allowNegative: true,
        });
      }
    }
    // The cancellation fee stays with the platform; the non-refunded share goes to the partner
    const partnerShare = unpaid ? 0 : round2((charterPaid(booking) * (100 - r.pct)) / 100);
    if (partnerShare > 0) {
      await releaseTx(tx, trip, booking, partnerShare);
    } else if (!unpaid) {
      await tx.routeBooking.update({ where: { id: booking.id }, data: { paymentStatus: 'REFUNDED' } });
    }
    const promoted = booking.status === 'CONFIRMED' ? await promoteWaitlistTx(tx, trip.id) : [];
    return { r, trip, booking, promoted };
  }, ROUTE_TX);
  if (out.r.refund > 0) {
    await flushPrepaidRefunds([{ booking: out.booking, amount: out.r.refund, note: `Refund · ${out.trip.tripNumber} · ${out.booking.code}` }]);
  }
  require('./parcelTrackLinkService')
    .onRouteBookingEnded(out.booking.id, { status: 'CANCELLED' })
    .catch(() => {});
  if (out.booking.status === 'CONFIRMED') {
    notifyPartner(out.trip, 'Booking cancelled', `${out.booking.code} cancelled by the passenger`, { bookingId: out.booking.id });
  }
  notifyPromoted(out.promoted);
  return { refund: out.r.refund, label: out.r.label };
}

/**
 * Passenger: partner never reached the agreed stop.
 * Full refund, booking cancelled. Same wait + GPS rules as city-ride partner no-show.
 */
async function passengerReportPartnerNoShow(user, id, { lat, lng } = {}) {
  const customerId = user?.customer?.id;
  if (!customerId) throw bad('Booking not found', 404, 'NOT_FOUND');
  const mine = await prisma.routeBooking.findFirst({ where: { id, customerId } });
  if (!mine) throw bad('Booking not found', 404, 'NOT_FOUND');
  if (mine.status !== 'CONFIRMED') {
    throw bad('Partner no-show is only before they arrive at the stop', 409, 'PARTNER_NO_SHOW_TOO_LATE');
  }

  const plat = Number(lat);
  const plng = Number(lng);
  if (!Number.isFinite(plat) || !Number.isFinite(plng)) {
    throw bad('Share your location at the agreed stop', 400, 'PARTNER_NO_SHOW_LOCATION');
  }

  const ridesCfg = await settingsService.get('rides');
  const trip = await prisma.routeTrip.findUnique({
    where: { id: mine.tripId },
    include: { stops: { orderBy: { seq: 'asc' } }, driver: true },
  });
  const stop = trip?.stops?.find((s) => s.seq === mine.fromSeq) || trip?.stops?.[mine.fromSeq];
  if (!trip || !stop) throw bad('Booking not found', 404, 'NOT_FOUND');
  if (!['SCHEDULED', 'RUNNING'].includes(trip.status)) {
    throw bad('Partner no-show is only before they arrive at the stop', 409, 'PARTNER_NO_SHOW_TOO_LATE');
  }
  if (stop.arrivedAt || stop.departedAt || mine.boardedAt) {
    throw bad('Partner no-show is only before they arrive at the stop', 409, 'PARTNER_NO_SHOW_TOO_LATE');
  }

  const presentKm = Number(ridesCfg.passengerPresentKm) || 0.25;
  const dist = haversineKm(plat, plng, stop.lat, stop.lng);
  if (dist > presentKm) {
    throw bad(
      `Go to the agreed stop (within ${Math.round(presentKm * 1000)} m) to report partner no-show`,
      409,
      'PARTNER_NO_SHOW_TOO_FAR',
      { meters: Math.round(presentKm * 1000) }
    );
  }

  const bookedAt = mine.createdAt ? new Date(mine.createdAt).getTime() : 0;
  const startedAt = trip.startedAt ? new Date(trip.startedAt).getTime() : 0;
  const boardAt = stop.scheduledAt ? new Date(stop.scheduledAt).getTime() : 0;
  const responseSec = Math.max(60, Number(ridesCfg.acceptResponseSec) || 90);
  const minWaitMs = (responseSec + 180) * 1000;
  const readyAt = Math.max(bookedAt || 0, startedAt || 0, boardAt || 0);
  if (readyAt && Date.now() < readyAt + minWaitMs) {
    const left = Math.max(1, Math.ceil((readyAt + minWaitMs - Date.now()) / 60000));
    throw bad(`Wait about ${left} more min for your partner before reporting`, 409, 'PARTNER_NO_SHOW_WAIT', {
      minutes: left,
    });
  }

  const unpaid =
    isUnpaidParcel(mine) ||
    (mine.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(mine.paymentMethod));
  const refundAmt = unpaid ? 0 : charterPaid(mine);

  const out = await prisma.$transaction(async (tx) => {
    const locked = await lockTrip(tx, mine.tripId);
    const booking = locked.bookings.find((b) => b.id === mine.id);
    if (!booking || booking.status !== 'CONFIRMED') {
      throw bad('This booking can no longer be cancelled', 409, 'CANCEL_NOT_ALLOWED');
    }
    const lockedStop = locked.stops.find((s) => s.seq === booking.fromSeq) || locked.stops[booking.fromSeq];
    if (lockedStop?.arrivedAt || lockedStop?.departedAt || booking.boardedAt) {
      throw bad('Partner no-show is only before they arrive at the stop', 409, 'PARTNER_NO_SHOW_TOO_LATE');
    }
    await tx.routeBooking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: 'CUSTOMER',
        cancelReason: 'Partner not coming',
        refundAmt,
        paymentStatus: unpaid ? 'CANCELLED' : refundAmt > 0 ? 'REFUNDED' : booking.paymentStatus,
      },
    });
    if (booking.couponCode) {
      await tx.coupon.updateMany({
        where: { code: booking.couponCode, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    }
    if (!unpaid && refundAmt > 0) {
      await refundTx(tx, booking, refundAmt, `Refund · ${locked.tripNumber} · ${booking.code}`);
    }
    const promoted = await promoteWaitlistTx(tx, locked.id);
    return { booking, trip: locked, promoted };
  }, ROUTE_TX);

  if (refundAmt > 0) {
    await flushPrepaidRefunds([
      { booking: out.booking, amount: refundAmt, note: `Refund · ${out.trip.tripNumber} · ${out.booking.code}` },
    ]);
  }
  require('./parcelTrackLinkService')
    .onRouteBookingEnded(out.booking.id, { status: 'CANCELLED' })
    .catch(() => {});
  if (out.trip.driverId) {
    require('./rideReliabilityService')
      .addPartnerStrike(out.trip.driverId, 'Partner not coming')
      .catch(() => {});
  }
  notifyPartner(out.trip, 'Booking cancelled', `${out.booking.code} cancelled — partner not coming`, {
    bookingId: out.booking.id,
  });
  notifyPromoted(out.promoted);
  return { id: out.booking.id, status: 'CANCELLED', refund: refundAmt };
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
  notifyBookings(
    list,
    'Booking confirmed',
    (b) => `Your waitlisted booking ${b.code} on ${b.tripNumber} is now confirmed.`,
    {},
    {
      titleKey: 'notify.route.bookingConfirmed.title',
      bodyKey: 'notify.route.bookingConfirmed.body',
      vars: (b) => ({ code: b.code, tripNumber: b.tripNumber }),
    }
  ).catch(() => {});
}

async function bookingView(id, user) {
  const parcelTrack = require('./parcelTrackService');
  let booking = await prisma.routeBooking.findFirst({
    where: { id, ...(user?.customer?.id ? { customerId: user.customer.id } : { id: '__none__' }) },
  });
  let asReceiver = false;
  if (!booking && user) {
    const byId = await prisma.routeBooking.findUnique({ where: { id } });
    if (byId && parcelTrack.isRouteParcelReceiver(byId, user)) {
      const s = String(byId.status || '').toUpperCase();
      if (s === 'BOARDED' || s === 'COMPLETED' || (s === 'CANCELLED' && byId.boardedAt)) {
        booking = byId;
        asReceiver = true;
      }
    }
  }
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
  const showContact =
    !asReceiver &&
    ['CONFIRMED', 'BOARDED'].includes(booking.status) &&
    ['SCHEDULED', 'RUNNING'].includes(t.status);
  /** Receiver sees partner once parcel is boarded / trip running; sender same as before */
  const showPartnerToReceiver =
    asReceiver &&
    (['BOARDED'].includes(booking.status) || ['RUNNING', 'COMPLETED'].includes(t.status));
  /** Own completed/cancelled booking — Trip details may show plate + partner rating */
  const showReceiptMeta =
    showContact ||
    showPartnerToReceiver ||
    ['COMPLETED', 'CANCELLED'].includes(booking.status);
  const waitlistPosition = booking.status === 'WAITLIST'
    ? t.bookings.sort((a, b) => a.createdAt - b.createdAt).findIndex((w) => w.id === booking.id) + 1
    : null;
  const ratings = await partnerRatings([t.driverId]);
  const safety = await rideSelfieService.safetyCfg();
  const { passengerSelfieUrl: _ps, ...safeBooking } = booking;
  const delayMin = effectiveDelayMin(t);
  const from = publicStop(A, delayMin);
  const to = publicStop(B, delayMin);
  const stretchKm = A && B ? roadKm(A, B, { roadFactor: 1.25 }) : 0;
  const distanceKm = stretchKm > 0 ? Number(stretchKm.toFixed(1)) : null;
  let durationMin = null;
  if (booking.boardedAt && booking.completedAt) {
    durationMin = Math.max(1, Math.round((new Date(booking.completedAt) - new Date(booking.boardedAt)) / 60000));
  } else if (A?.offsetMin != null && B?.offsetMin != null && B.offsetMin > A.offsetMin) {
    durationMin = Math.max(1, B.offsetMin - A.offsetMin);
  } else if (from?.eta && to?.eta) {
    const a = new Date(from.eta).getTime();
    const b = new Date(to.eta).getTime();
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
      durationMin = Math.max(1, Math.round((b - a) / 60000));
    }
  }
  return {
    ...safeBooking,
    ...charterMoneyView(booking),
    boardingOtp:
      !asReceiver && ['CONFIRMED', 'BOARDED'].includes(booking.status) ? booking.boardingOtp : null,
    receiverCode:
      asReceiver && ['CONFIRMED', 'BOARDED'].includes(booking.status) ? booking.receiverCode : null,
    waitlistPosition: asReceiver ? null : waitlistPosition,
    selfie: asReceiver ? null : rideSelfieService.routeGate(t, booking, safety),
    distanceKm,
    durationMin,
    rated: booking.passengerRating != null && booking.passengerRating >= 1,
    rating: booking.passengerRating ?? null,
    parcelRole: asReceiver ? 'receiver' : 'sender',
    trip: {
      id: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin,
      departAt: t.departAt,
      womenOnly: t.womenOnly,
      stops: t.stops.map((x) => publicStop(x, delayMin)),
      location: t.status === 'RUNNING' && t.currentLat != null ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt } : null,
      nextStop: next ? { seq: next.seq, name: next.name, etaMin: nextStopEtaMin } : null,
    },
    from,
    to,
    partner: {
      name: t.driver.user?.name || 'Partner',
      phone: showContact || showPartnerToReceiver ? t.driver.user?.phone : null,
      rating: ratings[t.driverId]?.rating ?? null,
      fareNegotiable: t.driver?.fareNegotiable !== false,
    },
    vehicle: {
      model: [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ') || t.vehicle.category?.name,
      color: t.vehicle.color,
      plateNumber: showReceiptMeta ? t.vehicle.plateNumber : null,
      category: t.vehicle.category?.name,
      categorySlug: t.vehicle.category?.slug,
    },
  };
}

/** Passenger rates a completed route / live-seat booking (Success screen). */
async function rateBooking(user, id, { score, review } = {}) {
  const n = Math.round(Number(score));
  if (!(n >= 1 && n <= 5)) throw bad('Score must be 1 to 5');
  const booking = await prisma.routeBooking.findFirst({
    where: { id, customerId: user.customer?.id || '' },
  });
  if (!booking) throw bad('Booking not found', 404);
  if (booking.status !== 'COMPLETED') throw bad('You can rate after the trip is completed', 409);
  const text = review != null ? String(review).trim().slice(0, 500) : null;
  const updated = await prisma.routeBooking.update({
    where: { id: booking.id },
    data: {
      passengerRating: n,
      passengerReview: text || null,
    },
    select: { id: true, passengerRating: true, passengerReview: true },
  });
  return {
    id: updated.id,
    score: updated.passengerRating,
    review: updated.passengerReview,
    rated: true,
  };
}

async function myBookings(user) {
  const rows = await prisma.routeBooking.findMany({
    // APP = direct book · CORRIDOR = seat ask / invite accept (partner offline stays off this list)
    where: {
      customerId: user.customer?.id || '',
      source: { in: ['APP', 'CORRIDOR'] },
      status: { not: 'PENDING_PAYMENT' },
    },
    orderBy: { createdAt: 'desc' },
    take: 60,
    include: {
      trip: {
        include: {
          stops: { orderBy: { seq: 'asc' } },
          vehicle: { include: { category: true } },
        },
      },
    },
  });
  return rows.map((b) => {
    const from = publicStop(b.trip.stops[b.fromSeq], b.trip.delayMin);
    const to = publicStop(b.trip.stops[b.toSeq], b.trip.delayMin);
    const stretchKm =
      from && to ? roadKm(from, to, { roadFactor: 1.25 }) : 0;
    const distanceKm = stretchKm > 0 ? Number(stretchKm.toFixed(1)) : null;
    let durationMin = null;
    if (b.boardedAt && b.completedAt) {
      durationMin = Math.max(1, Math.round((new Date(b.completedAt) - new Date(b.boardedAt)) / 60000));
    } else if (from?.offsetMin != null && to?.offsetMin != null && to.offsetMin > from.offsetMin) {
      durationMin = Math.max(1, to.offsetMin - from.offsetMin);
    }
    return {
      id: b.id,
      code: b.code,
      kind: b.kind,
      seats: b.seats,
      fare: b.fare,
      discountAmt: b.discountAmt,
      status: b.status,
      source: b.source,
      paymentMethod: b.paymentMethod,
      paymentStatus: b.paymentStatus,
      refundAmt: b.refundAmt,
      createdAt: b.createdAt,
      boardedAt: b.boardedAt,
      completedAt: b.completedAt,
      cancelledAt: b.cancelledAt,
      cancelledBy: b.cancelledBy,
      cancelReason: b.cancelReason,
      passengerRating: b.passengerRating,
      passengerReview: b.passengerReview,
      rated: b.passengerRating != null && b.passengerRating >= 1,
      rating: b.passengerRating ?? null,
      distanceKm,
      durationMin,
      tripNumber: b.trip.tripNumber,
      tripStatus: b.trip.status,
      category: b.trip.vehicle?.category?.name || null,
      categorySlug: b.trip.vehicle?.category?.slug || null,
      vehicle: {
        model: [b.trip.vehicle?.make, b.trip.vehicle?.model].filter(Boolean).join(' ') || b.trip.vehicle?.category?.name,
        category: b.trip.vehicle?.category?.name,
        categorySlug: b.trip.vehicle?.category?.slug,
        plateNumber: b.trip.vehicle?.plateNumber || null,
      },
      from,
      to,
      requestedPickupAt: b.requestedPickupAt || null,
      ...charterMoneyView(b),
      charterExclusive: Boolean(b.charterExclusive),
    };
  });
}

// ---------- Running the trip (partner) ----------

/** Shared SCHEDULED → RUNNING transition (manual Start + soft-start). */
async function beginRunning(trip, { lat, lng } = {}) {
  const id = trip.id;
  // Cache road polyline for hitch matching (1 km to path)
  let routePolyline = trip.routePolyline || null;
  if (!routePolyline && Array.isArray(trip.stops) && trip.stops.length >= 2) {
    try {
      const from = trip.stops[0];
      const to = trip.stops[trip.stops.length - 1];
      const road = await routeService.roadEtaMinutes({
        fromLat: from.lat,
        fromLng: from.lng,
        toLat: to.lat,
        toLng: to.lng,
        rideType: 'MULTI_CITY',
        needPolyline: true,
        preferGoogle: true,
      }).catch(() => null);
      if (road?.polyline) routePolyline = road.polyline;
    } catch {
      /* stop-chain fallback in searchNearNow */
    }
  }

  const startedAt = new Date();
  const gpsOk = Number.isFinite(lat) && Number.isFinite(lng);
  const driverLoc = gpsOk
    ? { currentLat: lat, currentLng: lng, lastLocationAt: startedAt }
    : Number.isFinite(trip.driver?.currentLat) && Number.isFinite(trip.driver?.currentLng)
      ? { currentLat: trip.driver.currentLat, currentLng: trip.driver.currentLng, lastLocationAt: startedAt }
      : Number.isFinite(trip.currentLat) && Number.isFinite(trip.currentLng)
        ? { lastLocationAt: startedAt }
        : trip.stops[0]
          ? { currentLat: trip.stops[0].lat, currentLng: trip.stops[0].lng, lastLocationAt: startedAt }
          : {};
  const baseData = { status: 'RUNNING', startedAt, ...driverLoc };
  try {
    await prisma.$transaction([
      prisma.routeTrip.update({
        where: { id },
        data: routePolyline ? { ...baseData, routePolyline } : baseData,
      }),
      prisma.routeTripStop.update({
        where: { tripId_seq: { tripId: id, seq: 0 } },
        data: { arrivedAt: startedAt },
      }),
    ]);
  } catch (err) {
    // Older Prisma clients / DBs without routePolyline — still start the trip
    const msg = String(err?.message || '');
    if (routePolyline && /routePolyline|Unknown argument/i.test(msg)) {
      await prisma.$transaction([
        prisma.routeTrip.update({ where: { id }, data: baseData }),
        prisma.routeTripStop.update({
          where: { tripId_seq: { tripId: id, seq: 0 } },
          data: { arrivedAt: startedAt },
        }),
      ]);
    } else {
      throw err;
    }
  }
  notifyBookings(
    (trip.bookings || []).filter((b) => b.status === 'CONFIRMED'),
    'Your route trip has started',
    (b) => `Trip ${trip.tripNumber} is on the way. Be at ${trip.stops[b.fromSeq].name} on time.`,
    {},
    {
      titleKey: 'notify.route.tripStarted.title',
      bodyKey: 'notify.route.tripStarted.body',
      vars: (b) => ({
        tripNumber: trip.tripNumber,
        stop: trip.stops[b.fromSeq]?.name || '',
      }),
    }
  ).catch(() => {});
}

async function start(user, id) {
  const trip = await ownTrip(user, id, {
    vehicle: { include: { category: true } },
    stops: { orderBy: { seq: 'asc' } },
  });
  if (trip.status !== 'SCHEDULED') {
    throw bad('This trip has already started or ended', 409, 'TRIP_ALREADY_STARTED');
  }
  const s = await settingsService.get('routeTrips');
  if (!canStartByDepartAt(trip, s)) {
    throw bad(
      'Start the trip at or after the scheduled departure time',
      400,
      'TRIP_START_TOO_EARLY'
    );
  }
  const running = await prisma.routeTrip.findFirst({ where: { driverId: trip.driverId, status: 'RUNNING', id: { not: trip.id } } });
  if (running) {
    throw bad(`Finish trip ${running.tripNumber} first`, 409, 'OTHER_TRIP_RUNNING');
  }
  await rideSelfieService.assertRouteTripCanStart(trip);
  await beginRunning(trip);
  return manifest(user, id);
}

/**
 * Soft-start (all vehicle categories): after departure time, if partner GPS has
 * left the origin while still SCHEDULED, transition like manual Start.
 * Fail quietly on selfie / other-trip gates so the partner Start button remains
 * the source of truth. Live corridor map / standing remain bus-only on clients.
 */
async function trySoftStart(trip, lat, lng, s) {
  if (s?.softStartEnabled === false) return false;
  if (!trip || trip.status !== 'SCHEDULED') return false;
  if (!canStartByDepartAt(trip, s)) return false;
  const origin = Array.isArray(trip.stops) ? trip.stops[0] : null;
  if (!origin || !Number.isFinite(origin.lat) || !Number.isFinite(origin.lng)) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  const radiusM = Math.max(50, Number(s?.softStartLeaveRadiusM) || 300);
  const distM = haversineKm(lat, lng, origin.lat, origin.lng) * 1000;
  if (distM < radiusM) return false;

  try {
    await rideSelfieService.assertRouteTripCanStart(trip);
  } catch {
    return false;
  }
  const running = await prisma.routeTrip.findFirst({
    where: { driverId: trip.driverId, status: 'RUNNING', id: { not: trip.id } },
    select: { id: true },
  });
  if (running) return false;

  try {
    await beginRunning(trip, { lat, lng });
    return true;
  } catch (e) {
    console.warn('[routeTrips] soft-start', trip.id, e.message);
    return false;
  }
}

function nextStop(trip) {
  return trip.stops.find((x) => !x.arrivedAt || (!x.departedAt && x.seq < trip.stops.length - 1));
}

async function arrive(user, id, seq) {
  const trip = await ownTrip(user, id);
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409, 'TRIP_NOT_RUNNING');
  const stop = trip.stops[Number(seq)];
  if (!stop) throw bad('Stop not found', 404, 'STOP_NOT_FOUND');
  const expected = nextStop(trip);
  if (stop.arrivedAt) throw bad('Already marked arrived here', 409, 'STOP_ALREADY_ARRIVED');
  if (!expected || expected.seq !== stop.seq) {
    throw bad(`Depart ${expected?.name || 'the previous stop'} first`, 409, 'STOP_OUT_OF_ORDER');
  }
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
  notifyBookings(
    out.filter((b) => b.customerId),
    'You have arrived',
    (b) => `Thanks for travelling with Path Mitra. Booking ${b.code} is complete.`,
    {},
    {
      titleKey: 'notify.route.arrived.title',
      bodyKey: 'notify.route.arrived.body',
      vars: (b) => ({ code: b.code }),
    }
  ).catch(() => {});
  return manifest(user, id);
}

async function depart(user, id, seq) {
  const trip = await ownTrip(user, id);
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409, 'TRIP_NOT_RUNNING');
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
      const unpaid = isUnpaidParcel(b) || isPostpaidPending(b);
      await tx.routeBooking.update({
        where: { id: b.id },
        data: { status: 'NO_SHOW', ...(unpaid && { paymentStatus: 'CANCELLED' }) },
      });
      // Wallet-held no-shows settle; unpaid parcel / cash/UPI never collected — no commission
      if (!unpaid) await releaseTx(tx, locked, b);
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
      if (!postpaidPending) await refundTx(tx, b, charterPaid(b) || b.fare, `Waitlist refund · ${locked.tripNumber} · ${b.code}`);
    }
    const shouldNotify = delayMin >= 15 && delayMin - locked.delayNotifiedMin >= 10;
    await tx.routeTrip.update({ where: { id }, data: { delayMin, ...(shouldNotify && { delayNotifiedMin: delayMin }) } });
    const downstream = shouldNotify
      ? locked.bookings.filter((b) => b.fromSeq > stop.seq && ['CONFIRMED', 'WAITLIST'].includes(b.status))
      : [];
    return { noShows, expired, downstream, tripNumber: locked.tripNumber, stops: locked.stops };
  });
  await flushPrepaidRefunds(
    out.expired
      .filter((b) => !isPostpaidPending(b))
      .map((b) => ({ booking: b, amount: b.fare, note: `Waitlist refund · ${out.tripNumber} · ${b.code}` }))
  );
  for (const b of out.noShows || []) {
    if (b.kind === 'PARCEL') {
      require('./parcelTrackLinkService')
        .onRouteBookingEnded(b.id, { status: 'NO_SHOW' })
        .catch(() => {});
    }
  }
  for (const b of out.expired || []) {
    if (b.kind === 'PARCEL') {
      require('./parcelTrackLinkService')
        .onRouteBookingEnded(b.id, { status: 'CANCELLED' })
        .catch(() => {});
    }
  }
  notifyBookings(
    out.expired,
    'Waitlist not confirmed',
    (b) => `No seat freed up on ${out.tripNumber}. ₹${b.fare} refunded to your original payment method.`,
    {},
    {
      titleKey: 'notify.route.waitlistExpired.title',
      bodyKey: 'notify.route.waitlistExpired.body',
      vars: (b) => ({ tripNumber: out.tripNumber, fare: b.fare }),
    }
  ).catch(() => {});
  notifyBookings(
    out.downstream,
    'Your ride is running late',
    (b) =>
      `Trip ${out.tripNumber} is about ${delayMin} min late. New time at ${out.stops[b.fromSeq].name}: ${hhmm(new Date(out.stops[b.fromSeq].scheduledAt.getTime() + delayMin * 60000))}.`,
    {},
    {
      titleKey: 'notify.route.delayed.title',
      bodyKey: 'notify.route.delayed.body',
      vars: (b) => ({
        tripNumber: out.tripNumber,
        delayMin,
        stop: out.stops[b.fromSeq]?.name || '',
        time: hhmm(new Date(out.stops[b.fromSeq].scheduledAt.getTime() + delayMin * 60000)),
      }),
    }
  ).catch(() => {});
  return manifest(user, id);
}

async function board(user, id, { otp, bookingId }) {
  const trip = await ownTrip(user, id, { vehicle: { include: { category: true } } });
  if (trip.status !== 'RUNNING') throw bad('Start the trip first', 409, 'TRIP_NOT_RUNNING');
  const code = String(otp || '').trim();
  const booking = trip.bookings.find((b) => b.status === 'CONFIRMED' && (bookingId ? b.id === bookingId : true) && b.boardingOtp === code);
  if (!booking) throw bad('Code does not match any waiting booking', 404, 'BOARDING_OTP_INVALID');
  const stop = trip.stops[booking.fromSeq];
  if (!stop.arrivedAt) {
    throw bad(`This passenger boards at ${stop.name}`, 409, 'STOP_NOT_ARRIVED');
  }
  await rideSelfieService.assertRouteBookingCanBoard(trip, booking);
  if (booking.kind === 'PARCEL') {
    await prisma.$transaction(async (tx) => {
      const locked = await lockTrip(tx, id);
      const row = locked.bookings.find((b) => b.id === booking.id);
      if (!row || row.status !== 'CONFIRMED') throw bad('Code does not match any waiting booking', 404, 'BOARDING_OTP_INVALID');
      if (!isParcelPaid(row)) {
        if (String(row.paymentMethod || '').toUpperCase() !== 'WALLET') {
          throw bad('Collect parcel payment from the sender at handover', 409, 'COLLECT_PARCEL_PAYMENT');
        }
        const customer = await tx.customer.findUnique({ where: { id: row.customerId } });
        if (!customer?.userId) throw bad('Customer not found', 404);
        await walletTx(tx, customer.userId, -row.fare, {
          type: 'RIDE_DEBIT',
          reference: `RB:${row.id}`,
          notes: `Parcel ${row.code} · paid at handover`,
        });
        await tx.routeBooking.update({
          where: { id: row.id },
          data: { status: 'BOARDED', boardedAt: new Date(), paymentStatus: 'HELD' },
        });
        return;
      }
      await tx.routeBooking.update({ where: { id: row.id }, data: { status: 'BOARDED', boardedAt: new Date() } });
    });
    notifyParcelBoarded(booking).catch(() => {});
    return manifest(user, id);
  }
  await prisma.routeBooking.update({ where: { id: booking.id }, data: { status: 'BOARDED', boardedAt: new Date() } });
  return manifest(user, id);
}

async function notifyParcelBoarded(booking) {
  if (!booking?.id || String(booking.kind || '').toUpperCase() !== 'PARCEL') return;
  const row = await prisma.routeBooking.findUnique({
    where: { id: booking.id },
    include: { customer: { select: { userId: true } } },
  });
  if (!row) return;
  require('./notificationService')
    .notifyParcelReceiver(
      { ...row, customer: { userId: row.customer?.userId || null }, customerId: row.customerId },
      'onTheWay'
    )
    .catch(() => {});
}

async function deliverParcel(user, id, bookingId, { receiverCode }) {
  const trip = await ownTrip(user, id);
  const booking = trip.bookings.find((b) => b.id === bookingId && b.kind === 'PARCEL');
  if (!booking) throw bad('Parcel not found', 404, 'NOT_FOUND');
  if (booking.status !== 'BOARDED') throw bad('Pick up the parcel first', 409, 'PARCEL_NOT_BOARDED');
  if (!trip.stops[booking.toSeq].arrivedAt) {
    throw bad(`Deliver at ${trip.stops[booking.toSeq].name}`, 409, 'STOP_NOT_ARRIVED');
  }
  if (String(receiverCode || '').trim() !== booking.receiverCode) {
    throw bad('Receiver code does not match', 400, 'RECEIVER_CODE_INVALID');
  }
  const completedAt = new Date();
  await prisma.$transaction(async (tx) => {
    const locked = await lockTrip(tx, id);
    await tx.routeBooking.update({ where: { id: booking.id }, data: { status: 'COMPLETED', completedAt } });
    await settleCompletedBooking(tx, locked, booking);
  });
  require('./parcelTrackLinkService')
    .onRouteBookingEnded(booking.id, { status: 'COMPLETED', completedAt })
    .catch(() => {});
  notifyBookings(
    [booking],
    'Parcel delivered',
    `Your parcel ${booking.code} was delivered to ${booking.receiverName}.`,
    {},
    {
      titleKey: 'notify.route.parcelDelivered.title',
      bodyKey: 'notify.route.parcelDelivered.body',
      vars: () => ({ code: booking.code, receiverName: booking.receiverName || '' }),
    }
  ).catch(() => {});
  prisma.customer
    .findUnique({ where: { id: booking.customerId }, select: { userId: true } })
    .then((customer) =>
      require('./notificationService').notifyParcelReceiver(
        { ...booking, customer: { userId: customer?.userId || null }, customerId: booking.customerId },
        'delivered'
      )
    )
    .catch(() => {});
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
        commissionPct: Number(s.commissionPct) || 0,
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
  const wholeVehicle =
    q.wholeVehicle === true || q.wholeVehicle === 1 || q.wholeVehicle === '1' || q.wholeVehicle === 'true';
  const seats = wholeVehicle
    ? 1
    : Math.max(1, Math.min(MAX_SEATS_PER_BOOKING, Math.round(Number(q.seats) || 1)));
  const seatingTypeWanted = String(q.seatingType || '').trim().toUpperCase() || null;
  const accommodationWanted = String(q.accommodation || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  const categorySlug = String(q.categorySlug || q.category || '').trim().toLowerCase() || null;
  const liveOnly = q.liveOnly === true || q.liveOnly === '1' || q.liveOnly === 1;
  const hitchKm = Math.max(0.2, Number(s.hitchRadiusKm) || 1);
  const radius = liveOnly ? hitchKm : (Number(s.boardRadiusKm) || 8);
  const maxEta = Math.max(5, Number(s.nearNowMaxMin) || 30);
  const standingFactor = Number(s.standingFareFactor) || 0.7;
  const carSurcharge = Math.max(0, Number(s.carPickupSurcharge) || 0);

  // Prefer RUNNING first — large schedule inventory can otherwise push live trips past `take`
  const { start: dayStart, end: dayEnd } = istDayRange();
  const trips = await prisma.routeTrip.findMany({
    where: liveOnly
      ? { status: 'RUNNING' }
      : {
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
  // Selected corridor From — when device is in the same area, also hitch against it
  const fromAltLat = Number(q.fromLat);
  const fromAltLng = Number(q.fromLng);
  const hasFromAlt = Number.isFinite(fromAltLat) && Number.isFinite(fromAltLng);
  const fromAltNearDevice =
    hasFromAlt && haversineKm(lat, lng, fromAltLat, fromAltLng) <= Math.max(5, hitchKm * 5);
  const hitchPins = [{ lat, lng }];
  if (fromAltNearDevice) hitchPins.push({ lat: fromAltLat, lng: fromAltLng });

  const pickupPt = { lat, lng };
  const dropPt = hasDrop ? { lat: toLat, lng: toLng } : null;

  for (const t of trips) {
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    if (categorySlug && slug !== categorySlug && !(categorySlug === 'car' && slug === 'taxi')) continue;
    if (user.driver && t.driverId === user.driver.id) continue;
    if (t.womenOnly && passengerGender !== 'FEMALE') continue;
    if (seatingTypeWanted) {
      const have = String(t.vehicle?.seatingType || '').toUpperCase();
      const ok =
        seatingTypeWanted === 'SLEEPER'
          ? have.includes('SLEEP')
          : seatingTypeWanted === 'SEATER'
            ? !have.includes('SLEEP') || have.includes('SEAT')
            : have.includes(seatingTypeWanted);
      if (!ok) continue;
    }
    const bus = isBusTrip(t);
    if (accommodationWanted === 'STANDING' && !bus) continue;

    const path = tripPathCoords(t);
    let hitchPick = null;
    let nearVehicleKm = null;
    for (const pin of hitchPins) {
      const pick = path.length >= 2 ? distanceToPolylineKm(pin, path) : null;
      if (pick && (!hitchPick || pick.distanceKm < hitchPick.distanceKm)) hitchPick = pick;
      if (t.status === 'RUNNING' && Number.isFinite(t.currentLat) && Number.isFinite(t.currentLng)) {
        const d = haversineKm(pin.lat, pin.lng, t.currentLat, t.currentLng);
        if (nearVehicleKm == null || d < nearVehicleKm) nearVehicleKm = d;
      }
    }
    const hitchDrop = dropPt && path.length >= 2 ? distanceToPolylineKm(dropPt, path) : null;
    const nearVehicle = nearVehicleKm != null && nearVehicleKm <= hitchKm;
    const vehicleProg =
      t.status === 'RUNNING' && Number.isFinite(t.currentLat) && Number.isFinite(t.currentLng) && path.length >= 2
        ? distanceToPolylineKm({ lat: t.currentLat, lng: t.currentLng }, path).progress
        : 0;

    // Live corridor: ≤ hitchKm of road (or of the live vehicle) and still ahead of vehicle
    if (liveOnly) {
      const pickOk = (hitchPick && hitchPick.distanceKm <= hitchKm) || nearVehicle;
      if (!pickOk) continue;
      if (dropPt && (!hitchDrop || hitchDrop.distanceKm > hitchKm)) continue;
      // Same pin as partner counts as joinable even if GPS noise puts vehicle slightly "ahead"
      if (!nearVehicle) {
        if (hitchPick && dropPt && hitchDrop.progress <= hitchPick.progress + 0.01) continue;
        if (hitchPick && vehicleProg > hitchPick.progress + 0.005) continue;
      }
    }

    let bestBoard = null;
    for (const stop of t.stops) {
      if (stop.departedAt) continue;
      if (stop.seq >= t.stops.length - 1) continue;
      // Close board only after this stop itself has been departed
      if (!canBookBoardStop(t, stop)) continue;
      const walk = haversineKm(lat, lng, stop.lat, stop.lng);
      const walkOk = liveOnly
        ? walk <= Math.max(radius, hitchKm * 2) // nearest stop for boarding seq; hitch already gated by polyline
        : walk <= radius;
      if (!walkOk) continue;
      const etaMin = etaMinutesToStop(t, stop);
      // Live RUNNING trips: allow a slightly wider ETA window so mid-corridor GPS still lists
      const etaCap = t.status === 'RUNNING' ? Math.max(maxEta, 90) : maxEta;
      if (etaMin < 0 || etaMin > etaCap) continue;
      if (!bestBoard || etaMin < bestBoard.etaMin || (etaMin === bestBoard.etaMin && walk < bestBoard.walk)) {
        bestBoard = { stop, walk, etaMin };
      }
    }
    // Hitch live: if no stop within radius but polyline OK, snap to nearest upcoming stop
    if (!bestBoard && liveOnly && hitchPick) {
      for (const stop of t.stops) {
        if (stop.departedAt) continue;
        if (stop.seq >= t.stops.length - 1) continue;
        if (!canBookBoardStop(t, stop)) continue;
        const etaMin = etaMinutesToStop(t, stop);
        if (etaMin < 0) continue;
        const walk = haversineKm(lat, lng, stop.lat, stop.lng);
        if (!bestBoard || walk < bestBoard.walk) bestBoard = { stop, walk, etaMin };
      }
    }
    // Short live trips often mark origin departed while the bike is still nearby.
    // Keep hitch joinable using the corridor board seq (earliest stop before destination).
    if (!bestBoard && liveOnly) {
      const pickOk = nearVehicle || (hitchPick && hitchPick.distanceKm <= hitchKm);
      if (pickOk) {
        const boardStop = t.stops.find((stop) => stop.seq < t.stops.length - 1) || null;
        if (boardStop) {
          const walk =
            nearVehicleKm != null
              ? nearVehicleKm
              : hitchPick
                ? hitchPick.distanceKm
                : haversineKm(lat, lng, boardStop.lat, boardStop.lng);
          bestBoard = { stop: boardStop, walk, etaMin: nearVehicle ? 1 : 3 };
        }
      }
    }
    if (!bestBoard) continue;

    let drop = null;
    if (hasDrop) {
      for (const b of t.stops) {
        if (b.seq <= bestBoard.stop.seq) continue;
        const walkB = haversineKm(toLat, toLng, b.lat, b.lng);
        const walkOk = liveOnly ? true : walkB <= radius;
        if (!walkOk) continue;
        if (!drop || walkB < drop.walk) drop = { stop: b, walk: walkB };
      }
      if (!drop) continue;
    } else {
      drop = { stop: t.stops[t.stops.length - 1], walk: null };
    }

    const avail = availability(t, bestBoard.stop.seq, drop.stop.seq);
    const standCap = standingCapacity(t, avail, s);
    const canSeat = avail.seatsLeft >= seats;
    const canStanding = bus && standCap.standingLeft >= seats;
    if (wholeVehicle) {
      if (avail.seatsLeft < Number(t.seatsTotal || 0)) continue;
    } else {
      if (accommodationWanted === 'STANDING' && !canStanding) continue;
      if (accommodationWanted === 'SEAT' && !canSeat && !(bus && canStanding)) continue;
      // Shared inventory only — hide full vehicles (standing soft-cap when seats empty)
      if (avail.seatsLeft < 1 && !(bus && canStanding)) continue;
    }

    const stretchFare = drop.stop.fareFromStart - bestBoard.stop.fareFromStart;
    const offStopPickup = hitchPick && hitchPick.distanceKm > 0.05;
    const isCar = slug === 'car' || slug === 'taxi';
    const pickupSurcharge = liveOnly && isCar && offStopPickup ? carSurcharge : 0;
    const gpsFresh =
      Number.isFinite(t.currentLat)
      && Number.isFinite(t.currentLng)
      && t.lastLocationAt
      && Date.now() - new Date(t.lastLocationAt).getTime()
        < (t.status === 'RUNNING' ? 2 * 60 * 60_000 : 15 * 60_000);
    const live = t.status === 'RUNNING' || gpsFresh;
    const operatorName = t.vehicle?.operatorName || null;
    const modelBits = [t.vehicle.make, t.vehicle.model].filter(Boolean).join(' ');
    const delayMin = effectiveDelayMin(t);
    const fromPub = publicStop(bestBoard.stop, delayMin);
    const toPub = publicStop(drop.stop, delayMin);

    results.push({
      tripId: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      delayMin,
      nearNow: true,
      live,
      etaMin: bestBoard.etaMin,
      womenOnly: t.womenOnly,
      isDirect: drop.stop.seq - bestBoard.stop.seq === 1,
      from: fromPub,
      to: toPub,
      walkToStopKm: Number(bestBoard.walk.toFixed(1)),
      walkFromStopKm: drop.walk != null ? Number(drop.walk.toFixed(1)) : null,
      hitchPickupKm: hitchPick ? Number(hitchPick.distanceKm.toFixed(2)) : null,
      hitchDropKm: hitchDrop ? Number(hitchDrop.distanceKm.toFixed(2)) : null,
      pickupSurcharge,
      durationMin: Math.max(1, drop.stop.offsetMin - bestBoard.stop.offsetMin),
      farePerSeat: stretchFare + pickupSurcharge,
      fare: {
        publishedPerSeat: stretchFare + pickupSurcharge,
        systemPerSeat: stretchFare,
        maxAskPerSeat: stretchFare + pickupSurcharge,
        pickupSurcharge,
        /** Day-hire rates for whole-vehicle charter (client multiplies by billed km). */
        minFare: Number(t.vehicle?.category?.minFare) || null,
        perKmRate: Number(t.vehicle?.category?.perKmRate) || null,
        outstationSlabs: Array.isArray(t.vehicle?.category?.outstationSlabs)
          ? t.vehicle.category.outstationSlabs
          : null,
      },
      fareStandingPerSpot: Math.round(stretchFare * standingFactor),
      seatsTotal: t.seatsTotal,
      isBus: bus,
      ...avail,
      standingLeft: standCap.standingLeft,
      standingTotal: standCap.standingTotal,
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
          eta: stopEta(x, delayMin),
        })),
      },
      map: {
        path: t.stops.map((x) => ({
          lat: x.lat,
          lng: x.lng,
          name: x.name,
          city: x.city,
          seq: x.seq,
        })),
        pickupApprox: { lat: bestBoard.stop.lat, lng: bestBoard.stop.lng },
        dropApprox: { lat: drop.stop.lat, lng: drop.stop.lng },
      },
      location: gpsFresh
        ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt }
        : null,
      partner: {
        name: operatorName || t.driver.user?.name || 'Partner',
        rating: ratings[t.driverId]?.rating ?? null,
        ratingCount: ratings[t.driverId]?.ratingCount ?? 0,
        routeTrips: ratings[t.driverId]?.routeTrips ?? 0,
        fareNegotiable: t.driver?.fareNegotiable !== false,
      },
      vehicle: {
        make: t.vehicle?.make || null,
        modelName: t.vehicle?.model || null,
        model: modelBits || t.vehicle.category?.name,
        color: t.vehicle.color,
        category: t.vehicle.category?.name,
        categorySlug: t.vehicle.category?.slug,
        plateNumber: bus ? t.vehicle.plateNumber || null : null,
        isAc: t.vehicle.isAc == null ? null : Boolean(t.vehicle.isAc),
        seatingType: t.vehicle.seatingType || null,
        operatorName,
        seats: t.seatsTotal || t.vehicle?.seats || null,
      },
    });
  }

  // Prefer partners who reach the passenger soon AND get them to drop sooner
  // (board ETA + stretch duration), then nearer hitch / vehicle.
  return results
    .sort((x, y) => {
      if (x.live !== y.live) return x.live ? -1 : 1;
      const xArrive =
        (Number.isFinite(Number(x.etaMin)) ? Number(x.etaMin) : 99) +
        (Number.isFinite(Number(x.durationMin)) ? Number(x.durationMin) : 0);
      const yArrive =
        (Number.isFinite(Number(y.etaMin)) ? Number(y.etaMin) : 99) +
        (Number.isFinite(Number(y.durationMin)) ? Number(y.durationMin) : 0);
      if (xArrive !== yArrive) return xArrive - yArrive;
      const xNear = Number(x.hitchPickupKm ?? x.walkToStopKm ?? 99);
      const yNear = Number(y.hitchPickupKm ?? y.walkToStopKm ?? 99);
      if (xNear !== yNear) return xNear - yNear;
      return (Number(x.etaMin) || 0) - (Number(y.etaMin) || 0);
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
  const waitlistRefunds = [];
  const unpickedParcels = [];
  await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, id);
    const now = new Date();
    for (const b of trip.bookings) {
      if (b.kind === 'SEAT' && b.status === 'BOARDED') {
        await tx.routeBooking.update({ where: { id: b.id }, data: { status: 'COMPLETED', completedAt: now } });
        await settleCompletedBooking(tx, trip, b);
      } else if (b.status === 'CONFIRMED') {
        const unpaid = isUnpaidParcel(b) || isPostpaidPending(b);
        await tx.routeBooking.update({
          where: { id: b.id },
          data: { status: 'NO_SHOW', ...(unpaid && { paymentStatus: 'CANCELLED' }) },
        });
        if (b.kind === 'PARCEL') unpickedParcels.push(b.id);
        // Wallet-held no-shows still settle; unpaid parcel / cash/UPI no-shows do not charge the partner
        if (!unpaid) await releaseTx(tx, trip, b);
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
        if (!postpaidPending) {
          await refundTx(tx, b, b.fare, `Waitlist refund · ${trip.tripNumber} · ${b.code}`);
          waitlistRefunds.push({ booking: b, amount: b.fare, note: `Waitlist refund · ${trip.tripNumber} · ${b.code}` });
        }
        if (b.kind === 'PARCEL') unpickedParcels.push(b.id);
      }
    }
    await tx.routeTrip.update({ where: { id }, data: { status: 'COMPLETED', completedAt: now } });
  });
  await flushPrepaidRefunds(waitlistRefunds);
  for (const bookingId of unpickedParcels) {
    require('./parcelTrackLinkService')
      .onRouteBookingEnded(bookingId, { status: 'NO_SHOW' })
      .catch(() => {});
  }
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
      const unpaid = !offline && (isUnpaidParcel(b) || (b.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(b.paymentMethod)));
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
              : unpaid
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
  await flushPrepaidRefunds(
    out.affected
      .filter((b) => b.customerId && b.source !== 'OFFLINE' && b.paymentStatus === 'HELD')
      .map((b) => ({ booking: b, amount: b.fare, note: `Trip cancelled · ${out.trip.tripNumber} · ${b.code}` }))
  );
  const affectedPassengers = out.affected.filter((b) => b.customerId && b.source !== 'OFFLINE');
  notifyBookings(
    affectedPassengers.filter((b) => b.paymentStatus === 'HELD'),
    'Trip cancelled',
    (b) => `Trip ${out.trip.tripNumber} was cancelled. ₹${b.fare} has been refunded to your original payment method.`,
    {},
    {
      titleKey: 'notify.route.tripCancelled.refunded.title',
      bodyKey: 'notify.route.tripCancelled.refunded.body',
      vars: (b) => ({ tripNumber: out.trip.tripNumber, fare: b.fare }),
    }
  ).catch(() => {});
  notifyBookings(
    affectedPassengers.filter((b) => b.paymentStatus !== 'HELD'),
    'Trip cancelled',
    () => `Trip ${out.trip.tripNumber} was cancelled. No wallet charge applied.`,
    {},
    {
      titleKey: 'notify.route.tripCancelled.noCharge.title',
      bodyKey: 'notify.route.tripCancelled.noCharge.body',
      vars: () => ({ tripNumber: out.trip.tripNumber }),
    }
  ).catch(() => {});
  if (by !== 'DRIVER') notifyPartner(out.trip, 'Trip cancelled', `${out.trip.tripNumber} was cancelled${reason ? `: ${reason}` : ''}.`);
  rideSelfieService.purgeForRouteTrip(id).catch((e) => console.warn('[selfie] route purge', e.message));
  for (const b of out.affected) {
    if (b.kind === 'PARCEL') {
      require('./parcelTrackLinkService')
        .onRouteBookingEnded(b.id, { status: 'CANCELLED' })
        .catch(() => {});
    }
  }
  return { cancelled: true, refunded: out.affected.length, penalty: out.charged };
}

async function partnerCancel(user, id, { reason }) {
  await ownTrip(user, id);
  return cancelTrip(id, { by: 'DRIVER', reason, penalty: true });
}

/** Partner cancels one confirmed booking (full wallet refund — partner fault). */
async function partnerCancelBooking(user, bookingId, { reason } = {}) {
  const driverId = user.driver?.id || '';
  const mine = await prisma.routeBooking.findFirst({
    where: { id: bookingId, trip: { driverId } },
    include: { trip: { select: { id: true, tripNumber: true, driverId: true } } },
  });
  if (!mine) throw bad('Booking not found', 404, 'NOT_FOUND');
  const out = await prisma.$transaction(async (tx) => {
    const trip = await lockTrip(tx, mine.tripId);
    const booking = trip.bookings.find((b) => b.id === mine.id);
    if (!booking) throw bad('Booking not found', 404, 'NOT_FOUND');
    if (!['CONFIRMED', 'WAITLIST'].includes(booking.status)) {
      throw bad('This booking can no longer be cancelled', 409, 'BOOKING_NOT_CANCELLABLE');
    }
    const stop = trip.stops[booking.fromSeq];
    if (stop?.departedAt) {
      throw bad('The trip has already left this stop', 409, 'STOP_ALREADY_DEPARTED');
    }
    const unpaid = isUnpaidParcel(booking) || (booking.paymentStatus === 'PENDING' && ['CASH', 'UPI'].includes(booking.paymentMethod));
    const refund = unpaid ? 0 : round2(booking.fare);
    await tx.routeBooking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: 'DRIVER',
        cancelReason: reason ? String(reason).slice(0, 200) : null,
        refundAmt: refund || null,
        ...(unpaid
          ? { paymentStatus: 'CANCELLED' }
          : { paymentStatus: refund > 0 ? 'REFUNDED' : booking.paymentStatus }),
      },
    });
    if (booking.couponCode) {
      await tx.coupon.updateMany({
        where: { code: booking.couponCode, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    }
    if (!unpaid && refund > 0) {
      await refundTx(tx, booking, refund, `Partner cancel · ${trip.tripNumber} · ${booking.code}`);
      if (booking.kind === 'PARCEL' && booking.paymentStatus === 'RELEASED') {
        await walletTx(tx, trip.driver.userId, -refund, {
          type: 'REFUND',
          reference: `RBP:${booking.id}`,
          notes: `Parcel cancel refund · ${booking.code}`,
          driverId: trip.driverId,
          allowNegative: true,
        });
      }
    }
    const promoted = booking.status === 'CONFIRMED' ? await promoteWaitlistTx(tx, trip.id) : [];
    return { trip, booking, refund, promoted };
  });
  if (out.refund > 0) {
    await flushPrepaidRefunds([{ booking: out.booking, amount: out.refund, note: `Partner cancel · ${out.trip.tripNumber} · ${out.booking.code}` }]);
  }
  require('./parcelTrackLinkService')
    .onRouteBookingEnded(out.booking.id, { status: 'CANCELLED' })
    .catch(() => {});
  if (out.booking.customerId) {
    notifyBookings(
      [out.booking],
      'Booking cancelled',
      (b) =>
        `Your booking ${b.code} was cancelled by the partner${reason ? `: ${String(reason).slice(0, 80)}` : ''}.`,
      { bookingId: out.booking.id },
      {
        titleKey: 'notify.route.cancelledPartner.title',
        bodyKey: 'notify.route.cancelledPartner.body',
        vars: (b) => ({ code: b.code }),
      }
    ).catch(() => {});
  }
  notifyPromoted(out.promoted);
  return { cancelled: true, refund: out.refund, code: out.booking.code };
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
      vehicle: { select: { category: { select: { slug: true, name: true } } } },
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
          ...(trip.vehicle?.category?.slug ? { categorySlug: trip.vehicle.category.slug } : {}),
          ...(trip.vehicle?.category?.name || trip.vehicle?.category?.slug
            ? { vehicleCategory: trip.vehicle.category.name || trip.vehicle.category.slug }
            : {}),
          i18nTitleKey: 'notify.route.approaching.title',
          i18nBodyKey: 'notify.route.approaching.body',
          i18nVars: { km: kmLabel, place },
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
  const trip = await prisma.routeTrip.findFirst({
    where: {
      id,
      driverId: user.driver?.id || '',
      status: { in: ['RUNNING', 'SCHEDULED'] },
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: true,
      driver: true,
      vehicle: { include: { category: true } },
    },
  });
  if (!trip) throw bad('No running trip', 404);

  const s = await settingsService.get('routeTrips');
  // Soft-start only at/after departAt (while still SCHEDULED)
  if (trip.status === 'SCHEDULED' && !canStartByDepartAt(trip, s)) {
    return { ok: true };
  }

  lastLoc.set(id, Date.now());
  if (lastLoc.size > 5000) lastLoc.clear();
  const at = new Date();
  await prisma.routeTrip.update({ where: { id }, data: { currentLat: la, currentLng: ln, lastLocationAt: at } });
  io?.to(`routeTrip:${id}`).emit('routeTrip:location', { tripId: id, lat: la, lng: ln, at });

  let status = trip.status;
  if (trip.status === 'SCHEDULED') {
    const started = await trySoftStart({ ...trip, currentLat: la, currentLng: ln }, la, ln, s);
    if (started) status = 'RUNNING';
  }
  if (status === 'RUNNING') {
    // Fire-and-forget — do not slow the location ping
    notifyApproachingPickups(id, la, ln).catch((e) => console.warn('[routeTrips] approach check', id, e.message));
  }
  return { ok: true, status };
}

// ---------- Housekeeping (jobs/maintenance) ----------

/**
 * Partner start remind (all vehicle categories): once when departure time has
 * arrived (now >= departAt) and trip is still SCHEDULED — not before.
 * Push works with app background / killed. Stops after ~partnerStartRemindMin
 * overdue (default 3h) when housekeeping cancels stale trips.
 */
async function remindPartnersToStart(s) {
  const overdueMaxMin = Math.max(15, Number(s.partnerStartRemindMin) || 180);
  const now = Date.now();
  const overdueMaxMs = overdueMaxMin * 60000;
  const rows = await prisma.routeTrip.findMany({
    where: {
      status: 'SCHEDULED',
      partnerStartRemindedAt: null,
      // At or after depart only — never T−N early remind
      departAt: { lte: new Date(now), gte: new Date(now - overdueMaxMs) },
    },
    include: {
      driver: true,
      vehicle: { include: { category: true } },
      stops: { orderBy: { seq: 'asc' }, take: 1 },
    },
    take: 100,
  });
  let reminded = 0;
  for (const t of rows) {
    const claimed = await prisma.routeTrip.updateMany({
      where: { id: t.id, status: 'SCHEDULED', partnerStartRemindedAt: null },
      data: { partnerStartRemindedAt: new Date() },
    });
    if (!claimed.count) continue;
    const fromName = t.stops?.[0]?.name || t.stops?.[0]?.city || '';
    notifyPartner(
      t,
      'Has your trip started?',
      `Trip ${t.tripNumber} was due at ${hhmm(t.departAt)}${fromName ? ` from ${fromName}` : ''}. Open the app and tap Start for live GPS and timing.`,
      {
        event: 'START_REMIND',
        tripNumber: t.tripNumber,
        i18nTitleKey: 'notify.route.startRemind.title',
        i18nBodyKey: 'notify.route.startRemind.body',
        i18nVars: { tripNumber: t.tripNumber, time: hhmm(t.departAt), from: fromName },
      }
    );
    reminded += 1;
  }
  return reminded;
}

/** Passenger T+N late-start: still SCHEDULED past departAt → set delayMin + delayed notify once. */
async function notifyLateStarts(s) {
  const lateMin = Math.max(1, Number(s.lateStartNotifyMin) || 15);
  const now = Date.now();
  const rows = await prisma.routeTrip.findMany({
    where: {
      status: 'SCHEDULED',
      lateStartNotifiedAt: null,
      departAt: { lt: new Date(now - lateMin * 60000) },
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED'] } } },
    },
    take: 100,
  });
  let notified = 0;
  for (const t of rows) {
    const minutesPast = Math.max(0, Math.round((now - t.departAt.getTime()) / 60000));
    const delayMin = Math.max(Number(t.delayMin) || 0, minutesPast);
    const claimed = await prisma.routeTrip.updateMany({
      where: { id: t.id, status: 'SCHEDULED', lateStartNotifiedAt: null },
      data: {
        delayMin,
        lateStartNotifiedAt: new Date(),
        delayNotifiedMin: Math.max(Number(t.delayNotifiedMin) || 0, delayMin),
      },
    });
    if (!claimed.count) continue;
    notifyBookings(
      t.bookings,
      'Your ride is running late',
      (b) =>
        `Trip ${t.tripNumber} is about ${delayMin} min late. New time at ${t.stops[b.fromSeq]?.name || 'your stop'}: ${hhmm(new Date((t.stops[b.fromSeq]?.scheduledAt || t.departAt).getTime() + delayMin * 60000))}.`,
      {},
      {
        titleKey: 'notify.route.delayed.title',
        bodyKey: 'notify.route.delayed.body',
        vars: (b) => ({
          tripNumber: t.tripNumber,
          delayMin,
          stop: t.stops[b.fromSeq]?.name || '',
          time: hhmm(new Date((t.stops[b.fromSeq]?.scheduledAt || t.departAt).getTime() + delayMin * 60000)),
        }),
      }
    ).catch(() => {});
    notified += 1;
  }
  return notified;
}

async function housekeeping() {
  const created = await materializeAll();
  const s = await settingsService.get('routeTrips');
  const partnerReminded = await remindPartnersToStart(s).catch((e) => {
    console.warn('[routeTrips] start remind', e.message);
    return 0;
  });
  const lateStarts = await notifyLateStarts(s).catch((e) => {
    console.warn('[routeTrips] late start', e.message);
    return 0;
  });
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
  const expiredPays = await expirePendingPayments().catch((e) => {
    console.warn('[routeTrips] pending payment expire', e.message);
    return 0;
  });
  return { created, cancelled: stale.length, finished: old.length, partnerReminded, lateStarts, expiredPays };
}

/**
 * Whole-vehicle / charter bookings on this partner’s open trips — Requests list only (no offer popup).
 */
async function partnerCharterInbox(user) {
  const driverId = user.driver?.id;
  if (!driverId) return [];
  const rows = await prisma.routeBooking.findMany({
    where: {
      bookingMode: 'WHOLE_VEHICLE',
      status: { in: ['CONFIRMED', 'WAITLIST', 'BOARDED'] },
      trip: { driverId, status: { in: ['SCHEDULED', 'RUNNING'] } },
    },
    orderBy: { createdAt: 'desc' },
    take: 40,
    include: {
      trip: {
        include: {
          stops: { orderBy: { seq: 'asc' } },
          vehicle: { include: { category: true } },
        },
      },
      customer: { include: { user: { select: { name: true, phone: true } } } },
    },
  });
  return rows.map((b) => {
    const fromStop = b.trip.stops.find((s) => s.seq === b.fromSeq) || b.trip.stops[0];
    const toStop =
      b.trip.stops.find((s) => s.seq === b.toSeq) || b.trip.stops[b.trip.stops.length - 1];
    return {
      id: b.id,
      kind: 'WHOLE_VEHICLE',
      bookingMode: 'WHOLE_VEHICLE',
      charterExclusive: Boolean(b.charterExclusive),
      roundTrip: Boolean(b.roundTrip),
      status: b.status,
      seats: b.seats,
      fare: b.fare,
      paymentMethod: b.paymentMethod,
      paymentStatus: b.paymentStatus,
      createdAt: b.createdAt,
      from: fromStop?.name,
      to: toStop?.name,
      fromSeq: b.fromSeq,
      toSeq: b.toSeq,
      tripId: b.tripId,
      tripNumber: b.trip.tripNumber,
      tripStatus: b.trip.status,
      departAt: b.trip.departAt,
      scheduleId: b.trip.scheduleId || null,
      vehicle: b.trip.vehicle?.category?.name,
      passenger: {
        name: b.riderName || b.customer?.user?.name || 'Passenger',
        phone: b.riderPhone || b.customer?.user?.phone || null,
      },
      riderName: b.riderName || null,
      riderPhone: b.riderPhone || null,
    };
  });
}

module.exports = {
  istDayRange,
  band,
  parcelFare,
  parcelDetourCharge,
  quotedParcelFare,
  isFlexibleParcelCategory,
  parcelMatchRadiusKm,
  legUsage,
  availability,
  refundFor,
  effectiveDelayMin,
  isBusTrip,
  startWindowMin,
  canStartByDepartAt,
  listPoints,
  upsertPartnerPoints,
  partnerRatings,
  quote,
  publish,
  updateTrip,
  materializeSchedule,
  materializeAll,
  stopSchedule,
  partnerTrips,
  partnerCharterInbox,
  manifest,
  search,
  searchNearNow,
  liveBoardSummary,
  etaMinutesToStop,
  canBookBoardStop,
  tripForPassenger,
  book,
  confirmPrepaidBooking,
  payCharterBalance,
  cancelPreview,
  cancelBooking,
  passengerReportPartnerNoShow,
  bookingView,
  rateBooking,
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
  partnerCancelBooking,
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
