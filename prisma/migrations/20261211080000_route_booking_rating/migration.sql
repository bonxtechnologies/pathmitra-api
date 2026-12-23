-- Passenger rating on completed route / live-seat bookings (Success screen)
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "passengerRating" INTEGER;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "passengerReview" TEXT;
