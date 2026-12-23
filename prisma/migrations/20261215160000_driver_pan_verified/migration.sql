-- Partner PAN OTP verification timestamp
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "panVerifiedAt" TIMESTAMP(3);
