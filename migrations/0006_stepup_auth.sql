-- Step-up authentication (high-risk action MFA / passcode) per-user credentials.
-- Additive migration: does not alter existing tables or require data backfill.

CREATE TABLE IF NOT EXISTS user_stepup_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  passcode_hash TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
