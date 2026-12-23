-- Razorpay customer id for Standard Checkout saved cards (tokenised)

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "razorpayCustomerId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_razorpayCustomerId_key" ON "User"("razorpayCustomerId");
