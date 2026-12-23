-- Partner registration personal + PAN fields (hub steps after Select City)
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "gender" "Gender" NOT NULL DEFAULT 'UNSPECIFIED';
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "dob" TIMESTAMP(3);
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "address" TEXT;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "pinCode" TEXT;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "panNumber" TEXT;
