const prisma = require('../config/db');
const notificationService = require('./notificationService');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/** Live only: partner accepted → until trip ends. No post-trip history. */
const CHAT_STATUSES = new Set([
  'ASSIGNED',
  'DRIVER_ARRIVING',
  'ARRIVED',
  'IN_PROGRESS',
]);

function shape(row) {
  return {
    id: row.id,
    rideId: row.rideId,
    senderId: row.senderId,
    role: row.role,
    text: row.text || '',
    imageUrl: row.imageUrl || null,
    readAt: row.readAt,
    createdAt: row.createdAt,
    senderName: row.sender?.name || null,
  };
}

async function loadRideForChat(rideId) {
  return prisma.ride.findUnique({
    where: { id: rideId },
    include: {
      customer: { select: { id: true, userId: true } },
      driver: { select: { id: true, userId: true } },
    },
  });
}

function partyOf(ride, user) {
  if (user.customer && ride.customerId === user.customer.id) return 'CUSTOMER';
  if (user.driver && ride.driverId === user.driver.id) return 'DRIVER';
  return null;
}

async function assertCanChat(ride, user) {
  if (!ride) throw bad('Ride not found', 404);
  const role = partyOf(ride, user);
  if (!role) throw bad('Not your ride', 403);
  if (!ride.driverId) throw bad('Chat opens after a partner is assigned', 409);
  if (!CHAT_STATUSES.has(String(ride.status || '').toUpperCase())) {
    throw bad('Chat is closed for this ride', 409);
  }
  return role;
}

/** Wipe ephemeral in-ride messages when the trip completes or is cancelled. */
async function clearForRide(rideId) {
  if (!rideId) return { deleted: 0 };
  const result = await prisma.rideMessage.deleteMany({ where: { rideId } });
  return { deleted: result.count };
}

async function list(user, rideId, { after } = {}) {
  const ride = await loadRideForChat(rideId);
  await assertCanChat(ride, user); // closed after COMPLETED / CANCELLED
  const where = { rideId };
  if (after) {
    const at = new Date(after);
    if (!Number.isNaN(at.getTime())) where.createdAt = { gt: at };
  }
  const rows = await prisma.rideMessage.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    take: 200,
    include: { sender: { select: { name: true } } },
  });
  return rows.map(shape);
}

async function send(user, rideId, body = {}, io = null) {
  const ride = await loadRideForChat(rideId);
  const role = await assertCanChat(ride, user);
  const text = body.text != null ? String(body.text).trim().slice(0, 1000) : '';
  const imageUrl = body.imageUrl ? String(body.imageUrl).trim().slice(0, 500) : null;
  if (!text) throw bad('Enter a message');

  const row = await prisma.rideMessage.create({
    data: {
      rideId,
      senderId: user.id,
      role,
      text: text || null,
      imageUrl,
    },
    include: { sender: { select: { name: true } } },
  });
  const msg = shape(row);

  if (io) {
    io.to(`ride:${rideId}`).emit('ride:chat', msg);
  }

  const otherUserId =
    role === 'CUSTOMER' ? ride.driver?.userId : ride.customer?.userId;
  if (otherUserId && otherUserId !== user.id) {
    const who = String(msg.senderName || user.name || '').trim().split(/\s+/)[0] || 'Partner';
    const preview = text.slice(0, 120);
    // Push only — never write to the in-app Notifications inbox
    notificationService
      .notifyUser(
        otherUserId,
        who,
        preview,
        {
          type: 'RIDE_CHAT',
          event: 'RIDE_CHAT',
          rideId,
          messageId: msg.id,
        },
        { channelId: 'rides', store: false }
      )
      .catch(() => {});
  }

  return msg;
}

async function markRead(user, rideId) {
  const ride = await loadRideForChat(rideId);
  const role = await assertCanChat(ride, user);
  const otherRole = role === 'CUSTOMER' ? 'DRIVER' : 'CUSTOMER';
  const result = await prisma.rideMessage.updateMany({
    where: { rideId, role: otherRole, readAt: null },
    data: { readAt: new Date() },
  });
  return { updated: result.count };
}

module.exports = { list, send, markRead, clearForRide, shape, CHAT_STATUSES };
