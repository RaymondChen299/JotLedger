-- JotLedger (记个账) initial schema.
-- All money values are INTEGER minor units (cents). Never floats.
-- Every business table carries user_id for single-user / multi-user isolation.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT,
  display_name TEXT,
  auth_provider TEXT NOT NULL DEFAULT 'single',
  default_currency TEXT NOT NULL DEFAULT 'CAD',
  timezone TEXT NOT NULL DEFAULT 'America/Edmonton',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_users_email ON users (email);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_api_tokens_user ON api_tokens (user_id);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CAD',
  institution TEXT,
  last4 TEXT,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  credit_limit_cents INTEGER,
  billing_day INTEGER,
  is_default INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_accounts_user ON accounts (user_id, archived);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_en TEXT,
  kind TEXT NOT NULL DEFAULT 'expense',
  icon TEXT,
  color TEXT,
  parent_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_categories_user ON categories (user_id, kind);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'expense',
  merchant TEXT NOT NULL,
  description TEXT,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CAD',
  exchange_rate REAL NOT NULL DEFAULT 1.0,
  base_amount_cents INTEGER NOT NULL,
  subtotal_cents INTEGER,
  tax_cents INTEGER,
  tax_label TEXT,
  tip_cents INTEGER,
  discount_cents INTEGER,
  account_id TEXT,
  category_id TEXT,
  payment_method TEXT,
  occurred_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  idempotency_key TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  raw_input TEXT,
  ai_confidence REAL,
  status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tx_user_occurred ON transactions (user_id, occurred_at);
CREATE INDEX idx_tx_user_account ON transactions (user_id, account_id);
CREATE INDEX idx_tx_user_category ON transactions (user_id, category_id);
-- Partial unique index: enforced only when idempotency_key is present.
CREATE UNIQUE INDEX idx_tx_user_idem ON transactions (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE transaction_items (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price_cents INTEGER,
  total_cents INTEGER NOT NULL,
  category_hint TEXT
);
CREATE INDEX idx_items_tx ON transaction_items (user_id, transaction_id);

-- storage_type: r2 | webdav | nas_sftp | ios_photo_id | external_url
CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  transaction_id TEXT,
  user_id TEXT NOT NULL,
  storage_type TEXT NOT NULL DEFAULT 'r2',
  storage_key TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  original_filename TEXT,
  ocr_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_receipts_tx ON receipts (user_id, transaction_id);

CREATE TABLE recurring_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'expense',
  merchant TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CAD',
  account_id TEXT,
  category_id TEXT,
  schedule_type TEXT NOT NULL DEFAULT 'monthly',
  day_of_month INTEGER,
  day_of_week INTEGER,
  interval_days INTEGER,
  next_run_date TEXT NOT NULL,
  last_run_date TEXT,
  auto_post INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_recurring_due ON recurring_rules (enabled, next_run_date);
CREATE INDEX idx_recurring_user ON recurring_rules (user_id);

CREATE TABLE budgets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  category_id TEXT,
  period TEXT NOT NULL DEFAULT 'monthly',
  limit_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CAD',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_budgets_user ON budgets (user_id, category_id);

CREATE TABLE ai_usage_daily (
  date_utc TEXT NOT NULL,
  user_id TEXT NOT NULL,
  used_requests INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (date_utc, user_id)
);
