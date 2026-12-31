/**
 * Corridor match — passenger intents + request/accept on published route trips.
 * Privacy: no phone until ACCEPTED (plate shown on schedule list). Fare ask ≤ system × (1 + maxAskMarkupPct).
 * Bike/Auto/E-Rick: map pin within flexiblePinRadiusKm; Car/Bus: fixed boarding points only.
 * Pay before inventory lock: WALLET (held on accept) or prepaid UPI (captured at request).
 */
const prisma = require('../config/db');
const settingsService = require('./settingsService');
const notificationService = require('./notificationService');
const ledger = require('./ledgerService');
const outbox = require('./outboxService');
const { haversineKm } = require('../lib/geo');
const routeTripService = require('./routeTripService');
const { appError } = require('../lib/i18n');
const { parseGuestRider } = require('../lib/guestRider');

const bad = (message, status = 400, code = null) => {
  if (code) return appError(code, status, null, message);
  return Object.assign(new Error(message), { status });
};
const PAYMENT_METHODS = ['WALLET', 'CASH', 'UPI'];
const OPEN_BOOKING = ['PENDING_PAYMENT', 'CONFIRMED', 'WAITLIST', 'BOARDED'];
const SEAT_USING = ['CONFIRMED', 'BOARDED'];
const FIXED_POINT_SLUGS = new Set(['car', 'bus', '4-wheeler', 'cab']);
const round2 = (n) => Number(Number(n || 0).toFixed(2));

function randomCode(len, chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
  return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}
const otp4 = () => String(Math.floor(1000 + Math.random() * 9000));

function tripVehicleNotify(trip) {
  const slug = trip?.vehicle?.category?.slug || trip?.vehicle?.categorySlug || null;
  const name = trip?.vehicle?.category?.name || slug;
  return {
    ...(slug ? { categorySlug: String(slug) } : {}),
    ...(name ? { vehicleCategory: String(name) } : {}),
  };
}

async function scheduledRidesOn(driverId) {
  if (!driverId) return true;
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { acceptScheduledRides: true },
  });
  return driver?.acceptScheduledRides !== false;
}

function ymdFromDate(d) {
  const p = (() => {
    const x = new Date(new Date(d).getTime() + 330 * 60000);
    return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, day: x.getUTCDate() };
  })();
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isFlexibleCategory(slug, s) {
  const list = (s.flexiblePinCategories || []).map((x) => String(x).toLowerCase());
  const key = String(slug || '').toLowerCase();
  if (FIXED_POINT_SLUGS.has(key)) return false;
  return list.includes(key) || key.includes('bike') || key.includes('auto') || key.includes('rick');
}

function roadKm(a, b, s) {
  return haversineKm(a.lat, a.lng, b.lat, b.lng) * (Number(s.roadFactor) || 1.25);
}

function systemStretchFare(fromStop, toStop, seats, s) {
  const km = roadKm(fromStop, toStop, s);
  const suggested = Math.max(Number(s.minSeatFare) || 0, Math.round(km * Number(s.seatRatePerKm)));
  return { km: Number(km.toFixed(1)), suggested, fare: suggested * seats };
}

function maxAsk(systemFare, s) {
  return Math.ceil(systemFare * (1 + (Number(s.maxAskMarkupPct) || 0.1)));
}

/** Floor ask so clients cannot undercut system fare (default = 100% of system). */
function minAsk(systemFare, s) {
  const pct = Number(s.minAskFloorPct);
  const floorPct = Number.isFinite(pct) && pct > 0 ? pct : 1;
  return Math.max(1, Math.floor(systemFare * floorPct));
}

function assertAskInBand(ask, systemFare, s) {
  if (!(ask > 0)) throw bad('Enter a valid fare');
  const floor = minAsk(systemFare, s);
  const cap = maxAsk(systemFare, s);
  if (ask < floor) {
    throw bad(`Fare cannot be below ₹${floor} (system ₹${systemFare})`);
  }
  if (ask > cap) {
    throw bad(
      `Fare cannot exceed ₹${cap} (system ₹${systemFare} + ${Math.round((Number(s.maxAskMarkupPct) || 0.1) * 100)}%)`
    );
  }
}

async function walletTx(tx, userId, delta, { type, reference, notes, driverId = null, allowNegative = false }) {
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
  await ledger.postWalletTxn(tx, txn, null);
  await outbox.add(tx, 'socket.user', { userId, event: 'wallet:updated', data: { balance: balanceAfter, txnId: txn.id, type, amount: txn.amount } });
  return txn;
}

function isStandingBooking(b) {
  return b && b.kind !== 'PARCEL' && String(b.accommodation || 'SEAT').toUpperCase() === 'STANDING';
}

function availability(trip, fromSeq, toSeq) {
  // Prefer shared route-trip inventory (seats + standing per leg)
  if (typeof routeTripService.availability === 'function') {
    return routeTripService.availability(trip, fromSeq, toSeq);
  }
  const legs = Math.max(0, trip.stops.length - 1);
  const seats = Array(legs).fill(0);
  const standing = Array(legs).fill(0);
  for (const b of trip.bookings || []) {
    if (!SEAT_USING.includes(b.status) || b.kind === 'PARCEL') continue;
    for (let i = b.fromSeq; i < b.toSeq && i < legs; i += 1) {
      if (isStandingBooking(b)) standing[i] += Math.max(1, Number(b.seats) || 1);
      else seats[i] += b.seats;
    }
  }
  let maxSeats = 0;
  let maxStanding = 0;
  for (let i = fromSeq; i < toSeq; i += 1) {
    maxSeats = Math.max(maxSeats, seats[i] || 0);
    maxStanding = Math.max(maxStanding, standing[i] || 0);
  }
  const standingTotal = Math.max(0, Number(trip.standingTotal) || 0);
  return {
    seatsLeft: Math.max(0, trip.seatsTotal - maxSeats),
    standingLeft: Math.max(0, standingTotal - maxStanding),
    standingTotal,
  };
}

function resolveRequestAccommodation(trip, raw) {
  const acc = String(raw || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  const slug = String(trip?.vehicle?.category?.slug || '').toLowerCase();
  if (acc === 'STANDING') {
    if (slug !== 'bus') throw bad('Travel without a seat is only available on bus trips', 400);
    if (!(Number(trip.standingTotal) > 0)) throw bad('This bus is not offering space without a seat', 409);
  }
  return acc;
}

function rejectCopy(accommodation, rejectCode, reason) {
  if (reason && String(reason).trim()) return String(reason).trim().slice(0, 200);
  if (rejectCode === 'STANDING_UNAVAILABLE' || accommodation === 'STANDING') {
    return 'Space not available without a seat';
  }
  if (rejectCode === 'SEAT_UNAVAILABLE' || accommodation === 'SEAT') {
    return 'Seat not available';
  }
  return 'Request declined';
}

function bestStretch(trip, from, to, radiusKm) {
  let best = null;
  for (const a of trip.stops) {
    if (a.departedAt) continue;
    // RUNNING: board while this stop has not been departed yet
    if (trip.status === 'RUNNING' && !routeTripService.canBookBoardStop(trip, a)) continue;
    const walkA = haversineKm(from.lat, from.lng, a.lat, a.lng);
    if (walkA > radiusKm) continue;
    for (const b of trip.stops) {
      if (b.seq <= a.seq) continue;
      const walkB = haversineKm(to.lat, to.lng, b.lat, b.lng);
      if (walkB > radiusKm) continue;
      if (!best || walkA + walkB < best.cost) best = { a, b, walkA, walkB, cost: walkA + walkB };
    }
  }
  return best;
}

/**
 * Intent category vs trip vehicle.
 * Empty wantSlug = Any vehicle (route partners of every category).
 * Set wantSlug = only that category (plus car↔taxi).
 * Never used alone — caller must also require a covering scheduled stretch.
 */
function categoryMatchesWant(wantSlug, trip) {
  const want = String(wantSlug || '')
    .trim()
    .toLowerCase();
  if (!want) return true;
  const slug = String(trip?.vehicle?.category?.slug || '').toLowerCase();
  const name = String(trip?.vehicle?.category?.name || '').toLowerCase();
  if (!slug && !name) return false;
  if (slug === want || name === want) return true;
  if (slug.includes(want) || name.includes(want)) return true;
  // car / taxi treated as one family for targeted cab asks
  if ((want === 'car' || want === 'taxi') && (slug === 'car' || slug === 'taxi' || name.includes('taxi') || name.includes('cab'))) {
    return true;
  }
  return false;
}

/**
 * Push ONLY partners who already scheduled a trip covering this pickup→drop on the same day.
 * - Any vehicle (no categorySlug): every such partner on that route
 * - Specific vehicle (bike/car/…): only partners whose scheduled trip is that category AND covers the route
 * Partners with no covering schedule on this corridor are never notified.
 */
async function notifyPartnersForIntent(intent) {
  if (!intent?.id) return 0;
  const s = await settingsService.get('routeTrips');
  const { start, end } = routeTripService.istDayRange(intent.dateYmd);
  const boardR = Number(s.boardRadiusKm) || 8;
  const flexR = Number(s.flexiblePinRadiusKm) || 3;
  const trips = await prisma.routeTrip.findMany({
    where: {
      status: { in: ['SCHEDULED', 'RUNNING'] },
      departAt: { gte: new Date(start.getTime() - 24 * 3600 * 1000), lt: end },
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      vehicle: { include: { category: true } },
      driver: { select: { userId: true, acceptScheduledRides: true } },
    },
    take: 300,
  });
  const from = { lat: intent.fromLat, lng: intent.fromLng };
  const to = { lat: intent.toLat, lng: intent.toLng };
  const wantSlug = intent.categorySlug ? String(intent.categorySlug).toLowerCase() : null;
  const notified = new Set();
  const fromLabel = intent.fromLabel || intent.fromCity || 'pickup';
  const toLabel = intent.toLabel || intent.toCity || 'drop';
  const title = wantSlug ? 'Passenger looking for your vehicle' : 'Passenger on your route';
  const body = wantSlug
    ? `Someone wants a ${wantSlug} from ${fromLabel} to ${toLabel} on ${intent.dateYmd}. Open trip demand to invite.`
    : `Someone needs a ride from ${fromLabel} to ${toLabel} on ${intent.dateYmd}. Open trip demand to invite.`;

  for (const trip of trips) {
    // Gate 1: same calendar day
    if (ymdFromDate(trip.departAt) !== intent.dateYmd) continue;
    // Gate 2: trip must already cover this pickup→drop (same route stretch)
    const slug = trip.vehicle?.category?.slug || '';
    const radius = isFlexibleCategory(slug, s) ? Math.max(boardR, flexR) : boardR;
    const stretch = bestStretch(trip, from, to, radius);
    if (!stretch) continue;
    // Gate 3: specific vehicle → that category only; any vehicle → all route partners
    if (!categoryMatchesWant(wantSlug, trip)) continue;
    if (trip.driver?.acceptScheduledRides === false) continue;

    const uid = trip.driver?.userId;
    if (!uid || notified.has(uid)) continue;
    notified.add(uid);
    notificationService
      .notifyUser(
        uid,
        title,
        body,
        {
          type: 'CORRIDOR_DEMAND',
          tripId: trip.id,
          intentId: intent.id,
          ...tripVehicleNotify(trip),
          anyVehicle: !wantSlug,
        },
        { channelId: 'rides' }
      )
      .catch(() => {});
  }
  return notified.size;
}

function coachLabel(vehicle) {
  const bits = [];
  if (vehicle?.isAc === true) bits.push('AC');
  else if (vehicle?.isAc === false) bits.push('Non-AC');
  const seat = String(vehicle?.seatingType || '').toUpperCase();
  if (seat === 'SEATER') bits.push('Seater');
  else if (seat === 'SLEEPER') bits.push('Sleeper');
  else if (seat === 'SEMI_SLEEPER') bits.push('Semi-Sleeper');
  return bits.join(' ');
}

function publicTripCard(
  t,
  stretch,
  s,
  { reveal = false, showPlate = false, rating = null, routeTrips = 0, ratingCount = 0 } = {}
) {
  const slug = t.vehicle?.category?.slug || '';
  const flexible = isFlexibleCategory(slug, s);
  const publishedFare = (stretch.b.fareFromStart - stretch.a.fareFromStart);
  const sys = systemStretchFare(stretch.a, stretch.b, 1, s);
  const avail = availability(t, stretch.a.seq, stretch.b.seq);
  const standingFactor = Number(s.standingFareFactor) || 0.7;
  const durationMin = Math.max(
    1,
    Math.round((new Date(stretch.b.scheduledAt) - new Date(stretch.a.scheduledAt)) / 60000)
  );
  const isDirect = stretch.b.seq - stretch.a.seq === 1;
  const operatorName = t.vehicle?.operatorName || null;
  const driverName = t.driver?.user?.name || null;
  // Schedule marketplace: show operator / owner name + plate; phone stays private until accept
  const listName = operatorName || driverName || 'Partner';
  const modelBits = [t.vehicle?.make, t.vehicle?.model].filter(Boolean).join(' ');
  const live = t.status === 'RUNNING';
  const gpsFresh =
    Number.isFinite(t.currentLat)
    && Number.isFinite(t.currentLng)
    && t.lastLocationAt
    && Date.now() - new Date(t.lastLocationAt).getTime() < 2 * 60 * 60_000;
  const etaRaw = live ? routeTripService.etaMinutesToStop(t, stretch.a) : null;
  return {
    tripId: t.id,
    tripNumber: t.tripNumber,
    status: t.status,
    departAt: t.departAt,
    delayMin: t.delayMin,
    live,
    nearNow: live,
    etaMin: etaRaw != null && etaRaw >= 0 ? etaRaw : live ? 0 : null,
    location: gpsFresh
      ? { lat: t.currentLat, lng: t.currentLng, at: t.lastLocationAt }
      : null,
    seatsTotal: t.seatsTotal,
    standingTotal: t.standingTotal || 0,
    seatsLeft: avail.seatsLeft,
    standingLeft: avail.standingLeft ?? 0,
    fareStandingPerSpot: Math.round(publishedFare * standingFactor),
    isBus: String(slug).toLowerCase() === 'bus',
    womenOnly: t.womenOnly,
    flexiblePins: flexible,
    durationMin,
    isDirect,
    from: { seq: stretch.a.seq, name: stretch.a.name, city: stretch.a.city, lat: stretch.a.lat, lng: stretch.a.lng, eta: stretch.a.scheduledAt },
    to: { seq: stretch.b.seq, name: stretch.b.name, city: stretch.b.city, lat: stretch.b.lat, lng: stretch.b.lng, eta: stretch.b.scheduledAt },
    walkToStopKm: Number(stretch.walkA.toFixed(1)),
    walkFromStopKm: Number(stretch.walkB.toFixed(1)),
    route: {
      from: t.stops[0].name,
      to: t.stops[t.stops.length - 1].name,
      cities: [...new Set(t.stops.map((x) => x.city).filter(Boolean))],
      stops: t.stops.map((x) => ({
        seq: x.seq,
        name: x.name,
        city: x.city,
        lat: x.lat,
        lng: x.lng,
        offsetMin: x.offsetMin,
        scheduledAt: x.scheduledAt,
        eta: x.scheduledAt
          ? new Date(new Date(x.scheduledAt).getTime() + (t.delayMin || 0) * 60000)
          : null,
      })),
    },
    fare: {
      publishedPerSeat: publishedFare,
      systemPerSeat: sys.suggested,
      maxAskPerSeat: maxAsk(sys.suggested, s),
      km: sys.km,
      /** Category day-hire rates (whole-vehicle charter uses these, not per-seat × seats). */
      minFare: Number(t.vehicle?.category?.minFare) || null,
      perKmRate: Number(t.vehicle?.category?.perKmRate) || null,
      outstationSlabs: Array.isArray(t.vehicle?.category?.outstationSlabs)
        ? t.vehicle.category.outstationSlabs
        : null,
    },
    vehicle: {
      category: t.vehicle?.category?.name || null,
      categorySlug: slug,
      /** Brand (make) — e.g. Honda, Maruti */
      make: t.vehicle?.make || null,
      /** Model name only — e.g. City, Swift */
      modelName: t.vehicle?.model || null,
      /** Combined "Make Model" for older clients */
      model: reveal ? modelBits || (t.vehicle?.category?.name || 'Vehicle') : modelBits || (t.vehicle?.category?.name || 'Vehicle'),
      color: reveal ? t.vehicle?.color : null,
      // Plate shown on schedule / charter lists for all vehicles (phone still gated)
      plateNumber: t.vehicle?.plateNumber || null,
      isAc: t.vehicle?.isAc == null ? null : Boolean(t.vehicle.isAc),
      seatingType: t.vehicle?.seatingType || null,
      coachLabel: coachLabel(t.vehicle) || null,
      operatorName,
      seats: t.seatsTotal || t.vehicle?.seats || null,
    },
    partner: {
      name: reveal ? driverName || listName : listName,
      phone: reveal ? (t.driver?.user?.phone || null) : null,
      rating: rating != null ? Number(rating) : null,
      ratingCount: ratingCount || 0,
      routeTrips: routeTrips || 0,
      /** Whole-vehicle day hire: whether listed price can be negotiated. */
      fareNegotiable: t.driver?.fareNegotiable !== false,
    },
    map: {
      path: t.stops.map((x) => ({ lat: x.lat, lng: x.lng })),
      pickupApprox: { lat: stretch.a.lat, lng: stretch.a.lng },
      dropApprox: { lat: stretch.b.lat, lng: stretch.b.lng },
    },
  };
}

function assertPinRules(trip, body, stretch, s) {
  const slug = trip.vehicle?.category?.slug || '';
  const flexible = isFlexibleCategory(slug, s);
  const pinR = Number(s.flexiblePinRadiusKm) || 3;
  const pickupLat = num(body.pickupLat);
  const pickupLng = num(body.pickupLng);
  const dropLat = num(body.dropLat);
  const dropLng = num(body.dropLng);
  const liveRunning = String(trip.status || '') === 'RUNNING';

  if (!flexible) {
    // Car/Bus: board/drop at corridor stops (no free pin).
    // RUNNING live hitch may join within hitchRadius of path/vehicle — still snap
    // to the matched stop so seat asks can reach the partner popup.
    if (!liveRunning) {
      if (pickupLat != null && haversineKm(pickupLat, pickupLng, stretch.a.lat, stretch.a.lng) > 0.35) {
        throw bad('Car and Bus board only at the fixed stop. Pick the boarding point on the corridor.');
      }
      if (dropLat != null && haversineKm(dropLat, dropLng, stretch.b.lat, stretch.b.lng) > 0.35) {
        throw bad('Car and Bus drop only at the fixed stop.');
      }
    }
    return {
      pickupLat: stretch.a.lat,
      pickupLng: stretch.a.lng,
      pickupLabel: stretch.a.name,
      dropLat: stretch.b.lat,
      dropLng: stretch.b.lng,
      dropLabel: stretch.b.name,
    };
  }

  if (pickupLat != null && pickupLng != null) {
    if (haversineKm(pickupLat, pickupLng, stretch.a.lat, stretch.a.lng) > pinR) {
      throw bad(`Pickup must be within ${pinR} km of ${stretch.a.name}`);
    }
  }
  if (dropLat != null && dropLng != null) {
    if (haversineKm(dropLat, dropLng, stretch.b.lat, stretch.b.lng) > pinR) {
      throw bad(`Drop must be within ${pinR} km of ${stretch.b.name}`);
    }
  }
  return {
    pickupLat: pickupLat ?? stretch.a.lat,
    pickupLng: pickupLng ?? stretch.a.lng,
    pickupLabel: body.pickupLabel ? String(body.pickupLabel).slice(0, 120) : stretch.a.name,
    dropLat: dropLat ?? stretch.b.lat,
    dropLng: dropLng ?? stretch.b.lng,
    dropLabel: body.dropLabel ? String(body.dropLabel).slice(0, 120) : stretch.b.name,
  };
}

function truthyFlag(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function seatingTypeMatches(vehicleSeating, wanted) {
  const want = String(wanted || '').toUpperCase().trim();
  if (!want) return true;
  const have = String(vehicleSeating || '').toUpperCase();
  if (want === 'SLEEPER') return have.includes('SLEEP');
  if (want === 'SEATER') return !have.includes('SLEEP') || have.includes('SEAT');
  return have.includes(want) || want.includes(have);
}

async function matchTrips(user, q = {}) {
  const s = await settingsService.get('routeTrips');
  const from = { lat: num(q.fromLat), lng: num(q.fromLng) };
  const to = { lat: num(q.toLat), lng: num(q.toLng) };
  if (from.lat == null || from.lng == null || to.lat == null || to.lng == null) {
    throw bad('Pickup and drop locations are required');
  }
  const wholeVehicle = truthyFlag(q.wholeVehicle);
  // Schedule board: non-RUNNING only (same vehicle may still have a later SCHEDULED run while live).
  const scheduleOnly =
    truthyFlag(q.scheduleOnly) || truthyFlag(q.excludeLive) || truthyFlag(q.scheduledOnly);
  // Whole-vehicle discovery: need ≥1 free seat to list; exclusive book requires fully free later.
  const seats = wholeVehicle
    ? 1
    : Math.max(1, Math.min(6, Math.round(Number(q.seats) || 1)));
  // Capacity preference is soft-sorted on the client; only seatingType is a hard filter.
  const seatingType = String(q.seatingType || '').trim() || null;
  const accommodation = String(q.accommodation || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
  const categorySlug = q.categorySlug ? String(q.categorySlug).toLowerCase() : null;
  const excludeBus =
    q.excludeBus === true || q.excludeBus === 'true' || q.excludeBus === '1' || q.excludeBus === 1;
  const kind = String(q.kind || '').toUpperCase() === 'PARCEL' ? 'PARCEL' : 'SEAT';
  const weight = Math.max(0.5, Number(q.weightKg) || 1);
  const { start, end } = routeTripService.istDayRange(q.date || ymdFromDate(new Date()));
  const boardR = Number(s.boardRadiusKm) || 8;
  const flexR = Number(s.flexiblePinRadiusKm) || 3;

  const dayTrips = await prisma.routeTrip.findMany({
    where: {
      status: scheduleOnly ? 'SCHEDULED' : { in: ['SCHEDULED', 'RUNNING'] },
      departAt: { gte: new Date(start.getTime() - 24 * 3600 * 1000), lt: end },
    },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED', 'WAITLIST'] } } },
      driver: { include: { user: { select: { name: true } } } },
      vehicle: { include: { category: true } },
    },
    take: 300,
  });

  const trips = user.driver ? dayTrips.filter((t) => t.driverId !== user.driver.id) : dayTrips;
  const now = Date.now();
  const staged = [];
  for (const t of trips) {
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    const catName = String(t.vehicle?.category?.name || '').toLowerCase();
    if (excludeBus && (slug === 'bus' || slug.includes('bus') || catName.includes('bus'))) continue;
    const isTruck = slug.includes('truck') || catName.includes('truck');
    // Trucks are whole-vehicle cargo only — never shared-seat join or parcel hail.
    if (isTruck && (kind === 'PARCEL' || !wholeVehicle)) continue;
    if (categorySlug === 'truck') {
      if (!isTruck) continue;
    } else if (categorySlug && slug !== categorySlug && !slug.includes(categorySlug)) continue;
    if (t.womenOnly && user?.customer?.gender !== 'FEMALE') continue;
    if (seatingType && !seatingTypeMatches(t.vehicle?.seatingType, seatingType)) continue;
    const radius = kind === 'PARCEL'
      ? routeTripService.parcelMatchRadiusKm(slug, s)
      : isFlexibleCategory(slug, s)
        ? Math.max(boardR, flexR)
        : boardR;
    const stretch = bestStretch(t, from, to, radius);
    if (!stretch) continue;
    const boardAt = new Date(stretch.a.scheduledAt).getTime();
    const isLive = t.status === 'RUNNING';
    // Scheduled: must still be boardable soon. Live RUNNING: keep showing seats left mid-corridor.
    if (!isLive && boardAt < now + 5 * 60000) continue;
    if (!isLive && (boardAt < start.getTime() || boardAt >= end.getTime())) continue;
    if (isLive && (new Date(t.departAt) < start || new Date(t.departAt) >= end)) continue;
    const avail = availability(t, stretch.a.seq, stretch.b.seq);
    if (kind === 'PARCEL') {
      if (!t.acceptParcels) continue;
      if ((avail.parcelKgLeft || 0) < weight) continue;
      const detour = routeTripService.parcelDetourCharge({
        walkA: stretch.walkA,
        walkB: stretch.walkB,
        categorySlug: slug,
        s,
      });
      if (!detour.offered) continue;
    } else if (wholeVehicle) {
      // Instant charter: only show vehicles that are fully free on this stretch.
      if (avail.seatsLeft < Number(t.seatsTotal || 0)) continue;
    } else if (accommodation === 'STANDING') {
      if ((avail.standingLeft || 0) < seats) continue;
    } else if (avail.seatsLeft < seats) {
      continue;
    }
    staged.push({ t, stretch });
  }
  const ratings = await routeTripService.partnerRatings(staged.map((x) => x.t.driverId));
  const results = staged.map(({ t, stretch }) => {
    const r = ratings[t.driverId] || {};
    const card = publicTripCard(t, stretch, s, {
      reveal: false,
      showPlate: wholeVehicle,
      rating: r.rating,
      ratingCount: r.ratingCount,
      routeTrips: r.routeTrips,
    });
    if (kind !== 'PARCEL') return card;
    const slug = String(t.vehicle?.category?.slug || '').toLowerCase();
    const stretchKm = roadKm(stretch.a, stretch.b, s);
    const detour = routeTripService.parcelDetourCharge({
      walkA: stretch.walkA,
      walkB: stretch.walkB,
      categorySlug: slug,
      s,
    });
    const base = routeTripService.parcelFare(stretchKm, weight, s);
    const total = routeTripService.quotedParcelFare(stretchKm, weight, detour, s);
    return {
      ...card,
      acceptParcels: Boolean(t.acceptParcels),
      parcelKgLeft: availability(t, stretch.a.seq, stretch.b.seq).parcelKgLeft,
      parcelFare: total,
      parcelDetourSurcharge: detour.extraFare,
      parcelDetourKm: detour.extraKm,
      fare: {
        ...card.fare,
        publishedPerSeat: total,
        systemPerSeat: total,
        parcelFare: total,
        parcelBaseFare: base,
        detourSurcharge: detour.extraFare,
        detourKm: detour.extraKm,
      },
    };
  });
  return {
    matches: results.sort((a, b) => new Date(a.from.eta) - new Date(b.from.eta)).slice(0, 50),
    settings: routeTripService.publicSettings(s),
  };
}

async function createIntent(user, body = {}) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const fromLat = num(body.fromLat);
  const fromLng = num(body.fromLng);
  const toLat = num(body.toLat);
  const toLng = num(body.toLng);
  if (fromLat == null || fromLng == null || toLat == null || toLng == null) throw bad('Pickup and drop are required');
  const dateYmd = String(body.date || ymdFromDate(new Date()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) throw bad('Use date as YYYY-MM-DD');
  const seats = Math.max(1, Math.min(6, Math.round(Number(body.seats) || 1)));
  const { end } = routeTripService.istDayRange(dateYmd);
  const intent = await prisma.corridorIntent.create({
    data: {
      customerId: user.customer.id,
      dateYmd,
      seats,
      fromCity: body.fromCity ? String(body.fromCity).slice(0, 60) : null,
      toCity: body.toCity ? String(body.toCity).slice(0, 60) : null,
      fromLat,
      fromLng,
      fromLabel: body.fromLabel ? String(body.fromLabel).slice(0, 120) : null,
      toLat,
      toLng,
      toLabel: body.toLabel ? String(body.toLabel).slice(0, 120) : null,
      fromPointId: body.fromPointId || null,
      toPointId: body.toPointId || null,
      categorySlug: body.categorySlug ? String(body.categorySlug).toLowerCase().slice(0, 40) : null,
      corridor: body.corridor ? String(body.corridor).slice(0, 80) : null,
      note: body.note ? String(body.note).slice(0, 200) : null,
      expiresAt: end,
    },
  });
  const matched = await matchTrips(user, {
    fromLat,
    fromLng,
    toLat,
    toLng,
    date: dateYmd,
    seats,
    categorySlug: intent.categorySlug,
    excludeBus: body.excludeBus,
  });
  // Notify partners who already scheduled covering this corridor (filtered by vehicle when set)
  const notifiedPartners = await notifyPartnersForIntent(intent).catch(() => 0);
  return { intent, notifiedPartners, ...matched };
}

async function myIntents(user) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const customerId = user.customer.id;

  // Heal: OPEN wants that already have an accepted ask on that day → FULFILLED
  const accepted = await prisma.corridorRequest.findMany({
    where: { customerId, status: 'ACCEPTED', bookingId: { not: null } },
    take: 80,
    include: { trip: { select: { departAt: true } } },
  });
  const fulfilledDates = [...new Set(accepted.map((r) => ymdFromDate(r.trip.departAt)))];
  if (fulfilledDates.length) {
    await prisma.corridorIntent.updateMany({
      where: { customerId, status: 'OPEN', dateYmd: { in: fulfilledDates } },
      data: { status: 'FULFILLED' },
    });
  }

  const intents = await prisma.corridorIntent.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 40,
    include: { _count: { select: { requests: true } } },
  });

  const bookingByIntent = Object.fromEntries(
    accepted.filter((r) => r.intentId).map((r) => [r.intentId, r.bookingId])
  );
  const bookingByDate = Object.fromEntries(
    accepted.map((r) => [ymdFromDate(r.trip.departAt), r.bookingId])
  );

  return intents.map((i) => ({
    ...i,
    bookingId: bookingByIntent[i.id] || (i.status === 'FULFILLED' ? bookingByDate[i.dateYmd] : null) || null,
  }));
}

async function cancelIntent(user, id) {
  const intent = await prisma.corridorIntent.findFirst({ where: { id, customerId: user.customer?.id || '' } });
  if (!intent) throw bad('Intent not found', 404);
  if (intent.status !== 'OPEN') return intent;
  await prisma.corridorRequest.updateMany({
    where: { intentId: intent.id, status: 'PENDING' },
    data: { status: 'CANCELLED', respondedAt: new Date() },
  });
  return prisma.corridorIntent.update({ where: { id: intent.id }, data: { status: 'CANCELLED' } });
}

async function createRequest(user, body = {}) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const duesService = require('./duesService');
  await duesService.assertPassengerClear(user.id);
  const s = await settingsService.get('routeTrips');
  const tripId = String(body.tripId || '');
  const fromSeq = Math.round(Number(body.fromSeq));
  const toSeq = Math.round(Number(body.toSeq));
  const seats = Math.max(1, Math.min(6, Math.round(Number(body.seats) || 1)));
  let paymentMethod = String(body.paymentMethod || 'WALLET').toUpperCase();
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw bad('Payment method must be WALLET, CASH or UPI');
  await duesService.assertRoutePrepaid(paymentMethod);
  if (paymentMethod === 'CASH') paymentMethod = 'WALLET';

  const trip = await prisma.routeTrip.findUnique({
    where: { id: tripId },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: OPEN_BOOKING } } },
      driver: { include: { user: true } },
      vehicle: { include: { category: true } },
    },
  });
  if (!trip || !['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('This trip is no longer available', 404);
  if (trip.driver.userId === user.id) throw bad('You cannot request your own trip');
  /**
   * Scheduled bus seats book directly (routes.book) — no partner Accept queue.
   * Live RUNNING bus still uses seat requests (Where-to Instant catch).
   */
  if (trip.status === 'SCHEDULED' && routeTripService.isBusTrip(trip)) {
    throw bad(
      'Book seats directly on this scheduled bus — no partner request needed',
      400,
      'BUS_DIRECT_BOOK'
    );
  }
  const A = trip.stops[fromSeq];
  const B = trip.stops[toSeq];
  if (!A || !B || toSeq <= fromSeq) throw bad('Choose where you board and get off');
  const accommodation = resolveRequestAccommodation(
    trip,
    body.accommodation || (body.withoutSeat ? 'STANDING' : 'SEAT')
  );
  const avail = availability(trip, fromSeq, toSeq);
  if (accommodation === 'STANDING') {
    if ((avail.standingLeft || 0) < seats) throw bad('Not enough standing space on this stretch', 409);
  } else if (avail.seatsLeft < seats) {
    throw bad('Not enough seats left on this stretch', 409);
  }

  const pending = await prisma.corridorRequest.findFirst({
    where: { customerId: user.customer.id, tripId: trip.id, status: 'PENDING' },
  });
  if (pending) throw bad('You already have a pending request on this trip', 409);
  const alreadyBooked = (trip.bookings || []).find(
    (b) => b.customerId === user.customer.id && b.kind !== 'PARCEL' && OPEN_BOOKING.includes(b.status)
  );
  if (alreadyBooked) {
    throw bad(`You already have booking ${alreadyBooked.code} on this trip`, 409);
  }

  const seatedSys = systemStretchFare(A, B, seats, s);
  const standingFactor = Number(s.standingFareFactor) || 0.7;
  const sysFare = accommodation === 'STANDING'
    ? Math.round(seatedSys.fare * standingFactor)
    : seatedSys.fare;
  const published = (B.fareFromStart - A.fareFromStart) * seats;
  const defaultAsk = accommodation === 'STANDING' ? Math.round(published * standingFactor) : published;
  const ask = body.askFare != null ? Math.round(Number(body.askFare)) : defaultAsk;
  assertAskInBand(ask, sysFare, s);

  const pins = assertPinRules(trip, body, { a: A, b: B }, s);
  const rider = parseGuestRider(body);
  const ttl = Math.max(5, Number(s.requestTtlMin) || 30);
  const dateYmd = ymdFromDate(trip.departAt);
  let intentId = body.intentId ? String(body.intentId) : null;
  if (!intentId) {
    const openIntent = await prisma.corridorIntent.findFirst({
      where: { customerId: user.customer.id, status: 'OPEN', dateYmd },
      orderBy: { createdAt: 'desc' },
    });
    if (openIntent) intentId = openIntent.id;
  }
  const req = await prisma.corridorRequest.create({
    data: {
      intentId,
      tripId: trip.id,
      customerId: user.customer.id,
      driverId: trip.driverId,
      fromSeq,
      toSeq,
      seats,
      accommodation,
      systemFare: sysFare,
      askFare: ask,
      paymentMethod,
      ...pins,
      riderName: rider.riderName,
      riderPhone: rider.riderPhone,
      message: body.message ? String(body.message).slice(0, 200) : null,
      initiatedBy: 'PASSENGER',
      expiresAt: new Date(Date.now() + ttl * 60000),
    },
  });

  if (paymentMethod === 'UPI') {
    const prepaid = require('./prepaidPayService');
    const order = await prepaid.createPrepaidOrder(
      user.id,
      ask,
      prepaid.CORRIDOR_PREPAID,
      req.id,
      { tripId: trip.id }
    );
    const view = await requestView(req.id, user, { reveal: false });
    return { ...view, ...order, needsPayment: true, amount: ask };
  }

  await notifyPartnerSeatRequest(req, trip, { accommodation, seats, A, B, ask });
  return requestView(req.id, user, { reveal: false });
}

async function notifyPartnerSeatRequest(req, trip, { accommodation, seats, A, B, ask }) {
  const standing = accommodation === 'STANDING';
  notificationService
    .notifyUser(
      trip.driver.userId,
      standing ? 'Standing request' : 'Seat request',
      standing
        ? `${seats} without seat ${A.name} → ${B.name} · ₹${ask}`
        : `${seats} seat(s) ${A.name} → ${B.name} · ₹${ask}`,
      {
        type: 'CORRIDOR_REQUEST',
        requestId: req.id,
        tripId: trip.id,
        tripStatus: trip.status,
        live: trip.status === 'RUNNING',
        ...tripVehicleNotify(trip),
        i18nTitleKey: standing
          ? 'notify.corridor.standingRequest.title'
          : 'notify.corridor.seatRequest.title',
        i18nBodyKey: standing
          ? 'notify.corridor.standingRequest.body'
          : 'notify.corridor.seatRequest.body',
        i18nVars: { seats, from: A.name, to: B.name, ask },
      },
      { channelId: 'rides' }
    )
    .catch(() => {});
}

async function confirmPrepaidRequest(payment) {
  const prepaid = require('./prepaidPayService');
  const r = await loadRequest(payment.referenceId);
  if (!r) {
    await prepaid.refundCaptured({ payment, amount: payment.amount, notes: 'Request missing after pay' });
    throw bad('Request not found', 404);
  }
  if (r.status !== 'PENDING') {
    if (!r.razorpayPaymentId) {
      await prepaid.refundCorridorRequest(r, r.askFare, 'Request closed after payment');
    }
    throw bad('This request was already handled', 409);
  }
  if (!r.razorpayPaymentId) {
    await prisma.corridorRequest.update({
      where: { id: r.id },
      data: { razorpayPaymentId: payment.razorpayPaymentId, paymentMethod: 'UPI' },
    });
    await prisma.$transaction((tx) =>
      prepaid.postPrepaidCapture(tx, { bookingId: r.id, fare: r.askFare, code: r.id })
    );
  }
  const fresh = await loadRequest(r.id);
  if (fresh.initiatedBy === 'PARTNER') {
    const user = await prisma.user.findUnique({
      where: { id: payment.userId },
      include: { customer: true, driver: true },
    });
    return finalizeAccept(fresh, user);
  }
  const A = fresh.trip.stops[fresh.fromSeq];
  const B = fresh.trip.stops[fresh.toSeq];
  await notifyPartnerSeatRequest(fresh, fresh.trip, {
    accommodation: fresh.accommodation,
    seats: fresh.seats,
    A,
    B,
    ask: fresh.askFare,
  });
  const user = await prisma.user.findUnique({
    where: { id: payment.userId },
    include: { customer: true, driver: true },
  });
  return requestView(fresh.id, user, { reveal: false });
}

async function loadRequest(id) {
  return prisma.corridorRequest.findUnique({
    where: { id },
    include: {
      trip: {
        include: {
          stops: { orderBy: { seq: 'asc' } },
          bookings: { where: { status: { in: OPEN_BOOKING } } },
          driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
          vehicle: { include: { category: true } },
        },
      },
      customer: { include: { user: { select: { id: true, name: true, phone: true } } } },
      intent: true,
    },
  });
}

async function requestView(id, user, { reveal } = {}) {
  const r = await loadRequest(id);
  if (!r) throw bad('Request not found', 404);
  const mine =
    (user.customer && r.customerId === user.customer.id) ||
    (user.driver && r.driverId === user.driver.id);
  if (!mine) throw bad('Request not found', 404);

  const unlocked = reveal ?? (r.status === 'ACCEPTED');
  const A = r.trip.stops[r.fromSeq];
  const B = r.trip.stops[r.toSeq];
  const s = await settingsService.get('routeTrips');
  const stretch = { a: A, b: B, walkA: 0, walkB: 0 };
  const card = publicTripCard(r.trip, stretch, s, { reveal: unlocked });

  const initiatedBy = r.initiatedBy === 'PARTNER' ? 'PARTNER' : 'PASSENGER';
  const awaiting =
    r.status === 'PENDING' ? (initiatedBy === 'PARTNER' ? 'PASSENGER' : 'PARTNER') : null;

  return {
    id: r.id,
    status: r.status,
    initiatedBy,
    awaiting,
    seats: r.seats,
    accommodation: r.accommodation || 'SEAT',
    rejectCode: r.rejectCode || null,
    systemFare: r.systemFare,
    askFare: r.askFare,
    paymentMethod: r.paymentMethod,
    message: r.message,
    expiresAt: r.expiresAt,
    respondedAt: r.respondedAt,
    bookingId: r.bookingId,
    createdAt: r.createdAt,
    pickup: unlocked
      ? { lat: r.pickupLat, lng: r.pickupLng, label: r.pickupLabel }
      : { label: A?.name, approx: true },
    drop: unlocked
      ? { lat: r.dropLat, lng: r.dropLng, label: r.dropLabel }
      : { label: B?.name, approx: true },
    trip: card,
    passenger: unlocked
      ? {
          name: r.riderName || r.customer.user?.name || 'Passenger',
          phone: r.riderPhone || r.customer.user?.phone || null,
        }
      : { name: r.riderName || 'Passenger', phone: null },
    riderName: r.riderName || null,
    bookedByName: r.riderName ? r.customer.user?.name || null : null,
    partner: unlocked
      ? { name: r.trip.driver.user?.name || 'Partner', phone: r.trip.driver.user?.phone || null }
      : { name: 'Partner', phone: null },
  };
}

async function myRequests(user, { role } = {}) {
  const where = user.driver && role === 'partner'
    ? { driverId: user.driver.id }
    : { customerId: user.customer?.id || '' };
  const rows = await prisma.corridorRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 80,
    include: {
      trip: { include: { stops: { orderBy: { seq: 'asc' } }, vehicle: { include: { category: true } } } },
      customer: { include: { user: { select: { name: true } } } },
    },
  });
  const visible = rows.filter((r) => {
    if (user.driver && role === 'partner' && r.status === 'PENDING' && String(r.paymentMethod).toUpperCase() === 'UPI' && !r.razorpayPaymentId) {
      return false;
    }
    return true;
  });
  return visible.map((r) => {
    const initiatedBy = r.initiatedBy === 'PARTNER' ? 'PARTNER' : 'PASSENGER';
    const tripStatus = r.trip.status;
    const live = tripStatus === 'RUNNING';
    const fromStop = r.trip.stops[r.fromSeq];
    const toStop = r.trip.stops[r.toSeq];
    const boardAtMs = fromStop?.scheduledAt
      ? new Date(fromStop.scheduledAt).getTime()
      : r.trip.departAt
        ? new Date(r.trip.departAt).getTime()
        : NaN;
    // nearNow flag is informational for clients; partner popup uses RUNNING only.
    // SCHEDULED (any lead) → Seat Requests list, never live offer popup.
    const nearNowMaxMs = 30 * 60_000;
    const nearNow =
      live ||
      (Number.isFinite(boardAtMs) &&
        boardAtMs >= Date.now() - 5 * 60_000 &&
        boardAtMs <= Date.now() + nearNowMaxMs);
    const durationMin =
      fromStop?.scheduledAt && toStop?.scheduledAt
        ? Math.max(
            1,
            Math.round((new Date(toStop.scheduledAt) - new Date(fromStop.scheduledAt)) / 60000)
          )
        : null;
    return {
      id: r.id,
      status: r.status,
      initiatedBy,
      awaiting: r.status === 'PENDING' ? (initiatedBy === 'PARTNER' ? 'PASSENGER' : 'PARTNER') : null,
      seats: r.seats,
      accommodation: r.accommodation || 'SEAT',
      rejectCode: r.rejectCode || null,
      askFare: r.askFare,
      systemFare: r.systemFare,
      paymentMethod: r.paymentMethod,
      expiresAt: r.expiresAt,
      bookingId: r.bookingId,
      createdAt: r.createdAt,
      from: fromStop?.name,
      to: toStop?.name,
      fromSeq: r.fromSeq,
      toSeq: r.toSeq,
      // Partner owns the trip — enough to place waiting counts on the route map/list
      pickupLat: user.driver && role === 'partner' ? r.pickupLat : undefined,
      pickupLng: user.driver && role === 'partner' ? r.pickupLng : undefined,
      pickupLabel: user.driver && role === 'partner' ? r.pickupLabel : undefined,
      dropLat: user.driver && role === 'partner' ? r.dropLat : undefined,
      dropLng: user.driver && role === 'partner' ? r.dropLng : undefined,
      dropLabel: user.driver && role === 'partner' ? r.dropLabel : undefined,
      tripNumber: r.trip.tripNumber,
      tripId: r.tripId,
      departAt: r.trip.departAt,
      tripStatus,
      live,
      nearNow,
      scheduleId: r.trip.scheduleId || null,
      durationMin,
      vehicle: r.trip.vehicle?.category?.name,
      vehicleSlug: r.trip.vehicle?.category?.slug || null,
      passenger:
        r.status === 'ACCEPTED'
          ? { name: r.riderName || r.customer.user?.name || 'Passenger' }
          : { name: r.riderName || 'Passenger' },
    };
  });
}

async function finalizeAccept(r, user) {
  const s = await settingsService.get('routeTrips');
  const duesService = require('./duesService');
  const passengerUserId = r.customer?.userId || r.customer?.user?.id;
  if (!passengerUserId) throw bad('Passenger account not found', 400);
  await duesService.assertPassengerClear(passengerUserId);
  const pay = String(r.paymentMethod || 'WALLET').toUpperCase() === 'UPI' ? 'UPI' : 'WALLET';
  await duesService.assertRoutePrepaid(pay);
  if (pay === 'UPI' && !r.razorpayPaymentId) {
    throw bad('Pay with UPI before this seat can be confirmed', 402, 'PAYMENT_REQUIRED');
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "RouteTrip" WHERE id = ${r.tripId} FOR UPDATE`;
    const trip = await tx.routeTrip.findUnique({
      where: { id: r.tripId },
      include: {
        stops: { orderBy: { seq: 'asc' } },
        bookings: true,
        driver: true,
        vehicle: { include: { category: true } },
      },
    });
    if (!trip || !['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('This trip is no longer taking bookings', 409);
    const accommodation = String(r.accommodation || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
    if (accommodation === 'STANDING' && String(trip.vehicle?.category?.slug || '').toLowerCase() !== 'bus') {
      throw bad('Travel without a seat is only available on bus trips', 400);
    }
    const avail = availability(trip, r.fromSeq, r.toSeq);
    if (accommodation === 'STANDING') {
      if ((avail.standingLeft || 0) < r.seats) throw bad('Not enough standing space left', 409);
    } else if (avail.seatsLeft < r.seats) {
      throw bad('Not enough seats left', 409);
    }
    const dup = trip.bookings.find((b) => b.customerId === r.customerId && b.kind === 'SEAT' && OPEN_BOOKING.includes(b.status));
    if (dup) throw bad(`Passenger already has booking ${dup.code} on this trip`, 409);

    const A = trip.stops[r.fromSeq];
    const B = trip.stops[r.toSeq];
    let code = randomCode(6);
    while (await tx.routeBooking.findUnique({ where: { code } })) code = randomCode(6);

    const booking = await tx.routeBooking.create({
      data: {
        code,
        tripId: trip.id,
        customerId: r.customerId,
        kind: 'SEAT',
        source: 'CORRIDOR',
        accommodation,
        fromSeq: r.fromSeq,
        toSeq: r.toSeq,
        seats: r.seats,
        fare: r.askFare,
        commissionPct: Number(s.commissionPct) || 0,
        status: 'CONFIRMED',
        boardingOtp: otp4(),
        riderName: r.riderName || null,
        riderPhone: r.riderPhone || null,
        paymentMethod: pay,
        paymentStatus: 'HELD',
        ...(pay === 'UPI' ? { razorpayPaymentId: r.razorpayPaymentId } : {}),
      },
    });

    if (pay === 'WALLET') {
      await walletTx(tx, passengerUserId, -r.askFare, {
        type: 'RIDE_DEBIT',
        reference: `RB:${booking.id}`,
        notes: accommodation === 'STANDING'
          ? `Corridor ${trip.tripNumber} · without seat · ${A.name} → ${B.name}`
          : `Corridor ${trip.tripNumber} · ${A.name} → ${B.name}`,
      });
    }

    const updated = await tx.corridorRequest.update({
      where: { id: r.id },
      data: { status: 'ACCEPTED', bookingId: booking.id, respondedAt: new Date() },
    });
    const dateYmd = ymdFromDate(trip.departAt);
    // Close linked intent + any other OPEN want for this passenger on the same day
    await tx.corridorIntent.updateMany({
      where: {
        customerId: r.customerId,
        status: 'OPEN',
        OR: [
          ...(r.intentId ? [{ id: r.intentId }] : []),
          { dateYmd },
        ],
      },
      data: { status: 'FULFILLED' },
    });
    // Expire other pending requests from this passenger on same trip
    await tx.corridorRequest.updateMany({
      where: { tripId: trip.id, customerId: r.customerId, status: 'PENDING', id: { not: r.id } },
      data: { status: 'CANCELLED', respondedAt: new Date() },
    });
    return { booking, updated, trip, A, B };
  });

  const otherUserId =
    user.driver && r.driverId === user.driver.id ? r.customer.userId : r.trip.driver.userId;
  notificationService
    .notifyUser(
      otherUserId,
      'Ride confirmed',
      `${result.A.name} → ${result.B.name} confirmed · see your scheduled trip`,
      {
        type: 'ROUTE_BOOKING',
        bookingId: result.booking.id,
        requestId: r.id,
        tripId: result.trip?.id || r.tripId,
        ...tripVehicleNotify(result.trip || r.trip),
        i18nTitleKey: 'notify.corridor.rideConfirmed.title',
        i18nBodyKey: 'notify.corridor.rideConfirmed.body',
        i18nVars: { from: result.A.name, to: result.B.name },
      },
      { channelId: 'rides' }
    )
    .catch(() => {});

  return requestView(result.updated.id, user, { reveal: true });
}

async function respond(user, id, { accept, reason, rejectCode } = {}) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const r = await loadRequest(id);
  if (!r || r.driverId !== user.driver.id) throw bad('Request not found', 404);
  if (r.status !== 'PENDING') throw bad('This request was already handled', 409);
  if (r.initiatedBy === 'PARTNER') throw bad('Waiting for the passenger to accept your invite', 409);
  if (r.expiresAt < new Date()) {
    await prisma.corridorRequest.update({ where: { id }, data: { status: 'EXPIRED', respondedAt: new Date() } });
    throw bad('This request has expired', 409);
  }

  if (!accept) {
    const acc = String(r.accommodation || 'SEAT').toUpperCase() === 'STANDING' ? 'STANDING' : 'SEAT';
    const code = ['SEAT_UNAVAILABLE', 'STANDING_UNAVAILABLE', 'OTHER'].includes(String(rejectCode || '').toUpperCase())
      ? String(rejectCode).toUpperCase()
      : (acc === 'STANDING' ? 'STANDING_UNAVAILABLE' : 'SEAT_UNAVAILABLE');
    const msg = rejectCopy(acc, code, reason);
    const updated = await prisma.corridorRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        respondedAt: new Date(),
        rejectCode: code,
        message: msg,
      },
    });
    notificationService
      .notifyUser(r.customer.userId, 'Request declined', msg, {
        type: 'CORRIDOR_REQUEST',
        requestId: id,
        tripId: r.tripId,
        ...tripVehicleNotify(r.trip),
        rejectCode: code,
        i18nTitleKey: 'notify.corridor.requestDeclined.title',
        i18nBodyKey: 'notify.corridor.requestDeclined.body',
        i18nVars: { message: msg },
      })
      .catch(() => {});
    if (r.razorpayPaymentId) {
      await require('./prepaidPayService').refundCorridorRequest(r, r.askFare, 'Seat request declined');
    }
    return requestView(updated.id, user, { reveal: false });
  }

  return finalizeAccept(r, user);
}

async function passengerRespond(user, id, { accept, reason, paymentMethod } = {}) {
  if (!user.customer) throw bad('Customer profile required', 403);
  const r = await loadRequest(id);
  if (!r || r.customerId !== user.customer.id) throw bad('Request not found', 404);
  if (r.status !== 'PENDING') throw bad('This request was already handled', 409);
  if (r.initiatedBy !== 'PARTNER') throw bad('Waiting for the partner to accept your request', 409);
  if (r.expiresAt < new Date()) {
    await prisma.corridorRequest.update({ where: { id }, data: { status: 'EXPIRED', respondedAt: new Date() } });
    throw bad('This invite has expired', 409);
  }

  if (!accept) {
    const updated = await prisma.corridorRequest.update({
      where: { id },
      data: { status: 'REJECTED', respondedAt: new Date(), message: reason ? String(reason).slice(0, 200) : r.message },
    });
    notificationService
      .notifyUser(
        r.trip.driver.userId,
        'Invite declined',
        `Passenger declined your invite on ${r.trip.tripNumber}.`,
        {
          type: 'CORRIDOR_REQUEST',
          requestId: id,
          tripId: r.tripId,
          ...tripVehicleNotify(r.trip),
          i18nTitleKey: 'notify.corridor.inviteDeclined.title',
          i18nBodyKey: 'notify.corridor.inviteDeclined.body',
          i18nVars: { tripNumber: r.trip.tripNumber },
        }
      )
      .catch(() => {});
    return requestView(updated.id, user, { reveal: false });
  }

  const wantPay = String(paymentMethod || r.paymentMethod || 'WALLET').toUpperCase();
  if (wantPay === 'UPI' && !r.razorpayPaymentId) {
    const prepaid = require('./prepaidPayService');
    await prisma.corridorRequest.update({ where: { id: r.id }, data: { paymentMethod: 'UPI' } });
    const order = await prepaid.createPrepaidOrder(user.id, r.askFare, prepaid.CORRIDOR_PREPAID, r.id, { invite: true });
    const view = await requestView(r.id, user, { reveal: false });
    return { ...view, ...order, needsPayment: true, amount: r.askFare };
  }

  return finalizeAccept(r, user);
}

async function inviteFromIntent(user, body = {}) {
  if (!user.driver) throw bad('Partner profile required', 403);
  if (!(await scheduledRidesOn(user.driver.id))) {
    throw bad('Scheduled rides are turned off in Ride preferences', 409, 'SCHEDULED_RIDES_OFF');
  }
  const s = await settingsService.get('routeTrips');
  const tripId = String(body.tripId || '');
  const intentId = String(body.intentId || '');
  // High security: partner invites must also settle as prepaid wallet on accept
  let paymentMethod = String(body.paymentMethod || 'WALLET').toUpperCase();
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw bad('Payment method must be WALLET, CASH or UPI');
  const duesService = require('./duesService');
  await duesService.assertRoutePrepaid(paymentMethod);
  if (paymentMethod === 'CASH') paymentMethod = 'WALLET';
  // Invite stays unpaid until the passenger accepts (wallet debit or UPI checkout then).
  if (paymentMethod === 'UPI') paymentMethod = 'WALLET';

  const trip = await prisma.routeTrip.findFirst({
    where: { id: tripId, driverId: user.driver.id },
    include: {
      stops: { orderBy: { seq: 'asc' } },
      bookings: { where: { status: { in: OPEN_BOOKING } } },
      vehicle: { include: { category: true } },
      driver: { include: { user: true } },
    },
  });
  if (!trip || !['SCHEDULED', 'RUNNING'].includes(trip.status)) throw bad('Trip not available', 404);

  const intent = await prisma.corridorIntent.findFirst({
    where: { id: intentId, status: 'OPEN' },
    include: { customer: { include: { user: true } } },
  });
  if (!intent) throw bad('Passenger schedule not found or closed', 404);
  if (ymdFromDate(trip.departAt) !== intent.dateYmd) throw bad('Trip date does not match passenger schedule');

  const radius = isFlexibleCategory(trip.vehicle?.category?.slug, s)
    ? Math.max(Number(s.boardRadiusKm) || 8, Number(s.flexiblePinRadiusKm) || 3)
    : Number(s.boardRadiusKm) || 8;
  const stretch = bestStretch(
    trip,
    { lat: intent.fromLat, lng: intent.fromLng },
    { lat: intent.toLat, lng: intent.toLng },
    radius
  );
  if (!stretch) throw bad('This passenger stretch does not fit your trip stops');
  if (availability(trip, stretch.a.seq, stretch.b.seq).seatsLeft < intent.seats) {
    throw bad('Not enough seats left for this passenger', 409);
  }

  const pending = await prisma.corridorRequest.findFirst({
    where: {
      OR: [
        { customerId: intent.customerId, tripId: trip.id, status: 'PENDING' },
        { intentId: intent.id, tripId: trip.id, status: 'PENDING' },
      ],
    },
  });
  if (pending) throw bad('A pending ask already exists for this passenger on this trip', 409);

  const seats = intent.seats;
  const sys = systemStretchFare(stretch.a, stretch.b, seats, s);
  const ask = body.askFare != null ? Math.round(Number(body.askFare)) : sys.fare;
  assertAskInBand(ask, sys.fare, s);

  const ttl = Math.max(5, Number(s.requestTtlMin) || 30);
  const req = await prisma.corridorRequest.create({
    data: {
      intentId: intent.id,
      tripId: trip.id,
      customerId: intent.customerId,
      driverId: trip.driverId,
      fromSeq: stretch.a.seq,
      toSeq: stretch.b.seq,
      seats,
      systemFare: sys.fare,
      askFare: ask,
      paymentMethod,
      pickupLat: intent.fromLat,
      pickupLng: intent.fromLng,
      pickupLabel: intent.fromLabel,
      dropLat: intent.toLat,
      dropLng: intent.toLng,
      dropLabel: intent.toLabel,
      message: body.message ? String(body.message).slice(0, 200) : null,
      initiatedBy: 'PARTNER',
      expiresAt: new Date(Date.now() + ttl * 60000),
    },
  });

  notificationService
    .notifyUser(
      intent.customer.userId,
      'Partner invite',
      `A partner offered ${stretch.a.name} → ${stretch.b.name} · ₹${ask}. Accept or decline.`,
      {
        type: 'CORRIDOR_REQUEST',
        requestId: req.id,
        tripId: trip.id,
        tripStatus: trip.status,
        live: trip.status === 'RUNNING',
        ...tripVehicleNotify(trip),
        i18nTitleKey: 'notify.corridor.partnerInvite.title',
        i18nBodyKey: 'notify.corridor.partnerInvite.body',
        i18nVars: { from: stretch.a.name, to: stretch.b.name, ask },
      },
      { channelId: 'rides' }
    )
    .catch(() => {});

  return requestView(req.id, user, { reveal: false });
}

async function cancelRequest(user, id) {
  const r = await loadRequest(id);
  if (!r) throw bad('Request not found', 404);
  const mine = user.customer && r.customerId === user.customer.id;
  if (!mine) throw bad('Request not found', 404);
  if (r.status !== 'PENDING') throw bad('Only pending requests can be cancelled', 409);
  await prisma.corridorRequest.update({ where: { id }, data: { status: 'CANCELLED', respondedAt: new Date() } });
  if (r.razorpayPaymentId) {
    await require('./prepaidPayService').refundCorridorRequest(r, r.askFare, 'Seat request cancelled');
  }
  return { cancelled: true };
}

async function expireStale() {
  const now = new Date();
  const stalePaid = await prisma.corridorRequest.findMany({
    where: { status: 'PENDING', expiresAt: { lt: now }, razorpayPaymentId: { not: null } },
    take: 80,
  });
  const [a, b] = await Promise.all([
    prisma.corridorRequest.updateMany({ where: { status: 'PENDING', expiresAt: { lt: now } }, data: { status: 'EXPIRED', respondedAt: now } }),
    prisma.corridorIntent.updateMany({ where: { status: 'OPEN', expiresAt: { lt: now } }, data: { status: 'EXPIRED' } }),
  ]);
  const prepaid = require('./prepaidPayService');
  for (const r of stalePaid) {
    await prepaid.refundCorridorRequest(r, r.askFare, 'Seat request expired').catch((e) =>
      console.warn('[corridor] expire refund', r.id, e.message)
    );
  }
  return { requests: a.count, intents: b.count };
}

/** Partner sees anonymous demand near their trip stops (open intents) */
async function demandNearTrip(user, tripId) {
  if (!user.driver) throw bad('Partner profile required', 403);
  const s = await settingsService.get('routeTrips');
  const trip = await prisma.routeTrip.findFirst({
    where: { id: tripId, driverId: user.driver.id },
    include: { stops: { orderBy: { seq: 'asc' } }, vehicle: { include: { category: true } } },
  });
  if (!trip) throw bad('Trip not found', 404);
  if (!(await scheduledRidesOn(user.driver.id))) return [];
  const dateYmd = ymdFromDate(trip.departAt);
  const intents = await prisma.corridorIntent.findMany({
    where: { status: 'OPEN', dateYmd },
    take: 80,
    orderBy: { createdAt: 'desc' },
  });
  const radius = isFlexibleCategory(trip.vehicle?.category?.slug, s)
    ? Math.max(Number(s.boardRadiusKm) || 8, Number(s.flexiblePinRadiusKm) || 3)
    : Number(s.boardRadiusKm) || 8;

  const out = [];
  for (const intent of intents) {
    // Targeted intents only surface to matching vehicle partners; open (any) intents to all
    if (!categoryMatchesWant(intent.categorySlug, trip)) continue;
    const stretch = bestStretch(trip, { lat: intent.fromLat, lng: intent.fromLng }, { lat: intent.toLat, lng: intent.toLng }, radius);
    if (!stretch) continue;
    if (availability({ ...trip, bookings: [] }, stretch.a.seq, stretch.b.seq).seatsLeft < intent.seats) continue;
    out.push({
      intentId: intent.id,
      seats: intent.seats,
      fromCity: intent.fromCity,
      toCity: intent.toCity,
      fromLabel: intent.fromLabel,
      toLabel: intent.toLabel,
      // Approximate only until accept
      fromApprox: { lat: stretch.a.lat, lng: stretch.a.lng, name: stretch.a.name },
      toApprox: { lat: stretch.b.lat, lng: stretch.b.lng, name: stretch.b.name },
      categorySlug: intent.categorySlug,
      anyVehicle: !intent.categorySlug,
      createdAt: intent.createdAt,
    });
  }
  return out.slice(0, 40);
}

async function adminList({ status, take = 100 } = {}) {
  const where = status ? { status } : {};
  const [intents, requests] = await Promise.all([
    prisma.corridorIntent.findMany({
      where: status && ['OPEN', 'FULFILLED', 'EXPIRED', 'CANCELLED'].includes(status) ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Number(take) || 100),
      include: { customer: { include: { user: { select: { name: true, phone: true } } } } },
    }),
    prisma.corridorRequest.findMany({
      where: status && ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'].includes(status) ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Number(take) || 100),
      include: {
        customer: { include: { user: { select: { name: true, phone: true } } } },
        trip: { select: { tripNumber: true, departAt: true, fromCity: true, toCity: true } },
      },
    }),
  ]);
  return { intents, requests };
}

module.exports = {
  matchTrips,
  createIntent,
  myIntents,
  cancelIntent,
  createRequest,
  requestView,
  myRequests,
  respond,
  passengerRespond,
  inviteFromIntent,
  cancelRequest,
  expireStale,
  demandNearTrip,
  adminList,
  publicTripCard,
  confirmPrepaidRequest,
};
