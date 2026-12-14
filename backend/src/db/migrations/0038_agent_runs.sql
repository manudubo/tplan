-- Item 15 of the 2026-12-12 audit follow-up: the planner agent behind AI_AGENT_ENABLED (off by default).
--   agent_proposals : what one run proposed (the validated change set), for the person who ran it to accept within
--                     24 hours (expires_at); status pending, accepted or stale. Goes with the trip and with the account.
--   agent_runs      : the audit row of each run: provider, model, steps, sizes, tokens, the tool calls by name with a
--                     summary of their checked arguments (never their text), outcome and proposal. No API key, no prompt.
-- Retention: rows older than 30 days are deleted by the app (agent/records.ts pruneAgentRecords, on each new run) and
-- with the account (account/deletion.ts). Additive: an older backend image never reads these tables (rollback = deploy
-- the older image). Forward-only and idempotent. schema.ts is the source of truth (snapshot 0038).
CREATE TABLE IF NOT EXISTS "agent_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"trip_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"change_set" jsonb NOT NULL,
	"op_count" smallint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "agent_proposals_status_check" CHECK ("agent_proposals"."status" IN ('pending', 'accepted', 'stale')),
	CONSTRAINT "agent_proposals_op_count_check" CHECK ("agent_proposals"."op_count" BETWEEN 1 AND 50),
	CONSTRAINT "agent_proposals_change_set_check" CHECK (jsonb_typeof("agent_proposals"."change_set") = 'object')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"trip_id" integer,
	"provider" text NOT NULL,
	"model" varchar(100) NOT NULL,
	"status" text NOT NULL,
	"error_kind" text,
	"steps" smallint NOT NULL,
	"request_chars" integer NOT NULL,
	"context_chars" integer NOT NULL,
	"model_requests" smallint DEFAULT 0 NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"sent_chars" integer DEFAULT 0 NOT NULL,
	"received_chars" integer DEFAULT 0 NOT NULL,
	"tool_calls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"op_count" smallint DEFAULT 0 NOT NULL,
	"proposal_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_runs_provider_check" CHECK ("agent_runs"."provider" IN ('gemini', 'openai', 'openrouter')),
	CONSTRAINT "agent_runs_status_check" CHECK ("agent_runs"."status" IN ('done', 'step_cap', 'size_cap', 'trip_not_found', 'model_error', 'provider_error')),
	CONSTRAINT "agent_runs_error_kind_check" CHECK ("agent_runs"."error_kind" IS NULL OR "agent_runs"."error_kind" IN ('auth', 'rate_limit', 'server', 'network', 'timeout', 'model_unavailable', 'blocked', 'truncated', 'too_large', 'bad_request', 'bad_response')),
	CONSTRAINT "agent_runs_tool_calls_check" CHECK (jsonb_typeof("agent_runs"."tool_calls") = 'array')
);
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_proposals_trip_id_fkey') THEN
    ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_proposals_user_id_fkey') THEN
    ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_runs_user_id_fkey') THEN
    ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_runs_trip_id_fkey') THEN
    ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_runs_proposal_id_fkey') THEN
    ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_proposal_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "public"."agent_proposals"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_proposals_trip_id_idx" ON "agent_proposals" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_proposals_user_created_idx" ON "agent_proposals" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_proposals_created_idx" ON "agent_proposals" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_user_created_idx" ON "agent_runs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_created_idx" ON "agent_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_trip_id_idx" ON "agent_runs" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_proposal_id_idx" ON "agent_runs" USING btree ("proposal_id");