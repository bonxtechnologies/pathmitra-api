-- CreateTable
CREATE TABLE "DriverBankAccount" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "accountNo" TEXT NOT NULL,
    "ifsc" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DriverBankAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DriverBankAccount_driverId_idx" ON "DriverBankAccount"("driverId");

-- CreateIndex
CREATE UNIQUE INDEX "DriverBankAccount_driverId_accountNo_key" ON "DriverBankAccount"("driverId", "accountNo");

-- AddForeignKey
ALTER TABLE "DriverBankAccount" ADD CONSTRAINT "DriverBankAccount_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: existing single bank details become the primary account
INSERT INTO "DriverBankAccount" ("id", "driverId", "accountName", "accountNo", "ifsc", "isPrimary", "updatedAt")
SELECT gen_random_uuid()::text, "id", "bankAccountName", "bankAccountNo", "bankIfsc", true, CURRENT_TIMESTAMP
FROM "Driver"
WHERE "bankAccountName" IS NOT NULL AND "bankAccountNo" IS NOT NULL AND "bankIfsc" IS NOT NULL;
