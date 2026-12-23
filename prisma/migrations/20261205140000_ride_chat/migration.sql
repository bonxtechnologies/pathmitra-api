-- In-ride passenger ↔ partner chat
CREATE TABLE IF NOT EXISTS "RideMessage" (
    "id" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "text" TEXT,
    "imageUrl" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RideMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "RideMessage_rideId_createdAt_idx" ON "RideMessage"("rideId", "createdAt");
CREATE INDEX IF NOT EXISTS "RideMessage_senderId_createdAt_idx" ON "RideMessage"("senderId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "RideMessage" ADD CONSTRAINT "RideMessage_rideId_fkey"
    FOREIGN KEY ("rideId") REFERENCES "Ride"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "RideMessage" ADD CONSTRAINT "RideMessage_senderId_fkey"
    FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
