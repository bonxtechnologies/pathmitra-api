-- Composite indexes for per-user history and active-ride checks (they replace the single-column ones)
DROP INDEX IF EXISTS "Ride_status_idx";
DROP INDEX IF EXISTS "Ride_customerId_idx";
DROP INDEX IF EXISTS "Ride_driverId_idx";
CREATE INDEX IF NOT EXISTS "Ride_customerId_createdAt_idx" ON "Ride"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "Ride_customerId_status_idx" ON "Ride"("customerId", "status");
CREATE INDEX IF NOT EXISTS "Ride_driverId_createdAt_idx" ON "Ride"("driverId", "createdAt");
CREATE INDEX IF NOT EXISTS "Ride_driverId_status_idx" ON "Ride"("driverId", "status");

-- Foreign keys that were scanned without an index
CREATE INDEX IF NOT EXISTS "Vehicle_driverId_isActive_idx" ON "Vehicle"("driverId", "isActive");
CREATE INDEX IF NOT EXISTS "KycDocument_driverId_idx" ON "KycDocument"("driverId");
CREATE INDEX IF NOT EXISTS "Rating_customerId_idx" ON "Rating"("customerId");
