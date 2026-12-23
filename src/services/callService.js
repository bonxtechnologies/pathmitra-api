/**
 * In-app voice calls via Agora RTC (internet data).
 * Max duration: 60 seconds per session (both sides share one clock).
 */
const crypto = require('crypto');
const prisma = require('../config/db');
const redis = require('../config/redis');
const config = require('../config');
const { appError } = require('../lib/i18n');
const notificationService = require('./notificationService');

const MAX_CALL_SEC = () => Number(config.agora?.maxCallSec) || 60;
const RING_SEC = 45;
const SESSION_TTL_SEC = 180;
const KEY = (id) => `call:session:${id}`;
const ACTIVE_KEY = (scope) => `call:active:${scope}`;

function agoraConfigured() {
  return Boolean(config.agora?.appId && config.agora?.appCertificate);
}

function uidFromUserId(userId) {
  const h = crypto.createHash('sha1').update(String(userId)).digest();
  const n = h.readUInt32BE(0) % 2147483646;
  return n + 1;
}

function buildToken(channel, uid, expireSec) {
  if (!agoraConfigured()) return null;
  const { RtcTokenBuilder, RtcRole } = require('agora-token');
  const expireAt = Math.floor(Date.now() / 1000) + expireSec;
  return RtcTokenBuilder.buildTokenWithUid(
    config.agora.appId,
    config.agora.appCertificate,
    channel,
    uid,
    RtcRole.PUBLISHER,
    expireAt,
    expireAt
  );
}

async function saveSession(session) {
  await redis.setJson(KEY(session.id), session, SESSION_TTL_SEC);
}

async function loadSession(id) {
  return redis.getJson(KEY(id));
}

function remainingSec(session) {
  if (!session || session.status === 'ENDED') return 0;
  if (!session.connectedAt) {
    const elapsed = Math.floor((Date.now() - new Date(session.createdAt).getTime()) / 1000);
    return Math.max(0, RING_SEC - elapsed);
  }
  const max = MAX_CALL_SEC();
  const elapsed = Math.floor((Date.now() - new Date(session.connectedAt).getTime()) / 1000);
  return Math.max(0, max - elapsed);
}

function incomingPayload(session) {
  return {
    callId: session.id,
    rideId: session.rideId || null,
    routeBookingId: session.routeBookingId || null,
    callerUserId: session.callerUserId,
    calleeUserId: session.calleeUserId,
    peerName: session.caller?.name || 'Path Mitra',
    peerAvatar: session.caller?.avatarUrl || null,
    subtitle: session.pickupAddress || null,
    maxSec: MAX_CALL_SEC(),
  };
}

function emitIncoming(io, session) {
  if (!io || !session) return;
  const payload = incomingPayload(session);
  io.to(`user:${session.calleeUserId}`).emit('call:incoming', payload);
  // Ride room backup for ActiveRide sockets — clients must ignore rings they placed
  if (session.rideId) io.to(`ride:${session.rideId}`).emit('call:incoming', payload);
  if (process.env.NODE_ENV !== 'production') {
    const size = io.sockets?.adapter?.rooms?.get(`user:${session.calleeUserId}`)?.size || 0;
    console.log('[call] ringing', {
      callId: session.id,
      calleeUserId: session.calleeUserId,
      roomSockets: size,
      rideId: session.rideId,
      routeBookingId: session.routeBookingId,
    });
  }
}

function emitEnded(io, session) {
  if (!io || !session) return;
  io.to(`user:${session.callerUserId}`).emit('call:ended', { callId: session.id });
  io.to(`user:${session.calleeUserId}`).emit('call:ended', { callId: session.id });
}

async function expireIfNeeded(session, io) {
  if (!session || session.status === 'ENDED') return session;
  if (remainingSec(session) > 0) return session;
  session.status = 'ENDED';
  session.endedAt = session.endedAt || new Date().toISOString();
  await saveSession(session);
  await redis.del(ACTIVE_KEY(session.scope));
  emitEnded(io, session);
  return session;
}

function publicSession(session, forUserId) {
  const uid = uidFromUserId(forUserId);
  const rem = remainingSec(session);
  const token =
    session.status === 'ENDED' || rem <= 0
      ? null
      : buildToken(session.channel, uid, Math.max(rem + 30, 90));
  return {
    id: session.id,
    channel: session.channel,
    appId: agoraConfigured() ? config.agora.appId : null,
    demo: !agoraConfigured(),
    token,
    uid,
    maxSec: MAX_CALL_SEC(),
    remainingSec: rem,
    status: rem <= 0 ? 'ENDED' : session.status,
    rideId: session.rideId || null,
    routeBookingId: session.routeBookingId || null,
    callerUserId: session.callerUserId,
    calleeUserId: session.calleeUserId,
    peer: forUserId === session.callerUserId ? session.callee : session.caller,
    direction: forUserId === session.callerUserId ? 'outgoing' : 'incoming',
  };
}

async function resolveParties(user, { rideId, routeBookingId }) {
  if (rideId) {
    const ride = await prisma.ride.findUnique({
      where: { id: String(rideId) },
      include: {
        customer: { select: { userId: true, user: { select: { id: true, name: true, phone: true, avatarUrl: true } } } },
        driver: { select: { userId: true, user: { select: { id: true, name: true, phone: true, avatarUrl: true } } } },
      },
    });
    if (!ride) throw appError('NOT_FOUND', 404, null, 'Ride not found');
    const customerUserId = ride.customer?.userId;
    const driverUserId = ride.driver?.userId;
    if (!customerUserId || !driverUserId) {
      throw appError('VALIDATION', 409, null, 'Both parties must be assigned before calling');
    }
    if (user.id !== customerUserId && user.id !== driverUserId) {
      throw appError('FORBIDDEN', 403, null, 'Not part of this ride');
    }
    const callerIsDriver = user.id === driverUserId;
    return {
      scope: `ride:${ride.id}`,
      rideId: ride.id,
      routeBookingId: null,
      callerUserId: user.id,
      calleeUserId: callerIsDriver ? customerUserId : driverUserId,
      caller: callerIsDriver
        ? { name: ride.driver.user?.name, phone: ride.driver.user?.phone, avatarUrl: ride.driver.user?.avatarUrl }
        : { name: ride.customer.user?.name, phone: ride.customer.user?.phone, avatarUrl: ride.customer.user?.avatarUrl },
      callee: callerIsDriver
        ? { name: ride.customer.user?.name, phone: ride.customer.user?.phone, avatarUrl: ride.customer.user?.avatarUrl }
        : { name: ride.driver.user?.name, phone: ride.driver.user?.phone, avatarUrl: ride.driver.user?.avatarUrl },
      pickupAddress: ride.pickupAddress || null,
    };
  }

  if (routeBookingId) {
    const booking = await prisma.routeBooking.findUnique({
      where: { id: String(routeBookingId) },
      include: {
        customer: { select: { userId: true, user: { select: { id: true, name: true, phone: true, avatarUrl: true } } } },
        trip: {
          include: {
            driver: { select: { userId: true, user: { select: { id: true, name: true, phone: true, avatarUrl: true } } } },
            stops: { orderBy: { seq: 'asc' }, select: { seq: true, name: true } },
          },
        },
      },
    });
    if (!booking) throw appError('NOT_FOUND', 404, null, 'Booking not found');
    const customerUserId = booking.customer?.userId;
    const driverUserId = booking.trip?.driver?.userId;
    if (!customerUserId || !driverUserId) {
      throw appError('VALIDATION', 409, null, 'Both parties must be assigned before calling');
    }
    if (user.id !== customerUserId && user.id !== driverUserId) {
      throw appError('FORBIDDEN', 403, null, 'Not part of this booking');
    }
    const stop = booking.trip.stops?.find((s) => s.seq === booking.fromSeq);
    const callerIsDriver = user.id === driverUserId;
    return {
      scope: `booking:${booking.id}`,
      rideId: null,
      routeBookingId: booking.id,
      callerUserId: user.id,
      calleeUserId: callerIsDriver ? customerUserId : driverUserId,
      caller: callerIsDriver
        ? {
            name: booking.trip.driver.user?.name,
            phone: booking.trip.driver.user?.phone,
            avatarUrl: booking.trip.driver.user?.avatarUrl,
          }
        : {
            name: booking.customer.user?.name || booking.receiverName || 'Passenger',
            phone: booking.customer.user?.phone || booking.receiverPhone || null,
            avatarUrl: booking.customer.user?.avatarUrl || null,
          },
      callee: callerIsDriver
        ? {
            name: booking.customer.user?.name || booking.receiverName || 'Passenger',
            phone: booking.customer.user?.phone || booking.receiverPhone || null,
            avatarUrl: booking.customer.user?.avatarUrl || null,
          }
        : {
            name: booking.trip.driver.user?.name,
            phone: booking.trip.driver.user?.phone,
            avatarUrl: booking.trip.driver.user?.avatarUrl,
          },
      pickupAddress: stop?.name || null,
    };
  }

  throw appError('VALIDATION', 400, null, 'rideId or routeBookingId required');
}

async function start(user, body, io) {
  const parties = await resolveParties(user, body || {});
  const existingId = await redis.get(ACTIVE_KEY(parties.scope));
  if (existingId) {
    const existing = await loadSession(existingId);
    if (existing && existing.status !== 'ENDED' && remainingSec(existing) > 0) {
      if (existing.callerUserId === user.id || existing.calleeUserId === user.id) {
        if (existing.status === 'RINGING' && existing.callerUserId === user.id) {
          emitIncoming(io, existing);
        }
        return publicSession(existing, user.id);
      }
      throw appError('CALL_IN_PROGRESS', 409, null, 'A call is already in progress for this trip');
    }
  }

  const id = crypto.randomBytes(8).toString('hex');
  const channel = `pm_${parties.rideId || parties.routeBookingId}_${id}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 64);
  const session = {
    id,
    channel,
    scope: parties.scope,
    rideId: parties.rideId,
    routeBookingId: parties.routeBookingId,
    callerUserId: parties.callerUserId,
    calleeUserId: parties.calleeUserId,
    caller: parties.caller,
    callee: parties.callee,
    pickupAddress: parties.pickupAddress,
    status: 'RINGING',
    createdAt: new Date().toISOString(),
    connectedAt: null,
    endedAt: null,
  };
  await saveSession(session);
  await redis.set(ACTIVE_KEY(parties.scope), id, SESSION_TTL_SEC);

  if (io) emitIncoming(io, session);
  else console.warn('[call] no io — cannot emit call:incoming');
  notificationService
    .notifyUser(
      parties.calleeUserId,
      'Incoming call',
      `${parties.caller?.name || 'Path Mitra'} is calling (max 1 min)`,
      { type: 'IN_APP_CALL', ...incomingPayload(session) },
      { channelId: 'rides', store: false }
    )
    .catch(() => {});

  return publicSession(session, user.id);
}

async function join(user, callId, io) {
  const session = await loadSession(callId);
  if (!session) throw appError('NOT_FOUND', 404, null, 'Call not found');
  if (user.id !== session.callerUserId && user.id !== session.calleeUserId) {
    throw appError('FORBIDDEN', 403, null, 'Not part of this call');
  }
  await expireIfNeeded(session, io);
  if (session.status === 'ENDED' || remainingSec(session) <= 0) {
    throw appError('CALL_ENDED', 409, null, 'This call has ended (1 minute limit)');
  }
  // Caller may refresh tokens while ringing. Only the callee answering connects the call.
  if (user.id === session.calleeUserId && !session.connectedAt) {
    session.connectedAt = new Date().toISOString();
    session.status = 'CONNECTED';
    await saveSession(session);
    io?.to(`user:${session.callerUserId}`).emit('call:updated', { callId, status: 'CONNECTED' });
    io?.to(`user:${session.calleeUserId}`).emit('call:updated', { callId, status: 'CONNECTED' });
  }
  return publicSession(session, user.id);
}

async function heartbeat(user, callId, io) {
  const session = await loadSession(callId);
  if (!session) throw appError('NOT_FOUND', 404, null, 'Call not found');
  if (user.id !== session.callerUserId && user.id !== session.calleeUserId) {
    throw appError('FORBIDDEN', 403, null, 'Not part of this call');
  }
  await expireIfNeeded(session, io);
  if (session.status === 'ENDED' || remainingSec(session) <= 0) {
    return { ...publicSession(session, user.id), remainingSec: 0, status: 'ENDED' };
  }
  return publicSession(session, user.id);
}

async function end(user, callId, io) {
  const session = await loadSession(callId);
  if (!session) return { ended: true };
  if (user.id !== session.callerUserId && user.id !== session.calleeUserId) {
    throw appError('FORBIDDEN', 403, null, 'Not part of this call');
  }
  session.status = 'ENDED';
  session.endedAt = new Date().toISOString();
  await saveSession(session);
  await redis.del(ACTIVE_KEY(session.scope));
  emitEnded(io, session);
  return { ended: true, id: callId };
}

async function get(user, callId, io) {
  const session = await loadSession(callId);
  if (!session) throw appError('NOT_FOUND', 404, null, 'Call not found');
  if (user.id !== session.callerUserId && user.id !== session.calleeUserId) {
    throw appError('FORBIDDEN', 403, null, 'Not part of this call');
  }
  await expireIfNeeded(session, io);
  return publicSession(session, user.id);
}

/** Peer user id when this party may send live call audio. */
async function relayPeer(userId, callId) {
  const session = await loadSession(callId);
  if (!session || session.status !== 'CONNECTED') return null;
  if (remainingSec(session) <= 0) return null;
  if (userId === session.callerUserId) return session.calleeUserId;
  if (userId === session.calleeUserId) return session.callerUserId;
  return null;
}

module.exports = {
  MAX_CALL_SEC: MAX_CALL_SEC(),
  agoraConfigured,
  start,
  join,
  heartbeat,
  end,
  get,
  relayPeer,
};
