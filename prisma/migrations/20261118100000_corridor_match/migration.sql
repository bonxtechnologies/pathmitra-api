-- Corridor match: passenger intents + request/accept on route trips

CREATE TYPE "CorridorIntentStatus" AS ENUM ('OPEN', 'FULFILLED', 'EXPIRED', 'CANCELLED');
CREATE TYPE "CorridorRequestStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED');

CREATE TABLE "CorridorIntent" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "dateYmd" TEXT NOT NULL,
    "seats" INTEGER NOT NULL DEFAULT 1,
    "fromCity" TEXT,
    "toCity" TEXT,
    "fromLat" DOUBLE PRECISION NOT NULL,
    "fromLng" DOUBLE PRECISION NOT NULL,
    "fromLabel" TEXT,
    "toLat" DOUBLE PRECISION NOT NULL,
    "toLng" DOUBLE PRECISION NOT NULL,
    "toLabel" TEXT,
    "fromPointId" TEXT,
    "toPointId" TEXT,
    "categorySlug" TEXT,
    "corridor" TEXT,
    "note" TEXT,
    "status" "CorridorIntentStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CorridorIntent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CorridorRequest" (
    "id" TEXT NOT NULL,
    "intentId" TEXT,
    "tripId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "fromSeq" INTEGER NOT NULL,
    "toSeq" INTEGER NOT NULL,
    "seats" INTEGER NOT NULL DEFAULT 1,
    "systemFare" DOUBLE PRECISION NOT NULL,
    "askFare" DOUBLE PRECISION NOT NULL,
    "paymentMethod" TEXT NOT NULL DEFAULT 'WALLET',
    "pickupLat" DOUBLE PRECISION,
    "pickupLng" DOUBLE PRECISION,
    "pickupLabel" TEXT,
    "dropLat" DOUBLE PRECISION,
    "dropLng" DOUBLE PRECISION,
    "dropLabel" TEXT,
    "message" TEXT,
    "status" "CorridorRequestStatus" NOT NULL DEFAULT 'PENDING',
    "bookingId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CorridorRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CorridorRequest_bookingId_key" ON "CorridorRequest"("bookingId");
CREATE INDEX "CorridorIntent_customerId_status_idx" ON "CorridorIntent"("customerId", "status");
CREATE INDEX "CorridorIntent_dateYmd_status_idx" ON "CorridorIntent"("dateYmd", "status");
CREATE INDEX "CorridorIntent_status_expiresAt_idx" ON "CorridorIntent"("status", "expiresAt");
CREATE INDEX "CorridorRequest_tripId_status_idx" ON "CorridorRequest"("tripId", "status");
CREATE INDEX "CorridorRequest_customerId_status_idx" ON "CorridorRequest"("customerId", "status");
CREATE INDEX "CorridorRequest_driverId_status_idx" ON "CorridorRequest"("driverId", "status");
CREATE INDEX "CorridorRequest_status_expiresAt_idx" ON "CorridorRequest"("status", "expiresAt");

ALTER TABLE "CorridorIntent" ADD CONSTRAINT "CorridorIntent_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CorridorRequest" ADD CONSTRAINT "CorridorRequest_intentId_fkey" FOREIGN KEY ("intentId") REFERENCES "CorridorIntent"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CorridorRequest" ADD CONSTRAINT "CorridorRequest_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "RouteTrip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CorridorRequest" ADD CONSTRAINT "CorridorRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CorridorRequest" ADD CONSTRAINT "CorridorRequest_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
