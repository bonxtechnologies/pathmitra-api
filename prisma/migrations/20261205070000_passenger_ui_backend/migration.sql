-- Passenger Figma UI backend gaps: emergency share toggle, ride prefs + DOB, saved places

-- Emergency contacts: per-contact share trip updates
ALTER TABLE "EmergencyContact" ADD COLUMN IF NOT EXISTS "shareTripUpdates" BOOLEAN NOT NULL DEFAULT true;

-- Customer: DOB + ride preferences
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "dob" TIMESTAMP(3);
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "smsUpdates" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "pushUpdates" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "shareTripStatus" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "locale" TEXT;

-- Saved places
CREATE TABLE IF NOT EXISTS "SavedPlace" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "icon" TEXT,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "placeId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SavedPlace_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SavedPlace_userId_sortOrder_idx" ON "SavedPlace"("userId", "sortOrder");
CREATE INDEX IF NOT EXISTS "SavedPlace_userId_type_idx" ON "SavedPlace"("userId", "type");

DO $$ BEGIN
  ALTER TABLE "SavedPlace" ADD CONSTRAINT "SavedPlace_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
