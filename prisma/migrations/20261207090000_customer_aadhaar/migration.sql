-- Passenger Aadhaar (multicity / long rides) — store hash + last4 only
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "aadhaarHash" TEXT;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "aadhaarLast4" TEXT;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "aadhaarVerifiedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Customer_aadhaarHash_key" ON "Customer"("aadhaarHash");
