-- RideLocation becomes a table partitioned by month on "recordedAt".
-- Old months are dropped in one step (after archiving) instead of row-by-row deletes.
-- Partitions are named RideLocation_YYYYMM; the maintenance job keeps two months ahead.
-- The default partition only catches stray rows (e.g. a device with a wrong clock).

ALTER TABLE "RideLocation" RENAME TO "RideLocation_old";
ALTER TABLE "RideLocation_old" RENAME CONSTRAINT "RideLocation_pkey" TO "RideLocation_old_pkey";
ALTER TABLE "RideLocation_old" DROP CONSTRAINT "RideLocation_rideId_fkey";
ALTER INDEX "RideLocation_rideId_recordedAt_idx" RENAME TO "RideLocation_old_rideId_recordedAt_idx";

CREATE TABLE "RideLocation" (
    "id" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "heading" DOUBLE PRECISION,
    "speed" DOUBLE PRECISION,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RideLocation_pkey" PRIMARY KEY ("id", "recordedAt")
) PARTITION BY RANGE ("recordedAt");

CREATE INDEX "RideLocation_rideId_recordedAt_idx" ON "RideLocation"("rideId", "recordedAt");
ALTER TABLE "RideLocation" ADD CONSTRAINT "RideLocation_rideId_fkey" FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One partition per month from the oldest stored point to two months ahead
DO $$
DECLARE
  first_month date := date_trunc('month', COALESCE((SELECT min("recordedAt") FROM "RideLocation_old"), now()))::date;
  last_month  date := (date_trunc('month', now()) + interval '2 months')::date;
  m date := first_month;
BEGIN
  WHILE m <= last_month LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "RideLocation" FOR VALUES FROM (%L) TO (%L)',
      'RideLocation_' || to_char(m, 'YYYYMM'), m, (m + interval '1 month')::date
    );
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;

CREATE TABLE "RideLocation_default" PARTITION OF "RideLocation" DEFAULT;

INSERT INTO "RideLocation" ("id", "rideId", "lat", "lng", "heading", "speed", "recordedAt")
SELECT "id", "rideId", "lat", "lng", "heading", "speed", "recordedAt" FROM "RideLocation_old";

DROP TABLE "RideLocation_old";
