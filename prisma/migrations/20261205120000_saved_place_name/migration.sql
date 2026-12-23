-- Short place title from autocomplete (SavedPlaces UI shows name above address)
ALTER TABLE "SavedPlace" ADD COLUMN IF NOT EXISTS "name" TEXT;
