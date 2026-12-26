# Path Mitra: High-Level System Design

Target: **1 million daily active users (DAU)**, single region (AWS Mumbai, `ap-south-1`).
Status: Phases 1 and 2 are built in code (sections 14–15). The AWS template is updated; deployment comes later.

---

## 1. Goals and non-goals

**Functional scope:** OTP login; city rides, outstation trips, parcels; shared-seat route trips; live tracking; partner dispatch; wallet and Razorpay payments; cash and UPI collection; partner payouts; SOS; multi-admin back office with maker-checker approval; content synced to the website and apps.

**Non-functional targets (SLOs)**

| Area | Target |
|---|---|
| Availability (booking, tracking, payments) | 99.9% monthly (≈43 min of downtime) |
| API latency | p95 < 250 ms, p99 < 800 ms (excluding third parties) |
| Dispatch | 90% of rides matched or rejected within 30 s |
| Live location freshness | ≤ 5 s on-trip, ≤ 15 s idle |
| Money correctness | Zero double debits or credits; daily reconciliation must match exactly |
| Data recovery | RPO ≤ 5 min (point-in-time restore), RTO ≤ 30 min (failover across availability zones) |
| Security | OWASP ASVS L2; personal data encrypted at rest and in transit; every admin action audited and tamper-evident |

**Non-goals (v1):** multiple regions running at once, surge pricing driven by machine learning, our own map tiles or routing engine.

## 2. Capacity estimation

Assumptions: 1M DAU = 900k passengers + 100k partners; 35k partners online at peak; 40% of passengers book once a day, plus repeat trips.

| Metric | Daily | Peak (×4–5 average) |
|---|---|---|
| Rides booked | ~450k | ~45 bookings/s |
| API requests (apps + admin) | ~80M | ~4,500 req/s (design for 10k req/s) |
| Partner GPS pings | ~250M | ~6,000/s (Redis only, never Postgres) |
| Concurrent sockets | — | ~120k (35k partners + ~85k open passenger apps) |
| Wallet transactions | ~1.5M | ~60/s |
| Push notifications | ~4M | ~400/s (job queue) |
| OTP SMS | ~250k | ~50/s (job queue) |

**Storage growth**

| Data | Volume |
|---|---|
| Rides + payments | ~1 GB/day, ~30 GB/month (keep in Postgres) |
| Ride location trail (sampled every 10 s) | ~5 GB/day; monthly partitions, 90 days hot, then archived to S3 (Parquet) and queried with Athena |
| Audit, notifications, incidents | ~1 GB/day; monthly partitions with retention jobs |

## 3. Architecture

```mermaid
flowchart TB
  subgraph Clients
    PA[Passenger app]
    DA[Partner app]
    WEB[Landing site - pre-rendered]
    ADM[Admin CRM - static site]
  end

  subgraph Edge
    CF[CloudFront CDN + AWS WAF + Shield]
  end

  subgraph AppTier[App tier - private subnets, 3 AZs]
    ALB[Application Load Balancer]
    API[API service - stateless\nAPP_ROLE=api\nautoscale on CPU/latency]
    RT[Realtime gateway - Socket.IO\nAPP_ROLE=realtime\nautoscale on connections]
    WRK[Worker\nAPP_ROLE=worker\ndispatch leader, push, SMS,\nretention, route-trip jobs]
  end

  subgraph Data
    PROXY[RDS Proxy / PgBouncer]
    PGW[(Aurora PostgreSQL writer)]
    PGR[(Read replicas)]
    RC[(Redis CORE\nGEO, locks, sessions, OTP,\nqueues, socket pub/sub\nnoeviction)]
    RCA[(Redis CACHE\nallkeys-lru)]
    S3[(S3: KYC files encrypted,\narchives, exports)]
  end

  subgraph External
    GM[Google Maps - cached, breaker]
    RZP[Razorpay - breaker]
    SMS[SNS / MSG91 - breaker]
    EXPO[Expo push - breaker]
  end

  PA & DA --> CF
  WEB & ADM --> CF
  CF --> ALB
  ALB -->|/api| API
  ALB -->|/socket.io| RT
  API --> PROXY --> PGW
  API --> PGR
  API --> RC & RCA
  RT --> RC
  WRK --> RC & PROXY & S3
  API --> GM & RZP
  WRK --> SMS & EXPO & RZP
  RZP -->|signed webhooks| CF
```

**Style: a modular monolith split by role, not microservices.** One codebase is deployed as process types selected by `APP_ROLE` (`api`, `realtime`, `worker`, or `all` for small deploys). It gives the scaling benefits of services without distributed transactions, service discovery or coordinated versioning. If the team grows beyond about 25 engineers, dispatch and payments can be pulled out along these same boundaries.

## 4. Core flows

### 4.1 Booking to match

```mermaid
sequenceDiagram
  participant P as Passenger app
  participant A as API
  participant R as Redis core
  participant D as Dispatch (worker, leader lock)
  participant DB as Postgres
  participant G as Realtime gateway
  participant Dr as Partner app

  P->>A: POST /rides (Idempotency-Key)
  A->>A: price (fare rules, cached config)
  A->>DB: INSERT ride SEARCHING (wallet balance check)
  A-->>P: 201 ride
  loop every 2.5 s
    D->>DB: SEARCHING rides
    D->>R: H3 ring search for nearby online partners
    D->>D: cost matrix by ETA, assign the cheapest pairs overall
    D->>DB: compare-and-set assign (status=SEARCHING, driverId null)
    D->>R: publish ride.assigned
  end
  R-->>G: pub/sub fan-out
  G-->>Dr: ride:request
  G-->>P: ride:updated (ASSIGNED)
```

- **Idempotent booking:** clients must send `Idempotency-Key`; the key is stored in Redis for 24 h, so a double tap creates one ride.
- **One winner on assignment:** assignment is a conditional update in Postgres; racing partners and the dispatcher can't double-assign.
- **Dispatch leadership:** Phase 2 zone locks — one Redis lock per H3 resolution-4 pickup zone (`pm:lock:dispatch:<zone>`). Workers share zones; no single global leader.

### 4.2 Live location (the hottest path)

```mermaid
flowchart LR
  DR[Partner app] -->|socket location:update with ack\nHTTP POST only as fallback| RT[Realtime gateway]
  RT --> H3[Redis GEO + H3 cell sets\npartner:loc:id TTL 120s]
  RT -->|on-trip| ROOM[ride:id room via Redis adapter] --> PAX[Passenger app]
  RT -->|every 10 s sampled| PG[(RideLocation)]
  RT -->|every 30 s| PRES[Driver presence row]
```

- **Postgres stays out of the hot path:** ~6,000 pings/s land in Redis. Postgres gets sampled trail points plus a presence update every 30 s.
- **No HTTP request and no database read per ping:** the partner app sends GPS over its open socket; the partner's identity comes from the Redis identity cache.
- **Ping rate adapts:** idle partners ping every 15 s and on-trip partners every 4 s, cutting load by about 60%.

### 4.3 Money: wallet, rides, payouts

Full product rules: `docs/WALLET.md` (shared PMI docs).

- **Two wallets:** passenger = closed-loop (top-up + ride pay + refund; no cash-out). Partner = earnings, cash/UPI commission dues, Pay dues, bank withdrawal.
- **Wallet ledger:** every balance change is a `WalletTransaction` with `balanceAfter`. The wallet row is locked (`SELECT … FOR UPDATE`). A unique reference makes each change once-only.
- **Double-entry (built):** every money move also posts a balanced `LedgerJournal` / `LedgerEntry` in the same DB transaction (`ledgerService`). Trial balance and wallet check live under Admin → Finance checks.
- **Outbox (built):** wallet updates and money notifications are written in the same transaction and relayed by the worker.
- **Top-ups / Pay dues:** Razorpay order; credit only after verified checkout signature *or* signed webhook (first wins). Stuck top-ups: admin Re-check.
- **Settlement:** on ride completion. Cash/UPI → commission = partner dues (negative balance); wallet rides debit passenger / credit partner net. UPI QR at drop credits partner when Razorpay fires.
- **Dues limit:** admin `partner_dues.maxDues`; over limit → partner cannot go online / accept.
- **Payouts:** withdrawal holds via WITHDRAWAL debit; admin marks paid (UTR) or rejects (hold returned); second approval above threshold.
- **No free-form edits:** ride refund or commission waiver only (once each, second approval).
- **Reconciliation (built):** nightly Razorpay / wallet / ledger check.
- **Never cached:** balances and money decisions always read Postgres.

### 4.4 Authentication and sessions

| Part | Design |
|---|---|
| Login | OTP: 6 digits, only an HMAC hash stored, 10 min in Redis; limits per phone and per IP; SMS sent by the worker through the job queue (code encrypted inside the job) |
| Tokens (apps) | Access JWT valid 15 min carrying a device-session id, plus a refresh token rotated on every use. Only a SHA-256 of the refresh secret is stored. Replaying an old refresh token revokes that device; a 30 s grace window covers parallel refreshes |
| Devices | Passengers and partners can list devices, sign out one, or sign out everywhere. Partners: one active device (a new login signs out the old phone and closes its socket) |
| Admin | Revocable sessions; 12 h idle timeout; per-permission access; maker-checker for sensitive actions; hash-chained audit log |
| Request auth | Identity snapshot in Redis for 60 s, cleared on any change; no database read per request |

## 5. Caching strategy

| Layer | What | Time to live | Invalidation |
|---|---|---|---|
| L0 Edge (nginx locally, CloudFront in AWS) | `/api/app-config`, `/api/categories`, website, admin | 5 s micro-cache (API), 60 s+ (static) | Short expiry; versioned asset files |
| L1 in-process | Settings, app config | 5–10 s | Short expiry only |
| L2 Redis CACHE | Identity, device sessions, settings, route-trip day list, place search, road ETAs | 20 s – 24 h | Key deleted on write; whole cache flushed after the cache Redis reconnects |
| L3 Redis CORE (not a cache) | GPS, locks, OTP, rate limits, idempotency, queues, socket pub/sub | Per purpose | Owned by the code that writes it |

Rules: only one request rebuilds an expired key (lock in Redis core); expiry is randomised ±10%; if the cache Redis is down, reads miss and go to Postgres, and nothing evictable is pushed into Redis core.

## 6. Data design

- **PostgreSQL (Aurora in AWS):** the source of truth. PgBouncer / RDS Proxy pools connections. Read replicas serve admin lists, reports, audit and support lookups (`DATABASE_READ_URL`).
- **Indexes:** composite indexes on the hot paths (customerId + createdAt, driverId + status, …). Every list has a hard cap; ride history and wallet transactions page with `?before=<createdAt>` (index walk, no OFFSET scans).
- **Schema changes:** expand–migrate–contract. Migrations run once per release as a separate one-off task, never on container start.
- **Partitions (Phase 2):** `RideLocation` is month-partitioned and archived to S3. `AuditLog` stays unpartitioned (hash chain must stay verifiable). `Notification` is trimmed by retention jobs rather than partitioned: inbox rows older than 30 days are deleted (read and unread), including admin broadcasts. Incoming-call and ride-chat pushes are not stored in the inbox.
- **Beyond 5M DAU:** split ride and booking tables by city, with a city → cluster routing map.

## 7. Scalability and load management

| Mechanism | Detail |
|---|---|
| Horizontal scaling | `api` and `realtime` are stateless behind the load balancer; autoscale on CPU over 60% and p95 latency |
| Load balancing | Round robin for `/api`; least-connections for `/socket.io` (apps use websocket-only transport, so no sticky sessions are needed) |
| Load shedding | Edge per-IP limit; per-user (300/min) and per-IP (1,200/min) limits in the API; OTP limits per phone and per IP; refresh limited per device |
| Backpressure | Push and OTP SMS go through Redis queues with retries and backoff |
| Isolation | Separate Redis for cache vs core; worker processes separate from request processes |
| Circuit breakers | Every outside call has a hard timeout; after 5 failures in a row the breaker opens for 30 s. Google Maps falls back to straight-line distance × road factor; Razorpay webhooks reconcile later; SMS and push retry from the queue |
| Payload limits | Trimmed response shapes, gzip at the edge, no N+1 queries, pagination caps |

## 8. Reliability and disaster recovery

- **Multi-AZ:** everything runs across 3 availability zones. Aurora fails over in about 30 s and Redis in about 15 s.
- **Backups:** Aurora point-in-time restore; daily snapshots copied to a second region; S3 versioning and object lock on KYC files and audit archives.
- **Degraded modes:** Maps down → straight-line ETAs. Redis core down → fail closed for OTP and locks (logins and bookings pause with a clear message) while reads continue. Cache Redis down → slower, still correct. Push down → in-app inbox, plus SMS for SOS.
- **Deploys:** rolling or blue/green with health-check gates; migrations as a one-off task first; automatic rollback when the error rate exceeds 2%.
- **Game days:** kill an availability zone, kill Redis, slow down Razorpay, every quarter.

## 9. Security

- **Edge:** WAF managed rules plus rate rules, Shield, TLS 1.2+, origin locked to CloudFront.
- **Network:** apps and data in private subnets; security groups allow traffic only from the tier above. `/metrics` and `/health` are private-network only (or need `METRICS_TOKEN`).
- **Encryption:** KMS on Aurora, Redis and S3; secrets in Secrets Manager or SSM.
- **Personal data:** phone numbers masked for admins without permission; bank details never sent to the other trip party; KYC files private and opened only through short-lived signed links, with every view audited.
- **App level:** ownership checks on every resource; admins can view rides but not run them; settings links checked; CSP on the admin panel; OTP and refresh secrets stored only as hashes.
- **Compliance:** DPDP Act 2023 (consent, deletion — built), RBI closed-loop wallet rules, TRAI DLT templates for SMS.

## 10. Observability

- **Metrics (built):** `GET /metrics` in Prometheus format, per process — requests and latency histograms per route, event-loop lag, memory, open sockets, queue depth, cache hit/miss, circuit-breaker state per provider. Requests slower than `SLOW_REQUEST_MS` are logged with their request id.
- **Traces (built, env-gated):** `src/tracing.js` OpenTelemetry hooks; install `@opentelemetry/*` and set `OTEL_EXPORTER_OTLP_ENDPOINT` (ADOT → X-Ray). Off by default.
- **Logs:** request id on every line (`X-Request-Id`, also set by nginx); personal data redacted; 30 days hot, then archived.
- **Alerts:** tied to SLO error budgets, plus business alarms: zero bookings for 5 min in a city, an open SOS not picked up within 2 min, reconciliation mismatches, a circuit breaker open for more than 2 min.

## 11. Sizing and indicative cost (ap-south-1, 1M DAU)

| Component | Size | Approx. monthly |
|---|---|---|
| API (ECS/EC2, Graviton) | 8–16 × c7g.large (autoscaled) | ₹70k–1.3L |
| Realtime | 4–6 × c7g.large (~30k sockets each) | ₹35k–50k |
| Worker | 2–3 × c7g.medium (one active dispatch leader) | ₹12k |
| Aurora PostgreSQL | r7g.xlarge writer + 2 readers, RDS Proxy | ₹1.6L–2L |
| Redis core | cache.r7g.large × 3 shards + replicas | ₹80k |
| Redis cache | cache.r7g.large + replica | ₹30k |
| CloudFront, WAF, S3, data transfer | — | ₹40k–70k |
| Observability | — | ₹20k–40k |
| **Infrastructure total** | | **≈ ₹4.5L–6L / month** |
| Google Maps, SMS, Razorpay fees, Expo | Usage based; caching cuts Maps cost by about 70% | Separate budget |

These are estimates; k6 results (section 15) fix the exact server counts.

## 12. Roadmap

| Phase | DAU | Work |
|---|---|---|
| 0 — Launch | ≤ 100k | 2 API servers, 1 worker, Multi-AZ RDS, single Redis, CloudFront |
| 1 — Scale-out (**built, local**) | 100k–500k | Role split, nginx/ALB routing, PgBouncer, two Redis, refresh tokens and device sessions, OTP via queue, circuit breakers, edge micro-cache, GPS over sockets, metrics, k6 scenarios |
| 2 — 1M DAU (**built**) | 500k–1M | Dispatch sharded by zone, monthly GPS partitions and S3 archiving, outbox and double-entry ledger, daily reconciliation, tracing hooks, AWS template (api/realtime/worker groups, two Redis, RDS Proxy, read replica, edge cache). Still open: analytics pipeline to Athena |
| 3 — Multi-city / 5M | 1M–5M | Ride data split by city, a standby region (pilot light), possibly pulling dispatch and payments out as services |

## 13. Key design decisions

| Decision | Choice | Why |
|---|---|---|
| Service style | Modular monolith with roles | Simpler, real transactions for money, scales out cleanly; services can be split later along role boundaries |
| Primary database | PostgreSQL (Aurora) | Money and ride data need transactions and constraints; replicas and partitions cover 1M DAU |
| Geo index | Redis GEO + H3 | Low-latency nearby searches; live positions don't need to survive a restart |
| Event transport | Redis lists now, SQS/Kafka later | Enough at ~1k events/s; switch when consumers multiply |
| Live updates | Socket.IO + Redis adapter | Proven; sharded adapter or a managed gateway beyond ~500k sockets |
| App sessions | Short JWT + rotating refresh per device | Fast stateless checks, yet a stolen or lost phone can be cut off within seconds |
| Payment truth | Razorpay plus our ledger | Webhook and signature checks keep credits correct; re-check and (Phase 2) reconciliation catch drift |

## 14. Status against this design

| Built in code | Still to build (Phase 2+) |
|---|---|
| Role split (api, realtime, worker) with HTTP `/api` only on `api|all`; nginx load balancer with micro-cache and gzip; PgBouncer; separate cache Redis; identity and device-session cache; rate limits; job queue for push and OTP SMS; read replica support; indexes; socket Redis adapter (all roles emit; LB sends client sockets to realtime); H3 dispatch; idempotent wallet; required `Idempotency-Key` on book; ride-linked refunds only; maker-checker approvals; audit hash chain; safe response shapes; refresh tokens with reuse detection and device sessions; partner single device; circuit breakers and timeouts; partner GPS over sockets; keyset paging; `/metrics` and slow-request log; k6 hot-path and peak scenarios; **Phase 2:** double-entry ledger posted in the same transaction as every wallet change; transactional outbox for money notifications and live wallet updates; nightly Razorpay/wallet/ledger reconciliation with an admin page; dispatch sharded by H3 zone with per-partner assignment locks; month-partitioned ride GPS with S3 export and drop; OpenTelemetry hooks (env-gated); AWS template with api/realtime/worker groups, core + cache Redis, optional RDS Proxy and read replica, archive bucket, CloudFront edge cache | Analytics pipeline (S3 + Athena dashboards); city-split ride tables (Phase 3); standby region; install OTEL packages in prod images when enabling traces |

### 14.1 Phase 2 operations

| Task | How |
|---|---|
| First deploy with the ledger | Run `npm run ledger:backfill` once; Finance checks → Ledger should then show ₹0 total and 0 wallets off |
| Daily money check | Automatic after 02:00 IST (`RECONCILIATION_HOUR_IST`); admin → Money → Finance checks → Reconciliation; "Check this day" re-runs any day. Alert on metric `reconciliation_issues > 0` |
| Ledger accounts | Wallets (liabilities, one per user), `RAZORPAY_CLEARING`, `RIDE_CLEARING`, `PAYOUTS_PAYABLE`, `BANK_PAYOUTS`, `COMMISSION_REVENUE`, `PENALTY_REVENUE`, `PROMO_EXPENSE`, `SUPPORT_REFUNDS`, `ADJUSTMENTS`, `SUSPENSE` (should stay 0) |
| Outbox | Worker delivers within ~1 s; metrics `outbox_waiting`, `outbox_dead`. Dead events keep their last error in `OutboxEvent.lastError` |
| Dispatch zones | `Ride.dispatchZone` = H3 resolution-4 cell of the pickup; lock `pm:lock:dispatch:<zone>`; add worker instances and zones spread across them. Metric `dispatch_searching{zone}` |
| GPS partitions | `RideLocation_YYYYMM` tables; created 2 months ahead; months older than the retention setting are exported to `s3://<archive>/archive/ride_location/month=YYYY-MM/` then dropped (legal-hold rides kept) |
| Tracing | Install the `@opentelemetry/*` packages listed in `src/tracing.js`, set `OTEL_EXPORTER_OTLP_ENDPOINT` (ADOT collector → X-Ray) |
| AWS stack | After the first release set `MinInstances=2`, `RealtimeMinInstances=2`, `WorkerInstances=2`. `DbMultiAz` defaults to true. ALB checks `/health/ready`. Set `AlarmEmail` before public launch. `UseRdsProxy=true` above ~6 API instances; `ReadReplicaInstanceClass` for heavy admin reporting. Validate with `cfn-lint infra/api-stack.yaml` and `node scripts/check-template-refs.js`. Render is demo only. Go-live: `docs/GO_LIVE.md`. |

## 15. Running the scaled stack locally

```bash
cd pathmitra-api
npm run scale:up          # nginx :8080 → 3× api, 2× realtime, 1× worker, PgBouncer, Postgres, 2× Redis
npm run scale:seed        # demo data, first time only
docker compose -f docker-compose.scale.yml up -d --scale api=6 --scale realtime=3

curl -i http://localhost:8080/api/app-config     # X-Cache: MISS, then HIT within 5 s
curl http://localhost:8080/health                # role, Redis, cache and breaker state

# Load (install k6 first). Every virtual user shares your IP, so for one-machine runs:
RATE_LIMIT_DISABLED=true npm run scale:up
npm run load:scenarios                           # login burst, booking ramp, app-open browse
k6 run -e BASE=http://localhost:8080 -e VUS=1000 scripts/load/k6-hot-paths.js
```

Apps on a phone: set `EXPO_PUBLIC_API_URL=http://<mac-lan-ip>:8080`.

| What | Where |
|---|---|
| Stack definition | `docker-compose.scale.yml` |
| Load balancer / micro-cache | `deploy/scale/nginx.conf` |
| Roles | `APP_ROLE` in `src/config/index.js`, `src/server.js` |
| Cache layers | `src/lib/cache.js`, `src/config/redisCache.js`, `src/services/authCache.js` |
| Device sessions | `src/services/deviceSessionService.js`, `POST /api/auth/refresh`, `GET/DELETE /api/auth/sessions` |
| Circuit breakers | `src/lib/breaker.js` |
| Metrics | `src/lib/metrics.js`, `GET /metrics` |
| Job queue | `src/lib/queue.js` (push in `notificationService`, OTP SMS in `otpStore`) |
| Load tests | `scripts/load/k6-hot-paths.js`, `scripts/load/k6-scenarios.js` |

**Capacity worksheet** — fill in from k6 runs on the target instance type:

| Measure | Per api replica | Per realtime replica | Needed at peak | Replicas |
|---|---|---|---|---|
| Sustained req/s at p95 < 250 ms | _from k6_ | — | 4,500 (design 10k) | peak ÷ per-replica × 1.5 headroom |
| Open sockets at < 70% CPU | — | _from k6 / artillery_ | 120k | peak ÷ per-replica × 1.5 |
| Postgres connections | 10 (pool) | 10 (pool) | ≤ PgBouncer pool 80 | — |
