// Must load first so HTTP, Express, Redis and Postgres get instrumented
const tracing = require('./tracing');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const { validateEnv } = require('./config/validateEnv');
const { errorHandler } = require('./middleware/errorHandler');
const { setupWebsocket } = require('./websocket');
const { connectRedis } = require('./config/redis');
const { initLocationStore } = require('./services/locationStore');
const { startDispatchWorker, stopDispatchWorker } = require('./jobs/dispatchWorker');
const { startMaintenance, stopMaintenance } = require('./jobs/maintenance');
const { apiLimiter } = require('./middleware/rateLimitRedis');
const queue = require('./lib/queue');
const metrics = require('./lib/metrics');
const redisCache = require('./config/redisCache');

const authRoutes = require('./routes/auth');
const rideRoutes = require('./routes/rides');
const walletRoutes = require('./routes/wallet');
const driverRoutes = require('./routes/drivers');
const adminRoutes = require('./routes/admin');
const placesRoutes = require('./routes/places');
const uploadRoutes = require('./routes/uploads');
const routeTripRoutes = require('./routes/routeTrips');
const corridorRoutes = require('./routes/corridor');
const safetyRoutes = require('./routes/safety');
const { router: paymentRoutes, razorpayWebhook } = require('./routes/payments');
const miscRoutes = require('./routes/index');

const app = express();
const server = http.createServer(app);

// Behind ALB (and optional nginx) — needed for real client IPs in rate limits
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');

app.use((req, res, next) => {
  req.id = req.headers['x-request-id'] || crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
});
app.use(require('./middleware/locale').attachLocale);
app.use(metrics.middleware);
app.use(tracing.tagRequest);

const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|::ffff:(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/;

/** Use the proxy-aware client IP. Render/ALB sockets are private even for public callers. */
function clientIsPrivate(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return PRIVATE_IP.test(ip) || PRIVATE_IP.test(`::ffff:${ip}`);
}

/** Internals stay off any publicly hosted API, even when the proxy hop looks private. */
function exposeInternalSurface(req) {
  const localHost = /localhost|127\.0\.0\.1/.test(config.publicApiUrl || '');
  return localHost && clientIsPrivate(req);
}

/** Prometheus scrape: METRICS_TOKEN bearer, or (without a token) only on a local private client */
app.get('/metrics', async (req, res) => {
  const header = req.headers.authorization || '';
  const allowed = config.metricsToken
    ? header === `Bearer ${config.metricsToken}`
    : exposeInternalSurface(req);
  if (!allowed) return res.status(404).end();
  const io = app.get('io');
  const background = runsBackground();
  const [queues, outbox, recon] = await Promise.all([
    queue.depth().catch(() => ({})),
    background ? require('./services/outboxService').pending().catch(() => null) : null,
    background ? require('./services/reconciliationService').latest().catch(() => null) : null,
  ]);
  res.type('text/plain; version=0.0.4').send(
    metrics.render({
      sockets: io?.engine?.clientsCount ?? 0,
      queues,
      cache: require('./config/redisCache').stats(),
      breakers: require('./lib/breaker').stats(),
      dispatch: background ? require('./jobs/dispatchWorker').stats() : null,
      outbox,
      reconciliation: recon,
    })
  );
});
app.use(helmet());
function corsOrigin() {
  if (!config.corsOrigins.includes('*')) return config.corsOrigins;
  const local = /localhost|127\.0\.0\.1/.test(config.publicApiUrl || '');
  if (local && !config.isProd) return true;
  return config.corsAllowlist;
}
app.use(cors({ origin: corsOrigin(), credentials: false }));

/** HTTP /api is only for api|all. Realtime and worker keep health/metrics + sockets/jobs. */
const servesHttpApi = () => config.role === 'all' || config.role === 'api';
const runsBackground = () => config.role === 'all' || config.role === 'worker';

// Raw body for HMAC — must be before express.json(); only on API roles
if (servesHttpApi()) {
  app.post('/api/payments/razorpay/webhook', express.raw({ type: 'application/json', limit: '1mb' }), razorpayWebhook);
  // Local disk PUT must read binary before express.json() touches the stream
  app.put('/api/uploads/local', express.raw({ type: () => true, limit: 25 * 1024 * 1024 }));
}

app.use(express.json({ limit: '2mb' }));
morgan.token('rid', (req) => req.id);
morgan.token('url', (req) => String(req.originalUrl || req.url || '').replace(/([?&]token=)[^&]*/gi, '$1redacted'));
app.use(
  morgan(config.isProd ? ':remote-addr :method :url :status :res[content-length] - :response-time ms rid=:rid' : 'dev', {
    skip: (req) => req.path === '/health',
  })
);

/** Liveness — cheap, used by ALB target group */
app.get('/health', (req, res) => {
  const redis = require('./config/redis');
  const locationStore = require('./services/locationStore');
  const firebase = require('./config/firebase');
  const details = exposeInternalSurface(req);
  res.json({
    success: true,
    service: 'pathmitra-api',
    time: new Date().toISOString(),
    ...(details
      ? {
          brand: 'Path Mitra India',
          env: config.env,
          role: config.role,
          version: process.env.APP_VERSION || null,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          redis: redis.stats(),
          cache: redisCache.stats(),
          breakers: require('./lib/breaker').stats(),
          locationStore: locationStore.stats(),
          push: {
            enabled: config.push.enabled,
            firebase: firebase.isReady(),
          },
        }
      : {}),
  });
});

/** Readiness — verifies DB + Redis; use for deploy smoke checks */
app.get('/health/ready', async (req, res) => {
  const prisma = require('./config/db');
  const redis = require('./config/redis');
  const checks = { db: false, redis: redis.isReady() || !config.redisUrl };
  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.db = true;
  } catch {
    /* reported below */
  }
  const ok = checks.db && checks.redis && !shuttingDown;
  const details = exposeInternalSurface(req);
  if (!details) {
    return res.status(ok ? 200 : 503).json({ success: ok });
  }
  const queues = await queue.depth().catch(() => ({}));
  res.status(ok ? 200 : 503).json({ success: ok, role: config.role, checks, queues, shuttingDown });
});

if (servesHttpApi()) {
  app.use('/api', apiLimiter);
  app.use('/api/auth', authRoutes);
  app.use('/api/rides', rideRoutes);
  app.use('/api/wallet', walletRoutes);
  app.use('/api/drivers', driverRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/places', placesRoutes);
  app.use('/api/routes', require('./routes/routes'));
  app.use('/api/uploads', uploadRoutes);
  // FCM-fetchable promo banners (no auth) — only notify_image/* keys
  app.use('/api/public/notify-images', require('./routes/publicNotifyImages'));
  app.use('/api/public/parcel-track', require('./routes/publicParcelTrack'));
  app.use('/api/payments', paymentRoutes);
  app.use('/api/route-trips', routeTripRoutes);
  app.use('/api/corridor', corridorRoutes);
  app.use('/api/safety', safetyRoutes);
  app.use('/api/calls', require('./routes/calls'));
  app.use('/api/saved-places', require('./routes/savedPlaces'));
  app.use('/api/referrals', require('./routes/referrals'));
  app.use('/api', miscRoutes);
  app.use('/api', (req, res) =>
    res.status(404).json({ success: false, message: 'Not found', code: 'NOT_FOUND' })
  );
} else {
  app.use('/api', (req, res) =>
    res.status(404).json({
      success: false,
      message: `This process (APP_ROLE=${config.role}) does not serve the HTTP API`,
      code: 'NOT_FOUND',
    })
  );
}
app.use(errorHandler);

/** Universal / App Links verification files (replace TEAMID / SHA256 fingerprints in deploy) */
app.get('/.well-known/apple-app-site-association', (req, res) => {
  res.type('application/json');
  res.set('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, '../public/.well-known/apple-app-site-association'));
});
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.type('application/json');
  res.set('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, '../public/.well-known/assetlinks.json'));
});

/** Same book_* vehicle PNGs as passenger app — used by parcel track web page */
app.use(
  '/vehicles',
  express.static(path.join(__dirname, '../public/vehicles'), {
    maxAge: config.isProd ? '7d' : 0,
    fallthrough: false,
  })
);

/** One-screen mobile web track page — same HTTPS URL opens the app via Universal / App Links when installed */
const parcelTrackHtmlPath = path.join(__dirname, '../public/parcel-track.html');
let parcelTrackHtmlCache = null;
function parcelTrackHtml() {
  if (!parcelTrackHtmlCache || !config.isProd) {
    parcelTrackHtmlCache = fs.readFileSync(parcelTrackHtmlPath, 'utf8');
  }
  return parcelTrackHtmlCache;
}
function sendParcelTrackPage(res, token, status = 200) {
  const safe = String(token || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);
  const html = parcelTrackHtml().replace(
    '</head>',
    `<script>window.__PM_TRACK_TOKEN__=${JSON.stringify(safe)};window.__PM_TRACK_API__="/api/public/parcel-track";</script></head>`
  );
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https: http:; media-src 'self' https: http: blob:; frame-src https://www.openstreetmap.org; connect-src 'self'; base-uri 'none'; form-action 'none'",
  });
  return res.send(html);
}

app.get('/p/:token', (req, res) => {
  const token = String(req.params.token || '').trim();
  // Always serve the themed mobile page — invalid tokens show branded empty state in-page
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) {
    return sendParcelTrackPage(res, '', 404);
  }
  return sendParcelTrackPage(res, token, 200);
});

/** Soft landing when /p is opened without a token */
app.get('/p', (req, res) => sendParcelTrackPage(res, '', 404));

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received — draining`);
  stopDispatchWorker();
  stopMaintenance();
  require('./services/outboxService').stopRelay();
  await queue.stopConsumers().catch(() => {});
  await tracing.shutdownTracing();
  const force = setTimeout(() => process.exit(1), 15000);
  force.unref();
  try {
    const io = app.get('io');
    if (io) await new Promise((r) => io.close(() => r()));
    await new Promise((r) => server.close(() => r()));
    await require('./config/db').$disconnect();
    const redis = require('./config/redis');
    await Promise.allSettled([redis.getClient()?.quit(), redis.getSubClient()?.quit(), redisCache.close()]);
  } catch (e) {
    console.error('[server] shutdown error', e.message);
  }
  process.exit(0);
}

async function start() {
  validateEnv();
  // Eager FCM init so /health and first push jobs see ready/fail immediately
  require('./config/firebase').init();
  await connectRedis();
  await redisCache.connectCacheRedis();
  await initLocationStore();
  await require('./services/restoreOnlinePartners')
    .restoreOnlinePartners()
    .catch((e) => console.warn('[locationStore] restore skipped:', e.message));
  // Every role keeps Socket.IO: api/worker processes emit through the Redis adapter,
  // the load balancer sends /socket.io traffic to the realtime group
  await setupWebsocket(server, app);
  if (runsBackground()) {
    startDispatchWorker(app);
    startMaintenance(app);
    require('./services/notificationService');
    await queue.startConsumers();
    require('./services/outboxService').startRelay(app);
    await require('./jobs/partitions').ensurePartitions().catch((e) => console.warn('[partitions]', e.message));
  }
  console.log(`[server] role=${config.role}`);
  // ALB idle timeout is 60s by default; keep Node's keep-alive above it
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.listen(config.port, () => {
    console.log(`Path Mitra API listening on :${config.port} (${config.env})`);
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
}

if (require.main === module) {
  start().catch((e) => {
    console.error('[server] failed to start:', e.message);
    process.exit(1);
  });
}

module.exports = { app, server, start };
