-- Partner ride preferences (synced across devices; used for offer filtering)
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "acceptLocalRides" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "acceptScheduledRides" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "acceptIntercityRides" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "requestSound" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "voiceNavigation" BOOLEAN NOT NULL DEFAULT true;

-- Vehicle display fields for My Vehicle (no more client-side guesses)
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "seats" INTEGER;
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "fuelType" TEXT;
