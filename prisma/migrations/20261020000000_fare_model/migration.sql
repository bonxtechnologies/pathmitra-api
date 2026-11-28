-- City and parcel fares: per km with a minimum fare (the flat fee is gone)
ALTER TABLE "VehicleCategory" RENAME COLUMN "baseFare" TO "minFare";
ALTER TABLE "VehicleCategory" RENAME COLUMN "parcelBaseFare" TO "parcelMinFare";

-- Waiting at pickup
ALTER TABLE "VehicleCategory" ADD COLUMN "waitFreeMin" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "VehicleCategory" ADD COLUMN "waitPerMin" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Other-city trips: distance slabs instead of per km, seeded from the old per-km rate
ALTER TABLE "VehicleCategory" ADD COLUMN "outstationSlabs" JSONB NOT NULL DEFAULT '[]';
UPDATE "VehicleCategory" SET "outstationSlabs" = (
  SELECT jsonb_agg(jsonb_build_object('upToKm', km, 'fare', ROUND(("multiCityBase" + km * "multiCityPerKm")::numeric)) ORDER BY km)
  FROM unnest(ARRAY[50, 100, 150, 200, 300, 400, 500]) AS km
)
WHERE "multiCityPerKm" > 0;

ALTER TABLE "VehicleCategory" DROP COLUMN "perMinuteRate";
ALTER TABLE "VehicleCategory" DROP COLUMN "multiCityBase";
ALTER TABLE "VehicleCategory" DROP COLUMN "multiCityPerKm";

-- Waiting is measured from when the partner taps "Arrived" until the trip starts
ALTER TABLE "Ride" ADD COLUMN "arrivedAt" TIMESTAMP(3);
ALTER TABLE "Ride" ADD COLUMN "waitingMin" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Ride" ADD COLUMN "waitingCharge" DOUBLE PRECISION NOT NULL DEFAULT 0;
