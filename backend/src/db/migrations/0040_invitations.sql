-- Invitations that reach people (docs/design/INVITATIONS.md, owner decision of 2026-12-17: "Email y posibilidad de generar
-- enlace de invitacion").
--   pending_email_invitations.notified_at : when the invitation e-mail to an address with no verified account was last
--                                           claimed (INVITE_EMAIL_ENABLED). NULL = never. The per-owner and per-address
--                                           caps and the 24-hour resend gap are counted from it, in the database.
--   trip_invite_links                     : a shareable link of a trip with a role. Only the SHA-256 of its 256-bit token
--                                           is stored; revocable (revoked_at), expires (14 days by default), optional
--                                           max_uses (1 to 50; NULL = no limit) with uses <= max_uses. Goes with the trip
--                                           (cascade) and with the person who made it (cascade; account deletion also
--                                           erases it explicitly). At most 20 live links per trip, counted by the app.
-- Additive: an older backend image never reads the column or the table (rollback = deploy the older image). Forward-only and
-- idempotent. schema.ts is the source of truth (snapshot 0040).
ALTER TABLE "pending_email_invitations" ADD COLUMN IF NOT EXISTS "notified_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_email_invitations_notified_owner_idx" ON "pending_email_invitations" USING btree ("invited_by","notified_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "trip_invite_links" (
	"id" serial PRIMARY KEY NOT NULL,
	"trip_id" integer NOT NULL,
	"created_by" integer NOT NULL,
	"token_hash" text NOT NULL,
	"role" text NOT NULL,
	"max_uses" integer,
	"uses" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "trip_invite_links_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "trip_invite_links_token_hash_check" CHECK ("trip_invite_links"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "trip_invite_links_role_check" CHECK ("trip_invite_links"."role" IN ('viewer', 'editor')),
	CONSTRAINT "trip_invite_links_max_uses_check" CHECK ("trip_invite_links"."max_uses" IS NULL OR "trip_invite_links"."max_uses" BETWEEN 1 AND 50),
	CONSTRAINT "trip_invite_links_uses_check" CHECK ("trip_invite_links"."uses" >= 0 AND ("trip_invite_links"."max_uses" IS NULL OR "trip_invite_links"."uses" <= "trip_invite_links"."max_uses")),
	CONSTRAINT "trip_invite_links_expiry_check" CHECK ("trip_invite_links"."expires_at" > "trip_invite_links"."created_at")
);
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trip_invite_links_trip_id_fkey') THEN
    ALTER TABLE "trip_invite_links" ADD CONSTRAINT "trip_invite_links_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trip_invite_links_created_by_fkey') THEN
    ALTER TABLE "trip_invite_links" ADD CONSTRAINT "trip_invite_links_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trip_invite_links_trip_id_idx" ON "trip_invite_links" USING btree ("trip_id","created_at");
