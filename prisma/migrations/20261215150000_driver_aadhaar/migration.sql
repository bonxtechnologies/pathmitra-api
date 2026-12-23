-- Partner Aadhaar (registration OTP) — store hash + last4 only
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "aadhaarHash" TEXT;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "aadhaarLast4" TEXT;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "aadhaarVerifiedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Driver_aadhaarHash_key" ON "Driver"("aadhaarHash");
