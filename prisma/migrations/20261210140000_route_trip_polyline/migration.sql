-- Encoded road polyline for corridor hitch matching (1 km lateral distance)
ALTER TABLE "RouteTrip" ADD COLUMN IF NOT EXISTS "routePolyline" TEXT;
