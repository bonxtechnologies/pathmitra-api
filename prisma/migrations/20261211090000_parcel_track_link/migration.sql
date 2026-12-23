-- Secure opaque parcel track links (web + app). Token stored as SHA-256 only.
CREATE TABLE IF NOT EXISTS "ParcelTrackLink" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "rideId" TEXT,
    "routeBookingId" TEXT,
    "createdById" TEXT NOT NULL,
    "receiverPhone" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastAccessAt" TIMESTAMP(3),
    "accessCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelTrackLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ParcelTrackLink_tokenHash_key" ON "ParcelTrackLink"("tokenHash");
CREATE INDEX IF NOT EXISTS "ParcelTrackLink_rideId_revokedAt_idx" ON "ParcelTrackLink"("rideId", "revokedAt");
CREATE INDEX IF NOT EXISTS "ParcelTrackLink_routeBookingId_revokedAt_idx" ON "ParcelTrackLink"("routeBookingId", "revokedAt");
CREATE INDEX IF NOT EXISTS "ParcelTrackLink_tokenPrefix_idx" ON "ParcelTrackLink"("tokenPrefix");
CREATE INDEX IF NOT EXISTS "ParcelTrackLink_expiresAt_idx" ON "ParcelTrackLink"("expiresAt");

ALTER TABLE "ParcelTrackLink" ADD CONSTRAINT "ParcelTrackLink_rideId_fkey"
  FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ParcelTrackLink" ADD CONSTRAINT "ParcelTrackLink_routeBookingId_fkey"
  FOREIGN KEY ("routeBookingId") REFERENCES "RouteBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
