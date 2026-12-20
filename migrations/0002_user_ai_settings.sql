-- JotLedger 0002: per-user runtime AI settings + persistent period-based AI usage.
-- ADDITIVE ONLY: no existing table is altered or dropped; existing data stays intact.

CREATE TABLE IF NOT EXISTS user_ai_settings (
  user_id TEXT PRIMARY KEY,
  gemini_api_key_enc TEXT,            -- 'enc:v1:<iv_b64>:<ct_b64>' (AES-256-GCM) or 'plain:<key>' when no secret is configured
  gemini_api_key_hint TEXT,           -- masked hint, e.g. AIza...x9Qf
  primary_model TEXT,                 -- NULL -> env.GEMINI_MODEL || 'gemini-3.8-flash'
  fallback_model TEXT DEFAULT 'gemini-3.5-flash-lite',
  quota_limit INTEGER NOT NULL DEFAULT 50,
  fallback_quota_limit INTEGER NOT NULL DEFAULT 50,
  quota_action TEXT NOT NULL DEFAULT 'stop',          -- 'stop' | 'fallback_model'
  quota_reset_period TEXT NOT NULL DEFAULT 'daily',   -- 'daily' | 'weekly' | 'monthly'
  quota_reset_hour INTEGER NOT NULL DEFAULT 0,        -- 0..23
  quota_reset_day INTEGER NOT NULL DEFAULT 1,         -- weekly: 1..7 (ISO weekday); monthly: 1..28
  quota_reset_tz TEXT NOT NULL DEFAULT 'America/Edmonton',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage_periods (
  period_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  primary_used INTEGER NOT NULL DEFAULT 0,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  last_model TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (period_key, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_periods_user ON ai_usage_periods (user_id, updated_at DESC);
