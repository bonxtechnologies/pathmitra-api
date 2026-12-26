require('./loadEnv');

const env = process.env.NODE_ENV || 'development';
const bool = (v, d = false) => (v === undefined || v === '' ? d : v === 'true');

const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));
const ROLES = ['all', 'api', 'realtime', 'worker'];

module.exports = {
  env,
  isProd: env === 'production',
  port: parseInt(process.env.PORT || '4000', 10),
  /**
   * What this process does. all = everything (local dev, small deploys).
   * api / realtime = HTTP + Socket.IO only; worker = dispatch, maintenance and job queues.
   * Run one worker group and as many api/realtime groups as traffic needs.
   */
  role: ROLES.includes(process.env.APP_ROLE) ? process.env.APP_ROLE : 'all',
  /** Seconds each cached item lives in Redis (0 = no caching, used by tests) */
  cache: {
    authTtlSec: int(process.env.AUTH_CACHE_TTL_SEC, env === 'test' ? 0 : 60),
    settingsTtlSec: int(process.env.SETTINGS_CACHE_TTL_SEC, env === 'test' ? 0 : 300),
    appConfigTtlSec: int(process.env.APP_CONFIG_CACHE_TTL_SEC, env === 'test' ? 0 : 60),
    searchTtlSec: int(process.env.SEARCH_CACHE_TTL_SEC, env === 'test' ? 0 : 20),
  },
  /** Double-entry journal posted with every wallet change */
  ledger: { enabled: bool(process.env.LEDGER_ENABLED, true) },
  /** Transactional outbox relay (worker processes) */
  outbox: { pollMs: int(process.env.OUTBOX_POLL_MS, 1000) },
  /** Nightly Razorpay / wallet / ledger reconciliation (India time hour it runs after) */
  reconciliation: {
    enabled: bool(process.env.RECONCILIATION_ENABLED, true),
    hourIst: int(process.env.RECONCILIATION_HOUR_IST, 2),
  },
  /** Old ride GPS months are exported here before they are dropped (blank = drop without export) */
  archive: {
    s3Bucket: process.env.ARCHIVE_S3_BUCKET || '',
    prefix: process.env.ARCHIVE_S3_PREFIX || 'archive',
  },
  /** Bearer token for GET /metrics; blank = only reachable from private IPs */
  metricsToken: process.env.METRICS_TOKEN || '',
  /** Optional Postgres read replica for heavy admin reads (reports, lists, audit, support) */
  databaseReadUrl: process.env.DATABASE_READ_URL || '',
  queue: {
    /** Jobs handled in parallel per worker process */
    concurrency: int(process.env.QUEUE_CONCURRENCY, 8),
    maxAttempts: int(process.env.QUEUE_MAX_ATTEMPTS, 3),
  },
  /** Number of proxies in front (ALB = 1, ALB + nginx = 2) for correct req.ip */
  trustProxy: parseInt(process.env.TRUST_PROXY || '1', 10),
  publicApiUrl: process.env.PUBLIC_API_URL || 'http://localhost:4000',
  databaseUrl: process.env.DATABASE_URL,
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret',
    /** Legacy fallback only. New admin logins use auth.adminAccessTtl. */
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  /** Passenger / partner app sign-in: short access token + rotating refresh token per device */
  auth: {
    accessTtl: process.env.ACCESS_TOKEN_TTL || '15m',
    refreshTtlDays: int(process.env.REFRESH_TOKEN_TTL_DAYS, 60),
    partnerSingleDevice: bool(process.env.PARTNER_SINGLE_DEVICE, true),
    /** Admin panel: access token + rotating refresh. Default matches JWT_EXPIRES_IN so the live panel stays signed in until it ships refresh. */
    adminAccessTtl: process.env.ADMIN_ACCESS_TOKEN_TTL || '15m',
    adminRefreshTtlHours: int(process.env.ADMIN_REFRESH_TTL_HOURS, 12),
  },
  otp: {
    expiryMinutes: parseInt(process.env.OTP_EXPIRY_MINUTES || '10', 10),
    devMode: process.env.OTP_DEV_MODE === 'true',
  },
  sms: {
    /** console | sns | msg91 | brevo */
    provider: process.env.SMS_PROVIDER || 'console',
    senderId: process.env.SMS_SENDER_ID || 'PTHMTR',
    snsSmsType: process.env.SNS_SMS_TYPE || 'Transactional',
    /** India DLT registration — required by TRAI for SNS/MSG91 in IN */
    dltEntityId: process.env.SMS_DLT_ENTITY_ID || '',
    dltTemplateId: process.env.SMS_DLT_TEMPLATE_ID || '',
    msg91AuthKey: process.env.MSG91_AUTH_KEY || '',
    msg91TemplateId: process.env.MSG91_TEMPLATE_ID || '',
    brevoApiKey: process.env.BREVO_API_KEY || '',
    brevoSender: process.env.BREVO_SMS_SENDER || process.env.SMS_SENDER_ID || 'PTHMTR',
  },
  corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()),
  corsAllowlist: [
    'https://pathmitra-admin.vercel.app',
    'https://pathmitra-web.vercel.app',
    'https://admin.pathmitra.in',
    'https://pathmitra.in',
    'https://www.pathmitra.in',
    'https://pathmitraindia.com',
    'https://www.pathmitraindia.com',
  ],
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    /** RazorpayX payouts for partner withdrawals (optional; manual payout if blank) */
    payoutAccountNo: process.env.RAZORPAYX_ACCOUNT_NO || '',
  },
  /**
   * Dev-only free money paths (mock top-up confirm, QR simulate).
   * Never enable on shared/staging DBs that hold real balances.
   */
  allowPaymentSimulation: bool(process.env.ALLOW_PAYMENT_SIMULATION, false),

  aws: {
    region: process.env.AWS_REGION || 'ap-south-1',
    /** Private bucket for KYC / profile uploads (block all public access) */
    s3Bucket: process.env.AWS_S3_BUCKET || '',
    uploadUrlTtlSec: parseInt(process.env.S3_UPLOAD_URL_TTL_SEC || '300', 10),
    viewUrlTtlSec: parseInt(process.env.S3_VIEW_URL_TTL_SEC || '600', 10),
    maxUploadBytes: parseInt(process.env.S3_MAX_UPLOAD_BYTES || String(8 * 1024 * 1024), 10),
  },
  googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  /**
   * Agora Voice RTC (in-app calls over data).
   * Free tier: 10k minutes/month. Leave blank → API returns demo sessions (UI only).
   */
  agora: {
    appId: process.env.AGORA_APP_ID || '',
    appCertificate: process.env.AGORA_APP_CERTIFICATE || '',
    maxCallSec: int(process.env.AGORA_MAX_CALL_SEC, 60),
  },

  /** OAuth Web client ID(s) allowed to mint Google ID tokens for passenger sign-in */
  googleAuth: {
    clientIds: String(
      process.env.GOOGLE_WEB_CLIENT_ID ||
        process.env.GOOGLE_CLIENT_IDS ||
        process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ||
        ''
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  push: {
    /**
     * Device push:
     * - Expo tokens → Expo Push API (mobile apps; FCM/APNs via EAS + Firebase project)
     * - Native FCM / web tokens → Firebase Admin (FIREBASE_SERVICE_ACCOUNT_*)
     */
    enabled: bool(process.env.PUSH_ENABLED, true),
    expoAccessToken: process.env.EXPO_ACCESS_TOKEN || '',
  },
  firebase: {
    /** Absolute or cwd-relative path to the Firebase service-account JSON */
    serviceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
    /** Or paste the full JSON as a single-line env value */
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
  },
  redisUrl: process.env.REDIS_URL || '',
  /**
   * Optional second Redis just for cache entries (allkeys-lru). Blank = cache lives in REDIS_URL.
   * Keeps evictable cache data away from locks, sessions, OTP, queues and GPS (noeviction).
   */
  redisCacheUrl: process.env.REDIS_CACHE_URL || '',
  digilocker: {
    clientId: process.env.DIGILOCKER_CLIENT_ID || '',
    clientSecret: process.env.DIGILOCKER_CLIENT_SECRET || '',
    redirectUri: process.env.DIGILOCKER_REDIRECT_URI || '',
    baseUrl: process.env.DIGILOCKER_BASE_URL || 'https://api.digitallocker.gov.in/public/oauth2',
    /** Deep link the partner app listens on after consent */
    appReturnUrl: process.env.DIGILOCKER_APP_RETURN_URL || 'pathmitrapartner://digilocker',
  },
  /** UIDAI-linked Aadhaar OTP via Surepass. Blank token = mock in non-production only. */
  aadhaarKyc: {
    token: process.env.SUREPASS_API_TOKEN || process.env.AADHAAR_KYC_TOKEN || '',
    baseUrl: process.env.SUREPASS_BASE_URL || 'https://kyc-api.surepass.io',
  },
  payouts: {
    minWithdrawal: Number(process.env.MIN_WITHDRAWAL || '1000'),
  },
  wallet: {
    topupMin: Number(process.env.WALLET_TOPUP_MIN || '1'),
    topupMax: Number(process.env.WALLET_TOPUP_MAX || '50000'),
    quickAmounts: String(process.env.WALLET_TOPUP_QUICK || '100,200,500,1000')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0),
  },
  /** Passenger refer & earn (ride-only wallet credit) */
  referrals: {
    rewardAmount: Number(process.env.REFERRAL_REWARD || '200'),
    shareBaseUrl: process.env.REFERRAL_SHARE_BASE || 'https://pathmitraindia.com/ref',
  },
  /** Parcel live-track share links (HTTPS → app or single web screen) */
  parcelTrack: {
    shareBaseUrl: process.env.PARCEL_TRACK_SHARE_BASE || 'https://pathmitraindia.com/p',
    /** Max link lifetime from create (hours) */
    maxAgeHours: Number(process.env.PARCEL_TRACK_MAX_AGE_HOURS || '48'),
    /** Keep link usable this many hours after COMPLETED */
    afterCompleteHours: Number(process.env.PARCEL_TRACK_AFTER_COMPLETE_HOURS || '2'),
    /** Coarse map precision (~3 decimals ≈ 110 m) */
    coarseDecimals: Number(process.env.PARCEL_TRACK_COARSE_DECIMALS || '3'),
  },
  /** Comma-separated phones allowed to create the first SUPER_ADMIN via admin OTP login */
  adminBootstrapPhones: String(process.env.ADMIN_BOOTSTRAP_PHONES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  dispatchIntervalMs: parseInt(process.env.DISPATCH_INTERVAL_MS || '2500', 10),
  /** Soft-write Driver.currentLat/Lng at most this often (ms) */
  driverPresenceMs: parseInt(process.env.DRIVER_PRESENCE_MS || '30000', 10),
  /** Suggested Prisma pool size (append to DATABASE_URL in deploy) */
  dbConnectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT || '20', 10),
  routeCacheTtlMs: parseInt(process.env.ROUTE_CACHE_TTL_MS || String(30 * 60 * 1000), 10),
  /** When true, top dispatch candidates may call Google Routes (costly). Default off. */
  dispatchUseGoogleRoutes: process.env.DISPATCH_USE_GOOGLE_ROUTES === 'true',
};
