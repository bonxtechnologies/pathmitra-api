-- Whole-vehicle charter: passenger pickup arrival time
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "requestedPickupAt" TIMESTAMP(3);
