const { Server } = require('socket.io');
const prisma = require('../config/db');
const { RIDE_PUBLIC_INCLUDE } = require('../lib/publicShapes');
const { verifyToken } = require('../utils/jwt');
const locationService = require('../services/locationService');
const locationStore = require('../services/locationStore');
const partnerPresence = require('../services/partnerPresence');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const deviceSessionService = require('../services/deviceSessionService');
const redis = require('../config/redis');
const config = require('../config');
const permissions = require('../lib/permissions');

async function setupWebsocket(httpServer, app) {
  const io = new Server(httpServer, {
    cors: {
      origin: (() => {
        if (!config.corsOrigins.includes('*')) return config.corsOrigins;
        const local = /localhost|127\.0\.0\.1/.test(config.publicApiUrl || '');
        if (local && !config.isProd) return true;
        return config.corsAllowlist;
      })(),
      methods: ['GET', 'POST'],
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    // Small JSON frames: compression costs more CPU than it saves at tens of thousands of sockets
    perMessageDeflate: false,
    maxHttpBufferSize: 256 * 1024,
  });

  // Multi-instance fan-out when Redis is available
  if (redis.isReady() && redis.getClient() && redis.getSubClient()) {
    try {
      const { createAdapter } = require('@socket.io/redis-adapter');
      io.adapter(createAdapter(redis.getClient(), redis.getSubClient()));
      console.log('[ws] Socket.IO Redis adapter enabled');
    } catch (e) {
      console.warn('[ws] Redis adapter not attached:', e.message);
    }
  } else {
    console.log('[ws] Socket.IO single-node (no Redis adapter)');
  }

  const userSockets = new Map();
  app.set('io', io);
  app.set('userSockets', userSockets);
  partnerPresence.bindIo(io);

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Unauthorized'));
      if (await cacheService.isTokenBlocked(token)) return next(new Error('Unauthorized'));
      const decoded = verifyToken(token);
      // Cached identity is dropped whenever a user is blocked or an admin loses access
      const user = await authCache.getUser(decoded.sub);
      if (!user || !user.isActive) return next(new Error('Unauthorized'));
      socket.userId = user.id;
      socket.role = user.role;
      socket.adminPerms = [];
      if (decoded.sid) {
        const session = await authCache.getSession(decoded.sid);
        if (!session || session.revokedAt || session.userId !== user.id) return next(new Error('Unauthorized'));
        socket.adminPerms = permissions.permissionsOf(user);
      } else if (decoded.dsid) {
        const device = await deviceSessionService.getActive(decoded.dsid);
        if (!device || device.userId !== user.id) return next(new Error('Unauthorized'));
        socket.deviceSessionId = device.id;
      } else {
        return next(new Error('Unauthorized'));
      }
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    userSockets.set(socket.userId, socket);
    socket.join(`user:${socket.userId}`);
    // Lets a sign-out on any node disconnect exactly this device
    if (socket.deviceSessionId) socket.join(`dsid:${socket.deviceSessionId}`);

    socket.on('ride:subscribe', async (rideId) => {
      try {
        const ride = await prisma.ride.findUnique({
          where: { id: String(rideId) },
          include: RIDE_PUBLIC_INCLUDE,
        });
        if (!ride) return;
        const customerUserId = ride.customer?.userId;
        const driverUserId = ride.driver?.userId;
        const parcelTrackService = require('../services/parcelTrackService');
        const user = await authCache.getUser(socket.userId);
        const isReceiver = parcelTrackService.isCityParcelReceiver(ride, user);
        const receiverReady =
          isReceiver &&
          (ride.status === 'IN_PROGRESS' ||
            ride.status === 'COMPLETED' ||
            (ride.status === 'CANCELLED' && ride.startedAt));
        const allowed =
          socket.userId === customerUserId ||
          socket.userId === driverUserId ||
          receiverReady ||
          socket.adminPerms.some((p) => ['rides.view', 'safety.view'].includes(p));
        if (!allowed) return;
        // Receiver joins a location-only room so partner-presented ride:updated stays off their map
        if (receiverReady && socket.userId !== customerUserId && socket.userId !== driverUserId) {
          socket.join(`ride:${rideId}:loc`);
        } else {
          socket.join(`ride:${rideId}`);
        }
        // Snapshot so late subscribers (passenger opened ActiveRide after auto-dispatch) catch ASSIGNED
        const { presentRide } = require('../lib/ridePresent');
        const hideStartPin = socket.userId !== customerUserId;
        const asPartner = socket.userId === driverUserId;
        const asReceiver = Boolean(receiverReady && hideStartPin && !asPartner);
        socket.emit('ride:updated', await presentRide(ride, { hideStartPin, asPartner, asReceiver }));
        const last = await locationStore.getRideLocation(rideId);
        if (last) {
          socket.emit('ride:location', {
            ...last,
            polyline: last.polyline || last.legPolyline || null,
          });
        }
      } catch {
        /* ignore */
      }
    });

    /** Expo Go / fallback in-app call audio — relay PCM chunks to the other party */
    socket.on('call:audio', async (payload) => {
      try {
        const callId = String(payload?.callId || '');
        const chunk = payload?.chunk;
        if (!callId || typeof chunk !== 'string' || chunk.length < 8 || chunk.length > 120000) return;
        const callService = require('../services/callService');
        const peerId = await callService.relayPeer(socket.userId, callId);
        if (!peerId) return;
        io.to(`user:${peerId}`).emit('call:audio', {
          callId,
          seq: payload.seq || 0,
          sampleRate: Number(payload.sampleRate) || 16000,
          channels: Number(payload.channels) || 1,
          chunk,
        });
      } catch {
        /* drop bad call audio frames */
      }
    });

    /** In-ride chat: client can also post over the socket (same auth as HTTP) */
    socket.on('ride:chat:send', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const rideId = String(payload?.rideId || '');
        if (!rideId) return reply({ ok: false, message: 'rideId required' });
        const user = await authCache.getUser(socket.userId);
        if (!user?.isActive) return reply({ ok: false, message: 'Unauthorized' });
        const rideChatService = require('../services/rideChatService');
        const msg = await rideChatService.send(user, rideId, {
          text: payload?.text,
          imageUrl: payload?.imageUrl,
        }, io);
        reply({ ok: true, message: msg });
      } catch (e) {
        reply({ ok: false, message: 'Send failed' });
      }
    });

    /** Passengers booked on a route trip (and its partner) get live vehicle positions */
    socket.on('routeTrip:subscribe', async (tripId) => {
      try {
        const trip = await prisma.routeTrip.findUnique({
          where: { id: String(tripId) },
          select: { id: true, currentLat: true, currentLng: true, lastLocationAt: true, driver: { select: { userId: true } } },
        });
        if (!trip) return;
        let allowed = trip.driver.userId === socket.userId || socket.adminPerms.some((p) => ['routes.view', 'safety.view'].includes(p));
        if (!allowed) {
          const booking = await prisma.routeBooking.findFirst({
            where: { tripId: trip.id, status: { in: ['CONFIRMED', 'BOARDED'] }, customer: { userId: socket.userId } },
            select: { id: true },
          });
          allowed = Boolean(booking);
        }
        if (!allowed) {
          const user = await authCache.getUser(socket.userId);
          const phone = require('../services/parcelTrackService').normalizePhone(user?.phone);
          if (phone) {
            const incoming = await prisma.routeBooking.findFirst({
              where: {
                tripId: trip.id,
                kind: 'PARCEL',
                status: 'BOARDED',
                receiverPhone: phone,
                NOT: { customer: { userId: socket.userId } },
              },
              select: { id: true },
            });
            allowed = Boolean(incoming);
          }
        }
        if (!allowed) return;
        socket.join(`routeTrip:${trip.id}`);
        if (trip.currentLat != null) {
          socket.emit('routeTrip:location', { tripId: trip.id, lat: trip.currentLat, lng: trip.currentLng, at: trip.lastLocationAt });
        }
      } catch {
        /* ignore */
      }
    });

    socket.on('driver:online', async () => {
      if (socket.role !== 'DRIVER') return;
      try {
        const driver = await prisma.driver.findFirst({
          where: { userId: socket.userId },
          select: { isOnline: true, kycStatus: true },
        });
        if (driver?.isOnline && driver.kycStatus === 'APPROVED') socket.join('drivers:online');
        else socket.leave('drivers:online');
      } catch {
        /* ignore */
      }
    });

    /**
     * Passenger (or any signed-in client) joins H3 geo rooms around lat/lng.
     * Server computes cells — clients never need h3-js. Cap ring to keep fan-out small.
     */
    socket.on('geo:subscribe', (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const lat = Number(payload?.lat);
        const lng = Number(payload?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          return reply({ ok: false, message: 'lat and lng required' });
        }
        const cells = partnerPresence.subscribeCells(lat, lng, payload?.ring);
        const prev = socket.data.geoCells || [];
        for (const c of prev) {
          if (!cells.includes(c)) socket.leave(partnerPresence.geoRoom(c));
        }
        for (const c of cells) socket.join(partnerPresence.geoRoom(c));
        socket.data.geoCells = cells;
        reply({ ok: true, cells: cells.length, ring: partnerPresence.clampRing(payload?.ring) });
      } catch (e) {
        reply({ ok: false, message: e.message || 'subscribe failed' });
      }
    });

    socket.on('geo:unsubscribe', (_payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const prev = socket.data.geoCells || [];
      for (const c of prev) socket.leave(partnerPresence.geoRoom(c));
      socket.data.geoCells = [];
      reply({ ok: true });
    });

    /**
     * Home chip: join city room for online/offline count deltas (not GPS).
     */
    socket.on('geo:city:subscribe', (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const room = partnerPresence.cityRoom(payload?.city);
        if (!room) return reply({ ok: false, message: 'city required' });
        if (socket.data.cityRoom && socket.data.cityRoom !== room) {
          socket.leave(socket.data.cityRoom);
        }
        socket.join(room);
        socket.data.cityRoom = room;
        reply({ ok: true, city: partnerPresence.normCity(payload.city) });
      } catch (e) {
        reply({ ok: false, message: e.message || 'subscribe failed' });
      }
    });

    socket.on('geo:city:unsubscribe', (_payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (socket.data.cityRoom) {
        socket.leave(socket.data.cityRoom);
        socket.data.cityRoom = null;
      }
      reply({ ok: true });
    });

    /**
     * Partner GPS over the open socket (the hot path: no HTTP request, no auth lookup per ping).
     * The ack carries the same answer as POST /drivers/location, e.g. nextPingSec.
     */
    socket.on('location:update', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (socket.role !== 'DRIVER' || payload?.lat == null || payload?.lng == null) return reply({ ok: false });
      try {
        // Cached identity (dropped when KYC / online status changes), not a DB read per ping
        const user = await authCache.getUser(socket.userId);
        if (!user?.isActive || !user.driver) return reply({ ok: false });
        const result = await locationService.ingestPartnerLocation(
          user.driver,
          {
            lat: payload.lat,
            lng: payload.lng,
            heading: payload.heading,
            speed: payload.speed,
            rideId: payload.rideId,
          },
          io
        );
        reply({ ok: true, ...result });
      } catch (e) {
        reply({ ok: false, message: e.status === 400 ? e.message : 'Location not saved' });
        if (e.status !== 400) console.warn('[ws] location:update', e.message);
      }
    });

    socket.on('disconnect', () => {
      if (userSockets.get(socket.userId) === socket) userSockets.delete(socket.userId);
      const prev = socket.data.geoCells || [];
      for (const c of prev) socket.leave(partnerPresence.geoRoom(c));
      socket.data.geoCells = [];
      if (socket.data.cityRoom) {
        socket.leave(socket.data.cityRoom);
        socket.data.cityRoom = null;
      }
    });
  });

  return io;
}

module.exports = { setupWebsocket };
