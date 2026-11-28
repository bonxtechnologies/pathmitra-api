-- Wallet money security: webhook event dedup + unique idempotency keys for wallet txns

CREATE TABLE IF NOT EXISTS "PaymentWebhookEvent" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PaymentWebhookEvent_createdAt_idx" ON "PaymentWebhookEvent"("createdAt");

-- Keep the earliest row when historical duplicates exist (before unique indexes)
DELETE FROM "WalletTransaction" a
USING "WalletTransaction" b
WHERE a."rideId" IS NOT NULL
  AND a."walletId" = b."walletId"
  AND a."rideId" = b."rideId"
  AND a."type" = b."type"
  AND a."id" <> b."id"
  AND a."createdAt" > b."createdAt";

DELETE FROM "WalletTransaction" a
USING "WalletTransaction" b
WHERE a."reference" IS NOT NULL
  AND a."walletId" = b."walletId"
  AND a."reference" = b."reference"
  AND a."type" = b."type"
  AND a."id" <> b."id"
  AND a."createdAt" > b."createdAt";

-- One money row per wallet+ride+type when ride-linked (settlement, refund, QR credit, …)
CREATE UNIQUE INDEX IF NOT EXISTS "WalletTransaction_wallet_ride_type_uidx"
  ON "WalletTransaction" ("walletId", "rideId", "type")
  WHERE "rideId" IS NOT NULL;

-- One money row per wallet+reference+type when reference-linked (top-up, withdrawal hold/return)
CREATE UNIQUE INDEX IF NOT EXISTS "WalletTransaction_wallet_ref_type_uidx"
  ON "WalletTransaction" ("walletId", "reference", "type")
  WHERE "reference" IS NOT NULL;
