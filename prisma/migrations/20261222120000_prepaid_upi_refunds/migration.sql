-- Prepaid UPI for scheduled inventory + original-method refunds
DO $$ BEGIN
  ALTER TYPE "RouteBookingStatus" ADD VALUE 'PENDING_PAYMENT';
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "payload" JSONB;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "refundedAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "razorpayPaymentId" TEXT;
ALTER TABLE "CorridorRequest" ADD COLUMN IF NOT EXISTS "razorpayPaymentId" TEXT;
