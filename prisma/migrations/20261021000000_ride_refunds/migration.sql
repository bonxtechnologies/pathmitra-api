-- Free-form admin wallet edits are gone; money fixes are tied to a ride and capped
ALTER TYPE "WalletTxnType" ADD VALUE IF NOT EXISTS 'REFUND_RECOVERY';
ALTER TYPE "WalletTxnType" ADD VALUE IF NOT EXISTS 'COMMISSION_WAIVER';

ALTER TABLE "Ride" ADD COLUMN "refundAmt" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Ride" ADD COLUMN "refundedAt" TIMESTAMP(3);
ALTER TABLE "Ride" ADD COLUMN "refundReason" TEXT;
ALTER TABLE "Ride" ADD COLUMN "commissionWaivedAt" TIMESTAMP(3);

-- Nobody keeps the removed "adjust wallet balance" permission, and waiting requests for it are withdrawn
UPDATE "AdminUser" SET "permissions" = array_remove("permissions", 'wallets.adjust');
UPDATE "ApprovalRequest" SET "status" = 'CANCELLED', "decidedAt" = NOW(), "decisionNote" = 'Wallet adjustments were removed'
  WHERE "action" = 'WALLET_ADJUST' AND "status" = 'PENDING';
