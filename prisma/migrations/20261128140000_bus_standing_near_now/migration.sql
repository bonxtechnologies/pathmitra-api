-- Encoded route polyline on instant rides (schema field was missing a migration)
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "routePolyline" TEXT;

-- Bus standing capacity + seat/standing accommodation (per-leg inventory)
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "standingTotal" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "RouteSchedule" ADD COLUMN IF NOT EXISTS "standingTotal" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "accommodation" TEXT NOT NULL DEFAULT 'SEAT';
ALTER TABLE "CorridorRequest" ADD COLUMN IF NOT EXISTS "accommodation" TEXT NOT NULL DEFAULT 'SEAT';
ALTER TABLE "CorridorRequest" ADD COLUMN IF NOT EXISTS "rejectCode" TEXT;

CREATE INDEX IF NOT EXISTS "RouteBooking_tripId_accommodation_status_idx" ON "RouteBooking"("tripId", "accommodation", "status");
