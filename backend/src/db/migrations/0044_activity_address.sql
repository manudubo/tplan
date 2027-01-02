-- Address of a place (roadmap v5, print gaps of docs/design/ux-redesign-v4/V4-08-print.md): the street address of a place
-- as the person types it, plain text (not geocoded, not a link), printed under the place's name. Null (every row before
-- this migration) is a place without an address, printed as before. At most 500 characters, like the zod rule
-- (validation/schemas.ts TEXT_LIMITS.address), so a write that skips the API still stops here.
-- Additive: an older backend image never reads the column (rollback = deploy the older image). Forward-only and
-- idempotent. schema.ts is the source of truth (snapshot 0044).
ALTER TABLE "activities" ADD COLUMN IF NOT EXISTS "address" text;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'activities_address_length_check') THEN
    ALTER TABLE "activities" ADD CONSTRAINT "activities_address_length_check" CHECK ("activities"."address" IS NULL OR char_length("activities"."address") <= 500);
  END IF;
END $$;
