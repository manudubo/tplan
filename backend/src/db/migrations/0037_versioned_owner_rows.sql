-- SV-04 (audit 2026-12-12): versions for the rows that answered If-Match with 400 `if_match_not_supported` (f221ee3).
--   trips.version          the trip's own facts (PATCH, share revoke) and its DELETE
--   trip_budgets.version   the base currency and the exchange rates together (one budget, one version)
--   trip_expenses.version  each expense (PATCH, DELETE)
--   days.order_version     the order of a day's places (reorder). Its own counter: `days.version` is the label and date,
--                          which an editor changes independently of a drag, and the trip's version would make every drag
--                          stale the owner's rename.
-- Every one starts at 1 and is bumped by the writes listed (queries/trips.ts, budget.ts, activities.ts). Adding a column
-- with a constant default is a metadata change in Postgres 11+, instant on a big table. Forward-only and idempotent.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE trip_budgets ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE days ADD COLUMN IF NOT EXISTS order_version integer NOT NULL DEFAULT 1;
