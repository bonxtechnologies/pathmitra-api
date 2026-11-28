-- Other-city scheduled trip safety selfies (bus excluded in app logic)
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "partnerSelfieUrl" TEXT;
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "partnerSelfieAt" TIMESTAMP(3);
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "passengerSelfieUrl" TEXT;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "passengerSelfieAt" TIMESTAMP(3);
