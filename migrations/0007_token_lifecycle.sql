-- API token lifecycle: 180-day expiry, scopes, expiry reminders, and rotation lineage.
-- Additive migration: backfills existing active tokens with 180-day expiry from created_at.

ALTER TABLE api_tokens ADD COLUMN expires_at TEXT;
ALTER TABLE api_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT 'automation';
ALTER TABLE api_tokens ADD COLUMN last_reminded_at TEXT;
ALTER TABLE api_tokens ADD COLUMN reminder_stage INTEGER NOT NULL DEFAULT 0;
ALTER TABLE api_tokens ADD COLUMN rotated_from_id TEXT;

UPDATE api_tokens
SET expires_at = strftime('%Y-%m-%dT%H:%M:%SZ', created_at, '+180 days')
WHERE expires_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_api_tokens_expires ON api_tokens (revoked_at, expires_at);
