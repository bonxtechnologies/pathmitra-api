-- Passenger fare boost while searching (higher partner acceptance)
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "tipAmt" DOUBLE PRECISION NOT NULL DEFAULT 0;
