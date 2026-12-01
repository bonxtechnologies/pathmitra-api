-- Coach / listing attributes for schedule vehicle results (bus, car, etc.)
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "isAc" BOOLEAN;
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "seatingType" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "operatorName" TEXT;
