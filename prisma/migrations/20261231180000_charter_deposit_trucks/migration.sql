-- Whole-vehicle charter: 20% deposit + remaining balance
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "depositPct" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "amountPaid" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "amountDue" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "balanceMethod" TEXT;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "balanceRazorpayPaymentId" TEXT;
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "cargoNote" TEXT;

-- Legacy held / released bookings were paid in full at book time
UPDATE "RouteBooking"
SET "amountPaid" = "fare", "amountDue" = 0
WHERE "amountPaid" = 0
  AND "paymentStatus" IN ('HELD', 'RELEASED', 'OFFLINE');

-- Transport categories for whole-vehicle cargo (not city hail)
INSERT INTO "VehicleCategory" (
  "id", "name", "slug", "description", "minFare", "perKmRate",
  "waitFreeMin", "waitPerMin", "outstationSlabs",
  "parcelMinFare", "parcelPerKm", "parcelMaxKg", "commissionPct",
  "isActive", "sortOrder", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text,
  'Micro Truck',
  'micro-truck',
  'Small goods truck for whole-vehicle transport',
  80, 16, 3, 1.5,
  '[{"upToKm":50,"fare":1100},{"upToKm":100,"fare":1900},{"upToKm":150,"fare":2700},{"upToKm":200,"fare":3500}]'::jsonb,
  0, 0, 400, 8,
  true, 6, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM "VehicleCategory" WHERE "slug" = 'micro-truck');

INSERT INTO "VehicleCategory" (
  "id", "name", "slug", "description", "minFare", "perKmRate",
  "waitFreeMin", "waitPerMin", "outstationSlabs",
  "parcelMinFare", "parcelPerKm", "parcelMaxKg", "commissionPct",
  "isActive", "sortOrder", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text,
  'Mini Truck',
  'mini-truck',
  'Mini truck for whole-vehicle cargo',
  120, 22, 3, 2,
  '[{"upToKm":50,"fare":1600},{"upToKm":100,"fare":2800},{"upToKm":150,"fare":4000},{"upToKm":200,"fare":5200},{"upToKm":300,"fare":7600}]'::jsonb,
  0, 0, 1200, 8,
  true, 7, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM "VehicleCategory" WHERE "slug" = 'mini-truck');
