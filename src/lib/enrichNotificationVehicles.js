/**
 * Attach categorySlug / vehicleCategory on inbox rows that were stored
 * before those fields were written at send time. Apps use them for vehicle icons.
 */
const prisma = require('../config/db');

function dataOf(row) {
  return row?.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
}

function hasVehicleHint(data) {
  return Boolean(data.categorySlug || data.vehicleCategory || data.category);
}

async function enrichNotificationVehicles(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;

  const rideIds = [];
  const tripIds = [];
  const bookingIds = [];
  const requestIds = [];
  for (const row of list) {
    const data = dataOf(row);
    if (hasVehicleHint(data)) continue;
    if (data.rideId) rideIds.push(String(data.rideId));
    if (data.tripId) tripIds.push(String(data.tripId));
    if (data.bookingId) bookingIds.push(String(data.bookingId));
    if (data.requestId) requestIds.push(String(data.requestId));
  }

  const rides = rideIds.length
    ? await prisma.ride.findMany({
        where: { id: { in: [...new Set(rideIds)] } },
        select: { id: true, category: { select: { slug: true, name: true } } },
      })
    : [];
  const trips = tripIds.length
    ? await prisma.routeTrip.findMany({
        where: { id: { in: [...new Set(tripIds)] } },
        select: { id: true, vehicle: { select: { category: { select: { slug: true, name: true } } } } },
      })
    : [];
  const bookings = bookingIds.length
    ? await prisma.routeBooking.findMany({
        where: { id: { in: [...new Set(bookingIds)] } },
        select: {
          id: true,
          trip: { select: { vehicle: { select: { category: { select: { slug: true, name: true } } } } } },
        },
      })
    : [];
  const requests = requestIds.length
    ? await prisma.corridorRequest.findMany({
        where: { id: { in: [...new Set(requestIds)] } },
        select: {
          id: true,
          trip: { select: { vehicle: { select: { category: { select: { slug: true, name: true } } } } } },
        },
      })
    : [];

  const rideById = Object.fromEntries(rides.map((r) => [r.id, r.category]));
  const tripById = Object.fromEntries(trips.map((t) => [t.id, t.vehicle?.category]));
  const bookingById = Object.fromEntries(bookings.map((b) => [b.id, b.trip?.vehicle?.category]));
  const requestById = Object.fromEntries(requests.map((r) => [r.id, r.trip?.vehicle?.category]));

  return list.map((row) => {
    const data = dataOf(row);
    if (hasVehicleHint(data)) return row;
    const category =
      (data.rideId && rideById[data.rideId]) ||
      (data.tripId && tripById[data.tripId]) ||
      (data.bookingId && bookingById[data.bookingId]) ||
      (data.requestId && requestById[data.requestId]) ||
      null;
    if (!category?.slug && !category?.name) return row;
    return {
      ...row,
      data: {
        ...data,
        ...(category.slug ? { categorySlug: category.slug } : {}),
        vehicleCategory: category.name || category.slug,
      },
    };
  });
}

module.exports = { enrichNotificationVehicles };
