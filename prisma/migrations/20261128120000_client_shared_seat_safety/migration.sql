-- Instant ride: passenger push once when partner is within approach radius of pickup
ALTER TABLE "Ride" ADD COLUMN IF NOT EXISTS "partnerNearNotifiedAt" TIMESTAMP(3);

-- Shared / whole-vehicle seat booking mode on scheduled trips
ALTER TABLE "RouteBooking" ADD COLUMN IF NOT EXISTS "bookingMode" TEXT NOT NULL DEFAULT 'SHARED';

-- In-trip voice clips (car / auto safety) — retained for the trip then purged
CREATE TABLE IF NOT EXISTS "RideVoiceClip" (
    "id" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "durationSec" DOUBLE PRECISION,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RideVoiceClip_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "RideVoiceClip_rideId_createdAt_idx" ON "RideVoiceClip"("rideId", "createdAt");
CREATE INDEX IF NOT EXISTS "RideVoiceClip_userId_createdAt_idx" ON "RideVoiceClip"("userId", "createdAt");

ALTER TABLE "RideVoiceClip" DROP CONSTRAINT IF EXISTS "RideVoiceClip_rideId_fkey";
ALTER TABLE "RideVoiceClip" ADD CONSTRAINT "RideVoiceClip_rideId_fkey" FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE CASCADE ON UPDATE CASCADE;
