# Render free web service — DEV / client-demo only (NODE_ENV=development)
# Not for production APKs, store launch, or AWS. Clients use .env.dev + eas "preview" (APP_ENV=dev).
# Production go-live is AWS: see docs/GO_LIVE.md and docs/DEPLOYMENT.md.
# This host is a single process (APP_ROLE=all). It is not the scale plan.

Do not set NODE_ENV=production on this demo: validateEnv blocks OTP_DEV_MODE, SMS console, CORS *, and missing S3.

## Build / start (Native Node, not Docker)

- Runtime: Node 22
- Build: `npm ci && npx prisma generate`
- Start: `npx prisma migrate deploy && node src/server.js`
- Health: `/health`

## Required env

```
NODE_ENV=development
PORT=4000
APP_ROLE=all
TRUST_PROXY=1
PUBLIC_API_URL=https://YOUR-SERVICE.onrender.com
DATABASE_URL=<Neon pooled URL>
# Prefer empty on single-instance Render demo (in-memory). Or local: redis://127.0.0.1:6379
REDIS_URL=
JWT_SECRET=<32+ random chars>
JWT_EXPIRES_IN=7d
CORS_ORIGINS=*
OTP_EXPIRY_MINUTES=10
OTP_DEV_MODE=true
# Demo SMS: set SMS_PROVIDER=brevo and BREVO_API_KEY. Console only logs the code on the server.
SMS_PROVIDER=brevo
BREVO_API_KEY=
BREVO_SMS_SENDER=PTHMTR
# Optional. Blank = mock Aadhaar OTP (123456) and mock PAN verify. Set a Surepass token for live UIDAI / PAN checks.
SUREPASS_API_TOKEN=
ADMIN_BOOTSTRAP_PHONES=9999999999
PUSH_ENABLED=true
FIREBASE_SERVICE_ACCOUNT_JSON=<paste pathmitra-firebase service-account JSON as one line>
DISPATCH_INTERVAL_MS=2500
DRIVER_PRESENCE_MS=30000
DISPATCH_USE_GOOGLE_ROUTES=false

# Server Maps key (Places + Geocoding + Routes). Without this, /api/routes/preview
# returns haversine only (no road polyline) and map lines won't follow streets.
GOOGLE_MAPS_API_KEY=<GCP server key — same as pathmitra-api/.env.dev>
```

After first deploy: `npm run db:seed` via Render shell, or one-off job.

## Firebase

- Local: `firebase/service-account.json` (from Desktop `pathmitra-firebase-*-adminsdk-*.json`)
- Apps: passenger/partner `firebase/google-services.json`; admin `VITE_FIREBASE_*` + VAPID
- `/health` reports `{ push: { enabled, firebase } }` once Admin SDK inits
