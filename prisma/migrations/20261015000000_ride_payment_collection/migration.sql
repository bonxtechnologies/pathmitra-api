-- AlterTable
ALTER TABLE "Ride" ADD COLUMN "paymentStatus" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN "paidVia" TEXT;

-- Existing completed rides were settled at completion
UPDATE "Ride" SET "paymentStatus" = 'PAID', "paidVia" = "paymentMethod" WHERE "status" = 'COMPLETED';

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN "razorpayQrId" TEXT,
ADD COLUMN "qrImageUrl" TEXT,
ADD COLUMN "expiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Payment_razorpayQrId_idx" ON "Payment"("razorpayQrId");

-- CreateIndex
CREATE INDEX "Payment_purpose_referenceId_idx" ON "Payment"("purpose", "referenceId");
