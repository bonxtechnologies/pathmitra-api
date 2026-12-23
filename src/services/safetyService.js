/**
 * SOS incidents. Pressing SOS freezes a snapshot (people, vehicle, trip, last location), starts a
 * fast location trail, alerts the safety desk (admin panel polls /api/admin/alerts), the on-call
 * phones and the user's emergency contacts.
 */
const prisma = require('../config/db');
const auditService = require('./auditService');
const settingsService = require('./settingsService');
const smsService = require('./smsService');
const locationStore = require('./locationStore');
const notificationService = require('./notificationService');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const OPEN = ['OPEN', 'ACKNOWLEDGED'];
/** Passenger can SOS from SEARCHING onward; partner from ASSIGNED onward */
const PASSENGER_SOS_RIDES = ['SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
const PARTNER_SOS_RIDES = ['ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];
const ACTIVE_RIDES = PARTNER_SOS_RIDES;
const MAX_CONTACTS = 5;
const PING_MIN_MS = 3000;

const person = (u) => (u ? { id: u.id, name: u.name || null, phone: u.phone } : null);
const vehicleOf = (v) => (v ? { plateNumber: v.plateNumber, make: v.make, model: v.model, color: v.color, isCommercial: v.isCommercial } : null);
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function incidentNumber() {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `SOS-${ymd}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function mapsLink(lat, lng) {
  return lat != null && lng != null ? `https://maps.google.com/?q=${lat},${lng}` : null;
}

async function rideSnapshot(ride) {
  const last = await locationStore.getRideLocation(ride.id).catch(() => null);
  return {
    kind: 'RIDE',
    rideId: ride.id,
    rideNumber: ride.rideNumber,
    status: ride.status,
    type: ride.type,
    pickup: ride.pickupAddress,
    drop: ride.dropAddress,
    customer: person(ride.customer?.user),
    partner: person(ride.driver?.user),
    vehicle: vehicleOf(ride.vehicle),
    category: ride.category?.name || null,
    lastVehicleLocation: last ? { lat: last.lat, lng: last.lng, at: last.at || last.recordedAt || null } : null,
  };
}

async function routeTripSnapshot(trip, bookingId = null) {
  const onboard = trip.bookings.filter((b) => b.status === 'BOARDED' && b.kind === 'SEAT');
  const booking = bookingId ? trip.bookings.find((b) => b.id === bookingId) : null;
  const stopName = (seq) => trip.stops.find((s) => s.seq === seq)?.name || null;
  return {
    kind: 'ROUTE_TRIP',
    routeTripId: trip.id,
    tripNumber: trip.tripNumber,
    status: trip.status,
    route: trip.stops.map((s) => s.name).join(' → '),
    partner: person(trip.driver?.user),
    vehicle: vehicleOf(trip.vehicle),
    lastVehicleLocation: trip.currentLat != null ? { lat: trip.currentLat, lng: trip.currentLng, at: trip.lastLocationAt } : null,
    booking: booking
      ? { id: booking.id, code: booking.code, from: stopName(booking.fromSeq), to: stopName(booking.toSeq), seats: booking.seats }
      : null,
    onboard: onboard.map((b) => ({
      code: b.code,
      seats: b.seats,
      from: stopName(b.fromSeq),
      to: stopName(b.toSeq),
      passenger: person(b.customer?.user) || { name: b.source === 'OFFLINE' ? 'Offline passenger' : null },
    })),
  };
}

const TRIP_INCLUDE = {
  driver: { include: { user: true } },
  vehicle: true,
  stops: { orderBy: { seq: 'asc' } },
  bookings: { include: { customer: { include: { user: true } } } },
};

/** Finds what the user is doing right now when the app did not say */
async function resolveContext(user, { rideId, routeBookingId, routeTripId }) {
  const rideInclude = { customer: { include: { user: true } }, driver: { include: { user: true } }, vehicle: true, category: true };
  let ride = null;
  if (rideId) {
    ride = await prisma.ride.findUnique({ where: { id: String(rideId) }, include: rideInclude });
    const mine = ride && (ride.customer?.userId === user.id || ride.driver?.userId === user.id);
    if (!mine) ride = null;
    else if (ride.driver?.userId === user.id && !PARTNER_SOS_RIDES.includes(ride.status)) ride = null;
    else if (ride.customer?.userId === user.id && !PASSENGER_SOS_RIDES.includes(ride.status)) ride = null;
  }
  if (!ride && !routeBookingId && !routeTripId) {
    if (user.customer) {
      ride = await prisma.ride.findFirst({
        where: { customerId: user.customer.id, status: { in: PASSENGER_SOS_RIDES } },
        orderBy: { createdAt: 'desc' },
        include: rideInclude,
      });
    }
    if (!ride && user.driver) {
      ride = await prisma.ride.findFirst({
        where: { driverId: user.driver.id, status: { in: PARTNER_SOS_RIDES } },
        orderBy: { createdAt: 'desc' },
        include: rideInclude,
      });
    }
  }
  if (ride) return { rideId: ride.id, snapshot: await rideSnapshot(ride), counterpartyUserIds: rideCounterparties(ride, user.id) };

  let trip = null;
  let bookingId = null;
  if (routeBookingId && user.customer) {
    const booking = await prisma.routeBooking.findFirst({
      where: { id: String(routeBookingId), customerId: user.customer.id, status: { in: ['CONFIRMED', 'BOARDED'] } },
    });
    if (booking) {
      bookingId = booking.id;
      trip = await prisma.routeTrip.findUnique({ where: { id: booking.tripId }, include: TRIP_INCLUDE });
      if (trip && !['SCHEDULED', 'RUNNING'].includes(trip.status)) trip = null;
    }
  }
  if (!trip && routeTripId && user.driver) {
    trip = await prisma.routeTrip.findFirst({
      where: { id: String(routeTripId), driverId: user.driver.id, status: { in: ['SCHEDULED', 'RUNNING'] } },
      include: TRIP_INCLUDE,
    });
    // SCHEDULED SOS only when there is at least one live booking
    if (trip?.status === 'SCHEDULED') {
      const live = (trip.bookings || []).some((b) => ['CONFIRMED', 'BOARDED'].includes(b.status));
      if (!live) trip = null;
    }
  }
  if (!trip && user.driver) {
    trip = await prisma.routeTrip.findFirst({
      where: { driverId: user.driver.id, status: 'RUNNING' },
      include: TRIP_INCLUDE,
    });
    if (!trip) {
      trip = await prisma.routeTrip.findFirst({
        where: {
          driverId: user.driver.id,
          status: 'SCHEDULED',
          bookings: { some: { status: { in: ['CONFIRMED', 'BOARDED'] } } },
        },
        orderBy: { departAt: 'asc' },
        include: TRIP_INCLUDE,
      });
    }
  }
  if (!trip && user.customer) {
    const booking = await prisma.routeBooking.findFirst({
      where: {
        customerId: user.customer.id,
        status: { in: ['CONFIRMED', 'BOARDED'] },
        trip: { status: { in: ['SCHEDULED', 'RUNNING'] } },
      },
      orderBy: [{ boardedAt: 'desc' }, { createdAt: 'desc' }],
      include: { trip: true },
    });
    if (booking) {
      bookingId = booking.id;
      trip = await prisma.routeTrip.findUnique({ where: { id: booking.tripId }, include: TRIP_INCLUDE });
    }
  }
  if (trip) {
    return {
      routeTripId: trip.id,
      routeBookingId: bookingId,
      snapshot: await routeTripSnapshot(trip, bookingId),
      counterpartyUserIds: routeCounterparties(trip, user.id),
    };
  }
  return { snapshot: { kind: 'NONE' }, counterpartyUserIds: [] };
}

function rideCounterparties(ride, raisedByUserId) {
  const ids = [];
  if (ride.customer?.userId && ride.customer.userId !== raisedByUserId) ids.push(ride.customer.userId);
  if (ride.driver?.userId && ride.driver.userId !== raisedByUserId) ids.push(ride.driver.userId);
  return ids;
}

function routeCounterparties(trip, raisedByUserId) {
  const ids = [];
  if (trip.driver?.userId && trip.driver.userId !== raisedByUserId) ids.push(trip.driver.userId);
  for (const b of trip.bookings || []) {
    if (!['CONFIRMED', 'BOARDED'].includes(b.status)) continue;
    const uid = b.customer?.userId;
    if (uid && uid !== raisedByUserId) ids.push(uid);
  }
  return [...new Set(ids)];
}

async function alertContacts(incident, user, snapshot, counterpartyUserIds = []) {
  const [contacts, safety, counterparties, customer] = await Promise.all([
    prisma.emergencyContact.findMany({
      where: { userId: user.id, shareTripUpdates: true },
    }),
    settingsService.get('safety'),
    counterpartyUserIds.length
      ? prisma.user.findMany({ where: { id: { in: counterpartyUserIds } }, select: { id: true, phone: true, name: true } })
      : Promise.resolve([]),
    prisma.customer.findUnique({ where: { userId: user.id }, select: { shareTripStatus: true } }),
  ]);
  // Global ride-pref kill switch: shareTripStatus === false → skip contact SMS
  const allowShare = customer?.shareTripStatus !== false;
  const alertList = allowShare ? contacts : [];
  const where = mapsLink(incident.lat, incident.lng);
  const plate = snapshot.vehicle?.plateNumber ? ` Vehicle ${snapshot.vehicle.plateNumber}.` : '';
  const who = `${user.name || 'A Path Mitra user'} (${user.phone})`;
  const forContacts = `SOS: ${who} pressed the emergency button on Path Mitra.${where ? ` Location: ${where}` : ''}${plate} Call them or dial 112 if you cannot reach them.`;
  const forDesk = `[Path Mitra SOS ${incident.number}] ${who}, ${user.role === 'DRIVER' ? 'partner' : 'passenger'}.${where ? ` ${where}` : ''}${plate}`;
  const forCounterparty = `Path Mitra SOS: the other person on your trip pressed the emergency button.${where ? ` Location: ${where}` : ''} Stay safe and dial 112 if needed.`;
  const jobs = [
    ...alertList.map((c) => smsService.sendText(c.phone, forContacts)),
    ...(Array.isArray(safety.onCallPhones) ? safety.onCallPhones : []).map((p) => smsService.sendText(p, forDesk)),
    ...counterparties.filter((u) => u.phone).map((u) => smsService.sendText(u.phone, forCounterparty)),
  ];
  const results = await Promise.allSettled(jobs);
  await Promise.allSettled(
    counterparties.map((u) =>
      notificationService.notifyUser(
        u.id,
        'SOS on your trip',
        'The other person pressed the emergency button. Safety team has been alerted.',
        {
          type: 'SOS',
          incidentId: incident.id,
          number: incident.number,
          i18nTitleKey: 'notify.sos.counterparty.title',
          i18nBodyKey: 'notify.sos.counterparty.body',
          i18nVars: {},
        },
        { channelId: 'rides' }
      )
    )
  );
  return {
    contacts: alertList.length,
    onCall: (Array.isArray(safety.onCallPhones) ? safety.onCallPhones : []).length,
    counterparties: counterparties.length,
    failed: results.filter((r) => r.status === 'rejected').length,
  };
}

async function raise(user, body = {}) {
  const lat = num(body.lat);
  const lng = num(body.lng);
  const existing = await prisma.incident.findFirst({
    where: { raisedById: user.id, status: { in: OPEN }, createdAt: { gte: new Date(Date.now() - 6 * 3600 * 1000) } },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) {
    await prisma.incidentEvent.create({ data: { incidentId: existing.id, type: 'SOS_PRESSED_AGAIN', actorId: user.id } });
    if (lat != null && lng != null) await addLocation(user, existing.id, { lat, lng });
    return existing;
  }

  const ctx = await resolveContext(user, body);
  const snapshot = {
    ...ctx.snapshot,
    raisedBy: { ...person(user), role: user.role },
    at: new Date().toISOString(),
    location: lat != null ? { lat, lng, maps: mapsLink(lat, lng) } : null,
  };
  const incident = await prisma.incident.create({
    data: {
      number: incidentNumber(),
      raisedById: user.id,
      raisedRole: user.role === 'DRIVER' ? 'DRIVER' : 'CUSTOMER',
      rideId: ctx.rideId || null,
      routeTripId: ctx.routeTripId || null,
      routeBookingId: ctx.routeBookingId || null,
      lat,
      lng,
      note: body.note ? String(body.note).slice(0, 500) : null,
      snapshot,
      events: { create: { type: 'RAISED', actorId: user.id, note: body.note ? String(body.note).slice(0, 500) : null } },
      ...(lat != null && lng != null && { locations: { create: { lat, lng } } }),
    },
  });
  await auditService.record({ userId: user.id, role: user.role }, { action: 'SOS_RAISED', entity: 'Incident', entityId: incident.id, meta: { number: incident.number } });
  alertContacts(incident, user, snapshot, ctx.counterpartyUserIds || [])
    .then((sent) => prisma.incidentEvent.create({ data: { incidentId: incident.id, type: 'ALERTS_SENT', meta: sent } }))
    .catch((e) => console.error('[sos] alerts failed', e.message));
  return incident;
}

const lastPing = new Map();
async function addLocation(user, id, { lat, lng }) {
  const la = num(lat);
  const ln = num(lng);
  if (la == null || ln == null) throw bad('lat and lng are required');
  const incident = await prisma.incident.findUnique({ where: { id } });
  if (!incident || incident.raisedById !== user.id) throw bad('Incident not found', 404);
  if (!OPEN.includes(incident.status)) return { tracking: false };
  if (Date.now() - (lastPing.get(id) || 0) < PING_MIN_MS) return { tracking: true };
  lastPing.set(id, Date.now());
  if (lastPing.size > 2000) lastPing.clear();
  await prisma.$transaction([
    prisma.incidentLocation.create({ data: { incidentId: id, lat: la, lng: ln } }),
    prisma.incident.update({ where: { id }, data: { lat: la, lng: ln } }),
  ]);
  return { tracking: true };
}

async function markSafe(user, id) {
  const incident = await prisma.incident.findUnique({ where: { id } });
  if (!incident || incident.raisedById !== user.id) throw bad('Incident not found', 404);
  await prisma.incidentEvent.create({ data: { incidentId: id, type: 'USER_MARKED_SAFE', actorId: user.id } });
  return prisma.incident.findUnique({ where: { id } });
}

async function activeFor(user) {
  const incident = await prisma.incident.findFirst({
    where: { raisedById: user.id, status: { in: OPEN } },
    orderBy: { createdAt: 'desc' },
    include: { events: { orderBy: { createdAt: 'asc' } } },
  });
  if (!incident) return null;
  const settings = await settingsService.get('safety');
  return {
    id: incident.id,
    number: incident.number,
    status: incident.status,
    createdAt: incident.createdAt,
    acknowledged: incident.status === 'ACKNOWLEDGED',
    markedSafe: incident.events.some((e) => e.type === 'USER_MARKED_SAFE'),
    pingSeconds: Number(settings.sosPingSeconds) || 5,
  };
}

// ---------- Emergency contacts ----------

function cleanPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(digits)) throw bad('Enter a valid 10-digit mobile number');
  return digits;
}

async function listContacts(user) {
  return prisma.emergencyContact.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
}

async function addContact(user, { name, phone, shareTripUpdates }) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw bad('Enter a name');
  const p = cleanPhone(phone);
  if (p === String(user.phone).slice(-10)) throw bad('Add someone other than yourself');
  const count = await prisma.emergencyContact.count({ where: { userId: user.id } });
  if (count >= MAX_CONTACTS) throw bad(`You can add up to ${MAX_CONTACTS} emergency contacts`);
  const share = shareTripUpdates === undefined ? true : Boolean(shareTripUpdates);
  return prisma.emergencyContact.upsert({
    where: { userId_phone: { userId: user.id, phone: p } },
    create: { userId: user.id, name: n, phone: p, shareTripUpdates: share },
    update: { name: n, shareTripUpdates: share },
  });
}

async function updateContact(user, id, patch = {}) {
  const existing = await prisma.emergencyContact.findFirst({ where: { id, userId: user.id } });
  if (!existing) throw bad('Contact not found', 404);
  const data = {};
  if (patch.name !== undefined) {
    const n = String(patch.name || '').trim().slice(0, 60);
    if (!n) throw bad('Enter a name');
    data.name = n;
  }
  if (patch.phone !== undefined) {
    const p = cleanPhone(patch.phone);
    if (p === String(user.phone).slice(-10)) throw bad('Add someone other than yourself');
    data.phone = p;
  }
  if (patch.shareTripUpdates !== undefined) {
    data.shareTripUpdates = Boolean(patch.shareTripUpdates);
  }
  if (!Object.keys(data).length) return existing;
  try {
    return await prisma.emergencyContact.update({ where: { id }, data });
  } catch (e) {
    if (e.code === 'P2002') throw bad('That phone is already in your contacts');
    throw e;
  }
}

async function removeContact(user, id) {
  await prisma.emergencyContact.deleteMany({ where: { id, userId: user.id } });
  return { removed: true };
}

// ---------- Safety desk (admin) ----------

async function names(ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return {};
  const users = await prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true, phone: true, role: true } });
  return Object.fromEntries(users.map((u) => [u.id, u]));
}

async function listIncidents({ status } = {}) {
  const where = status === 'ACTIVE' ? { status: { in: OPEN } } : status ? { status } : {};
  const rows = await prisma.incident.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200,
    include: { raisedBy: { select: { id: true, name: true, phone: true, role: true } } },
  });
  const who = await names(rows.map((r) => r.assignedTo));
  return rows.map((r) => ({ ...r, assignee: r.assignedTo ? who[r.assignedTo] || null : null }));
}

async function incidentDetail(id) {
  const incident = await prisma.incident.findUnique({
    where: { id },
    include: {
      raisedBy: { select: { id: true, name: true, phone: true, role: true } },
      events: { orderBy: { createdAt: 'asc' } },
      locations: { orderBy: { recordedAt: 'asc' }, take: 2000 },
    },
  });
  if (!incident) throw bad('Incident not found', 404);
  const who = await names([incident.assignedTo, ...incident.events.map((e) => e.actorId)]);
  let liveVehicle = null;
  if (incident.rideId) {
    const last = await locationStore.getRideLocation(incident.rideId).catch(() => null);
    if (last) liveVehicle = { lat: last.lat, lng: last.lng };
  } else if (incident.routeTripId) {
    const trip = await prisma.routeTrip.findUnique({ where: { id: incident.routeTripId }, select: { currentLat: true, currentLng: true, lastLocationAt: true } });
    if (trip?.currentLat != null) liveVehicle = { lat: trip.currentLat, lng: trip.currentLng, at: trip.lastLocationAt };
  }
  const contacts = await prisma.emergencyContact.findMany({
    where: { userId: incident.raisedById },
    select: { name: true, phone: true, shareTripUpdates: true },
  });
  return {
    ...incident,
    assignee: incident.assignedTo ? who[incident.assignedTo] || null : null,
    events: incident.events.map((e) => ({ ...e, actor: e.actorId ? who[e.actorId] || null : null })),
    liveVehicle,
    emergencyContacts: contacts,
  };
}

async function deskEvent(req, id, type, note, data = {}) {
  const incident = await prisma.incident.findUnique({ where: { id } });
  if (!incident) throw bad('Incident not found', 404);
  if (type === 'ACKNOWLEDGED' && incident.status !== 'OPEN') throw bad('This incident is already being handled', 409);
  if (['RESOLVED', 'FALSE_ALARM'].includes(type) && !OPEN.includes(incident.status)) throw bad('This incident is already closed', 409);
  const [updated] = await prisma.$transaction([
    prisma.incident.update({ where: { id }, data }),
    prisma.incidentEvent.create({ data: { incidentId: id, type, note: note ? String(note).slice(0, 2000) : null, actorId: req.user.id } }),
  ]);
  await auditService.record(req, {
    action: `INCIDENT_${type}`,
    entity: 'Incident',
    entityId: id,
    before: { status: incident.status, assignedTo: incident.assignedTo },
    after: { status: updated.status, assignedTo: updated.assignedTo },
    reason: note,
  });
  return updated;
}

function acknowledge(req, id) {
  return deskEvent(req, id, 'ACKNOWLEDGED', null, { status: 'ACKNOWLEDGED', acknowledgedAt: new Date(), assignedTo: req.user.id });
}

function addNote(req, id, note) {
  if (!String(note || '').trim()) throw bad('Write a note');
  return deskEvent(req, id, 'NOTE', note);
}

function logCall(req, id, { to, note }) {
  return deskEvent(req, id, 'CALL', `${to ? `Called ${to}. ` : ''}${note || ''}`.trim());
}

function resolve(req, id, { resolution, falseAlarm }) {
  if (!String(resolution || '').trim()) throw bad('Write how this was resolved');
  return deskEvent(req, id, falseAlarm ? 'FALSE_ALARM' : 'RESOLVED', resolution, {
    status: falseAlarm ? 'FALSE_ALARM' : 'RESOLVED',
    resolvedAt: new Date(),
    resolution: String(resolution).slice(0, 2000),
  });
}

module.exports = {
  raise,
  addLocation,
  markSafe,
  activeFor,
  listContacts,
  addContact,
  updateContact,
  removeContact,
  listIncidents,
  incidentDetail,
  acknowledge,
  addNote,
  logCall,
  resolve,
};
