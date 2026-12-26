/**
 * Refuse to boot in production with unsafe or missing settings.
 * Warnings are printed; errors stop the process so a bad deploy fails health checks fast.
 */
const config = require('./index');
const { toSeconds } = require('../utils/duration');

function validateEnv() {
  const errors = [];
  const warnings = [];

  if (!config.databaseUrl) errors.push('DATABASE_URL is required');

  if (config.isProd) {
    if (!config.jwt.secret || config.jwt.secret.length < 32 || /dev|change/i.test(config.jwt.secret)) {
      errors.push('JWT_SECRET must be a random string of 32+ characters');
    }
    if (config.otp.devMode) errors.push('OTP_DEV_MODE must be false in production');
    if (config.sms.provider === 'console') errors.push('SMS_PROVIDER must be sns, msg91, or brevo in production');
    if (!config.redisUrl) errors.push('REDIS_URL is required in production (multi-instance sockets, dispatch lock, OTP)');
    if (config.corsOrigins.includes('*')) errors.push('CORS_ORIGINS must list the admin/web domains, not *');
    if (!config.aws.s3Bucket) errors.push('AWS_S3_BUCKET is required for KYC uploads');
    if (!/^https:\/\//.test(config.publicApiUrl)) errors.push('PUBLIC_API_URL must be the https API domain');
    if (!config.razorpay.keyId || !config.razorpay.keySecret) warnings.push('Razorpay keys missing — wallet top-up disabled');
    if (config.razorpay.keyId && !config.razorpay.webhookSecret) warnings.push('RAZORPAY_WEBHOOK_SECRET missing — webhook settle disabled');
    if (config.allowPaymentSimulation) {
      errors.push('ALLOW_PAYMENT_SIMULATION must be false in production');
    }
    if (!config.digilocker.clientId) warnings.push('DigiLocker not configured — partners must upload Aadhaar/DL photos');
    if (!config.aadhaarKyc.token) warnings.push('SUREPASS_API_TOKEN missing — Aadhaar OTP and PAN verification are disabled in production');
    if (!config.googleMapsApiKey) warnings.push('GOOGLE_MAPS_API_KEY missing — places search uses fallback');
    if (config.sms.provider === 'msg91' && (!config.sms.msg91AuthKey || !config.sms.msg91TemplateId)) {
      errors.push('MSG91_AUTH_KEY and MSG91_TEMPLATE_ID are required when SMS_PROVIDER=msg91');
    }
    if (config.sms.provider === 'brevo' && !config.sms.brevoApiKey) {
      errors.push('BREVO_API_KEY is required when SMS_PROVIDER=brevo');
    }
    if (!config.metricsToken) warnings.push('METRICS_TOKEN not set — /metrics answers private IPs only');
    if (toSeconds(config.auth.accessTtl, 0) > 3600) {
      warnings.push('ACCESS_TOKEN_TTL above 1h — signed-out phones keep access longer');
    }
    if (toSeconds(config.auth.adminAccessTtl, 0) > 3600) {
      warnings.push('ADMIN_ACCESS_TOKEN_TTL above 1h — a copied admin token stays usable longer');
    }
    if (config.auth.adminRefreshTtlHours > 24) {
      warnings.push('ADMIN_REFRESH_TTL_HOURS above 24 — admin sessions last longer than a day');
    }
    if (process.env.OTP_TEST_PHONES) {
      warnings.push('OTP_TEST_PHONES is set — those numbers log in with a fixed code (keep only the store-review account)');
    }
  }

  warnings.forEach((w) => console.warn(`[env] WARN ${w}`));
  if (errors.length) {
    errors.forEach((e) => console.error(`[env] ERROR ${e}`));
    throw new Error(`Invalid production environment (${errors.length} error(s))`);
  }
}

module.exports = { validateEnv };
