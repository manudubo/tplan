-- AU-02 (audit 2026-12-12, annex 08): a cumulative cap on failed one-time-code guesses per account and purpose.
-- Each code allows 5 guesses and 5 codes an hour can be issued, which used to leave about 600 guesses a day against
-- a 10^6 space. This table counts failures in a rolling 24-hour window; at OTP_MAX_FAILURES_PER_DAY the purpose is
-- locked until the window ends (db/queries/otp.ts). The row outlives the codes, which are purged after an hour.
--   subject : the Keycloak subject of the account (app users and Keycloak-only recovery alike); no address is kept.
--             Erased with the account (account/deletion.ts).
-- Forward-only and additive: an older backend image ignores the table, which is the rollback. Idempotent.
CREATE TABLE IF NOT EXISTS otp_failures (
  subject           text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  purpose           text NOT NULL CHECK (purpose IN ('login', 'email_verify', 'recovery', 'password_change')),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  failures          integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  CONSTRAINT otp_failures_pkey PRIMARY KEY (subject, purpose)
);
