-- Short-lived admin access tokens are renewed with a rotating refresh secret.
ALTER TABLE "AdminSession" ADD COLUMN IF NOT EXISTS "refreshHash" TEXT;
ALTER TABLE "AdminSession" ADD COLUMN IF NOT EXISTS "prevHash" TEXT;
ALTER TABLE "AdminSession" ADD COLUMN IF NOT EXISTS "refreshExpiresAt" TIMESTAMP(3);
