-- Instant whole-vehicle charter + round-trip flags on route bookings
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "charterExclusive" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "roundTrip" BOOLEAN NOT NULL DEFAULT false;
