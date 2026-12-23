-- Post-KYC Vehicle Registration (bus/car fleet wizard)
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "fleetProfile" JSONB;
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "fleetSetupComplete" BOOLEAN NOT NULL DEFAULT false;
