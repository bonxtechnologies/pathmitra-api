-- AlterTable
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "riderName" TEXT;
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "riderPhone" TEXT;

-- AlterTable
ALTER TABLE "CorridorRequest" ADD COLUMN IF NOT EXISTS "riderName" TEXT;
ALTER TABLE "CorridorRequest" ADD COLUMN IF NOT EXISTS "riderPhone" TEXT;

-- AlterTable
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "riderName" TEXT;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "riderPhone" TEXT;
