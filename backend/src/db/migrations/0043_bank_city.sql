-- Place bank, city of an idea (docs/design/PLACE-BANK.md, round 5): an idea may say which city of the trip it is for, so
-- the city step shows that city's ideas and the ones of the whole trip. Null (every row before this migration) is an
-- idea of the whole trip, shown in every city. The city must be of the same trip (checked by the route under the trip's
-- write lock). A city that goes away leaves its ideas in the bank for the whole trip (ON DELETE SET NULL): nothing the
-- person collected is lost with a stop.
-- Additive: an older backend image never reads the column (rollback = deploy the older image). Forward-only and
-- idempotent. schema.ts is the source of truth (snapshot 0043).
ALTER TABLE "bank_places" ADD COLUMN IF NOT EXISTS "destination_id" integer;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_places_destination_id_fkey') THEN
    ALTER TABLE "bank_places" ADD CONSTRAINT "bank_places_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "public"."destinations"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bank_places_destination_id_idx" ON "bank_places" USING btree ("destination_id");
