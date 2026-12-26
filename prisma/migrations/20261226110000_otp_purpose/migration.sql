-- Persist OTP purpose so a Redis miss cannot turn a change-phone / KYC code into a login code.
ALTER TABLE "OtpCode" ADD COLUMN IF NOT EXISTS "purpose" TEXT;
