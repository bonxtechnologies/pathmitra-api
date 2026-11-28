-- CreateEnum
CREATE TYPE "Gender" AS ENUM ('UNSPECIFIED', 'FEMALE', 'MALE', 'OTHER');

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "gender" "Gender" NOT NULL DEFAULT 'UNSPECIFIED';
