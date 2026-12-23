-- Google Sign-In: link account by Google subject id; phone may be set later
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "googleId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_googleId_key" ON "User"("googleId");

-- Allow Google-only accounts until mobile is linked on profile
ALTER TABLE "User" ALTER COLUMN "phone" DROP NOT NULL;
