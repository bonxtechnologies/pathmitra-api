-- MULTI_CITY safety selfies (partner + passenger) before trip start; Bus excluded in app logic

ALTER TABLE "Ride" ADD COLUMN "passengerSelfieUrl" TEXT;
ALTER TABLE "Ride" ADD COLUMN "partnerSelfieUrl" TEXT;
ALTER TABLE "Ride" ADD COLUMN "passengerSelfieAt" TIMESTAMP(3);
ALTER TABLE "Ride" ADD COLUMN "partnerSelfieAt" TIMESTAMP(3);
