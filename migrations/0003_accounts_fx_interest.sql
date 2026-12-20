-- JotLedger 0003: account controls, transfers, multi-currency balances and FX metadata.
-- Additive only. Never edit the published 0001/0002 migrations.

ALTER TABLE accounts ADD COLUMN card_brand TEXT;
ALTER TABLE accounts ADD COLUMN is_multicurrency INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN low_balance_alert_cents INTEGER;
ALTER TABLE accounts ADD COLUMN payment_due_day INTEGER;
ALTER TABLE accounts ADD COLUMN autopay_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN autopay_mode TEXT NOT NULL DEFAULT 'full';
ALTER TABLE accounts ADD COLUMN autopay_fixed_cents INTEGER;
ALTER TABLE accounts ADD COLUMN autopay_source_account_id TEXT;
ALTER TABLE accounts ADD COLUMN last_autopay_month TEXT;
ALTER TABLE accounts ADD COLUMN interest_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN annual_interest_rate REAL;
ALTER TABLE accounts ADD COLUMN interest_compounding TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE accounts ADD COLUMN interest_payout_day INTEGER;
ALTER TABLE accounts ADD COLUMN last_interest_month TEXT;

ALTER TABLE transactions ADD COLUMN to_account_id TEXT;
ALTER TABLE transactions ADD COLUMN to_amount_cents INTEGER;
ALTER TABLE transactions ADD COLUMN to_currency TEXT;
ALTER TABLE transactions ADD COLUMN fx_source TEXT; -- manual | receipt | auto | legacy_untracked
ALTER TABLE transactions ADD COLUMN exchange_rate_date TEXT;
ALTER TABLE transactions ADD COLUMN exchange_rate_provider TEXT;
CREATE INDEX idx_tx_user_to_account ON transactions (user_id, to_account_id);

-- Preserve prior behavior when editing/deleting old single-currency transactions in a third currency.
UPDATE transactions SET fx_source = 'legacy_untracked'
WHERE account_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM accounts a JOIN users u ON u.id = transactions.user_id
  WHERE a.id = transactions.account_id AND a.user_id = transactions.user_id
    AND transactions.currency <> a.currency AND transactions.currency <> u.default_currency
);

CREATE TABLE account_balances (
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, currency)
);
CREATE INDEX idx_account_balances_user ON account_balances (user_id, account_id);

CREATE TABLE user_currency_settings (
  user_id TEXT PRIMARY KEY,
  default_currency TEXT NOT NULL DEFAULT 'CAD',
  symbol_map_json TEXT NOT NULL DEFAULT '{}',
  manual_rates_json TEXT NOT NULL DEFAULT '{}',
  auto_fx_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE fx_rates (
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate REAL NOT NULL,
  rate_date TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'frankfurter_v2',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (base_currency, quote_currency)
);
CREATE INDEX idx_fx_rates_fetched ON fx_rates (fetched_at);
