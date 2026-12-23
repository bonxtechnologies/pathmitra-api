-- AlterTable
ALTER TABLE "VehicleCategory" ADD COLUMN IF NOT EXISTS "parcelMaxKg" DOUBLE PRECISION NOT NULL DEFAULT 20;

-- AlterTable
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "receiverName" TEXT;
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "receiverPhone" TEXT;
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "dropLandmark" TEXT;

-- Seed-ish defaults by slug (safe if column already defaulted)
UPDATE "VehicleCategory" SET "parcelMaxKg" = 5 WHERE "slug" = 'bike' AND "parcelMaxKg" = 20;
UPDATE "VehicleCategory" SET "parcelMaxKg" = 20 WHERE "slug" IN ('auto', 'e-rick');
UPDATE "VehicleCategory" SET "parcelMaxKg" = 50 WHERE "slug" IN ('car', 'bus');
