# Path Mitra India — Backend API

Standalone Node.js / Express API for Path Mitra Passenger, Partner, and Admin.

## Features

- OTP + JWT auth
- Rides (city / multi-city / parcel)
- **H3 neighborhood search** (7 → 19 → 37 cells)
- **Batch dispatch** every ~2.5s (min total pickup ETA)
- **Hot location store** (Redis optional, in-memory fallback)
- Socket.IO live tracking (authorized ride rooms)
- Sparse / cached road ETA (optional Google Routes)
- Wallets, KYC, commissions, admin APIs

## Structure

```
prisma/
src/
  lib/            # geo, H3 cells
  jobs/           # dispatch worker
  services/       # rides, dispatch, location, routes, wallets…
  websocket/      # Socket.IO
docker-compose.yml  # Postgres + Redis
scripts/test-dispatch.js
```

## Local setup

Env files: `.env.dev` (local, default) and `.env.prod` (loaded when `NODE_ENV=production`;
on EC2 it is generated from SSM by `deploy/ec2/deploy.sh`). No other `.env` files are used.

```bash
npm install
npm run setup:local           # docker compose up (Postgres :5433, Redis :6379) + migrations + seed
npm run dev                   # http://localhost:4000
```

Prisma CLI commands go through `scripts/with-env.js` so they read the same file
(`npm run db:migrate`, `npm run db:studio`).

Health: `GET http://localhost:4000/health` (includes `redis.mode`)  
Ready: `GET http://localhost:4000/health/ready` (DB + Redis; used by the AWS load balancer)  
Dev OTP: `123456` · Admin phone: `9999999999`  
Render is demo only. Production go-live: `docs/GO_LIVE.md` in the PMI docs folder.

## Redis

See `../docs/REDIS.md`. Used for OTP, rate limits, JWT revoke, GEO/H3 presence, route cache, categories, idempotency, Socket.IO adapter. Falls back to memory if Redis is down.

## Key endpoints

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/rides/nearby` | Anonymized H3 pins |
| POST | `/api/rides` | Book → `SEARCHING` (batch assign) |
| POST | `/api/drivers/online` | Online + geo index |
| POST | `/api/drivers/location` | Adaptive location ingest |
| GET/PATCH | `/api/drivers/preferences` | Partner ride prefs (local / scheduled / intercity, sound, voice nav). Dispatch, nearby offers, and accept skip partners who turned a type off. Scheduled rides off also hides corridor demand. |
| GET | `/api/notifications` | Inbox, last 30 days. Incoming calls and ride chat are push-only. Ride/trip rows include `categorySlug`. |
| GET | `/api/wallet/transactions` | Trip rows include `category`, `categorySlug`, public `rideNumber`, from/to labels |

Docs: `../docs/DISPATCH.md`, `../docs/MAPS_AND_LOCATION.md`, `../docs/ARCHITECTURE.md`
