-- Place bank (docs/design/PLACE-BANK.md, audit 2026-12-12 UX-03): ideas of a trip that have no day yet.
--   bank_places : one row per idea, the same fields as a place (name, coordinates, notes, Maps link) and a version for
--                 If-Match. Its own table, not activities with a null day, so nothing that reads days and places (the
--                 public page, the calendar feed, print, the dashboard counts) ever sees an idea. Scheduling one deletes
--                 the row and creates an activity in one transaction (routes/trips.ts). At most 200 rows per trip, counted
--                 by the app under the trip's write lock (trip-quotas.ts). Text limits as 0036. Goes with the trip (cascade).
-- Additive: an older backend image never reads this table (rollback = deploy the older image). Forward-only and
-- idempotent. schema.ts is the source of truth (snapshot 0039).
CREATE TABLE IF NOT EXISTS "bank_places" (
	"id" serial PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"trip_id" integer NOT NULL,
	"name" varchar(255) NOT NULL,
	"lat" numeric(10, 7),
	"lng" numeric(10, 7),
	"notes" text,
	"maps_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_places_lat_lng_range" CHECK ("bank_places"."lat" BETWEEN -90 AND 90 AND "bank_places"."lng" BETWEEN -180 AND 180),
	CONSTRAINT "bank_places_notes_length_check" CHECK ("bank_places"."notes" IS NULL OR char_length("bank_places"."notes") <= 5000),
	CONSTRAINT "bank_places_maps_url_length_check" CHECK ("bank_places"."maps_url" IS NULL OR char_length("bank_places"."maps_url") <= 2048)
);
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_places_trip_id_fkey') THEN
    ALTER TABLE "bank_places" ADD CONSTRAINT "bank_places_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bank_places_trip_id_idx" ON "bank_places" USING btree ("trip_id");
