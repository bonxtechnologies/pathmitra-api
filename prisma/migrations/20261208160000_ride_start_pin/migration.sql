-- 4-digit start OTP shown to passenger; partner must enter it to start the trip
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "startPin" TEXT;
