const { Server } = require('socket.io');
const prisma = require('../config/db');
const { verifyToken } = require('../utils/jwt');
const locationService = require('../services/locationService');
const locationStore = require('../services/locationStore');
const cacheService = require('../services/cacheService');
const authCache = require('../services/authCache');
const deviceSessionService = require('../services/deviceSessionService');
const redis = require('../config/redis');
const config = require('../config');
const permissions = require('../lib/permissions');

async function setupWebsocket(httpServer, app) {
  const io = new Server(httpServer, {
    cors: {
      origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
      methods: ['GET', 'POST'],
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    // Small JSON frames: compression costs more CPU than it saves at tens of thousands of sockets
    perMessageDeflate: false,
    maxHttpBufferSize: 100 * 1024,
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

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;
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
        if (session && !session.revokedAt && session.userId === user.id) socket.adminPerms = permissions.permissionsOf(user);
      } else if (decoded.dsid) {
        const device = await deviceSessionService.getActive(decoded.dsid);
        if (!device || device.userId !== user.id) return next(new Error('Unauthorized'));
        socket.deviceSessionId = device.id;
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
          include: {
            customer: { select: { id: true, userId: true } },
            driver: { select: { id: true, userId: true, city: true, user: { select: { id: true, name: true, phone: true, avatarUrl: true } } } },
            vehicle: { include: { category: true } },
            category: true,
          },
        });
        if (!ride) return;
        const customerUserId = ride.customer?.userId;
        const driverUserId = ride.driver?.userId;
        const allowed =
          socket.userId === customerUserId ||
          socket.userId === driverUserId ||
          socket.adminPerms.some((p) => ['rides.view', 'safety.view'].includes(p));
        if (!allowed) return;
        socket.join(`ride:${rideId}`);
        // Snapshot so late subscribers (passenger opened ActiveRide after auto-dispatch) catch ASSIGNED
        socket.emit('ride:updated', ride);
        const last = await locationStore.getRideLocation(rideId);
        if (last) socket.emit('ride:location', last);
      } catch {
        /* ignore */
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
      } catch {
        /* ignore */
      }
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
    });
  });

  return io;
}

module.exports = { setupWebsocket };
