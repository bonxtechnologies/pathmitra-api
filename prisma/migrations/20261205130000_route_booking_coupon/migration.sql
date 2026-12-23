-- Coupons on schedule / route-trip bookings (same codes as city rides)
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "couponCode" TEXT;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "discountAmt" DOUBLE PRECISION NOT NULL DEFAULT 0;
