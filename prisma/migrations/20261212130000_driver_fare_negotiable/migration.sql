-- Partner preference: whether whole-vehicle / charter day-hire price can be negotiated.
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "fareNegotiable" BOOLEAN NOT NULL DEFAULT true;
