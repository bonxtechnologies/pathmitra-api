-- Bus trip SLA: idempotent partner start-remind + passenger late-start notify
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "partnerStartRemindedAt" TIMESTAMP(3);
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "lateStartNotifiedAt" TIMESTAMP(3);
