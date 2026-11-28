-- Notify passenger once when the scheduled vehicle enters ~1 km of their pickup
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "approachNotifiedAt" TIMESTAMP(3);
