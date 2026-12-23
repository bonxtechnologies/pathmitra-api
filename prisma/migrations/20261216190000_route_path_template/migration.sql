-- Shared corridor paths so partners can reuse stop lists (e.g. R01 Bilaspur→Raipur)
CREATE TABLE IF NOT EXISTS "RoutePathTemplate" (
    "id" TEXT NOT NULL,
    "code" TEXT,
    "fromCity" TEXT NOT NULL,
    "toCity" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "distanceKm" DOUBLE PRECISION,
    "etaMin" INTEGER,
    "polyline" TEXT,
    "viaLabel" TEXT,
    "stops" JSONB NOT NULL,
    "usageCount" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RoutePathTemplate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RoutePathTemplate_key_key" ON "RoutePathTemplate"("key");
CREATE INDEX IF NOT EXISTS "RoutePathTemplate_fromCity_toCity_idx" ON "RoutePathTemplate"("fromCity", "toCity");
CREATE INDEX IF NOT EXISTS "RoutePathTemplate_code_idx" ON "RoutePathTemplate"("code");
