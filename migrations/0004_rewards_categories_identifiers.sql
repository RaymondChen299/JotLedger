-- JotLedger 0004: reward programs, card aliases, and grouped categories.
-- Additive only; 0001-0003 are immutable.

CREATE TABLE category_groups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_en TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, kind, name)
);
CREATE INDEX idx_category_groups_user ON category_groups (user_id, kind, sort_order);

ALTER TABLE categories ADD COLUMN group_id TEXT;
ALTER TABLE categories ADD COLUMN tip_expected INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_categories_group ON categories (user_id, group_id, kind);

-- Existing categories are preserved and receive a neutral group per transaction kind.
INSERT INTO category_groups (id, user_id, name, name_en, kind, sort_order, created_at)
SELECT 'group_' || user_id || '_expense', user_id, '日常生活', 'Everyday', 'expense', 0, MIN(created_at)
FROM categories WHERE kind = 'expense' GROUP BY user_id;
INSERT INTO category_groups (id, user_id, name, name_en, kind, sort_order, created_at)
SELECT 'group_' || user_id || '_income', user_id, '收入', 'Income', 'income', 0, MIN(created_at)
FROM categories WHERE kind = 'income' GROUP BY user_id;
UPDATE categories SET group_id = 'group_' || user_id || '_expense' WHERE kind = 'expense' AND parent_id IS NULL;
UPDATE categories SET group_id = (
  SELECT parent.group_id FROM categories parent WHERE parent.id = categories.parent_id AND parent.user_id = categories.user_id
) WHERE parent_id IS NOT NULL;
UPDATE categories SET tip_expected = 1
WHERE lower(name) LIKE '%餐饮%' OR lower(name) LIKE '%餐厅%' OR lower(name) LIKE '%外卖%'
   OR lower(name_en) LIKE '%dining%' OR lower(name_en) LIKE '%restaurant%' OR lower(name_en) LIKE '%food service%';

CREATE TABLE account_identifiers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('physical', 'virtual', 'apple_pay', 'google_pay', 'other')),
  brand TEXT,
  last4 TEXT NOT NULL CHECK (length(last4) BETWEEN 1 AND 4 AND last4 NOT GLOB '*[^0-9]*'),
  label TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_account_identifiers_user_last4 ON account_identifiers (user_id, last4);
CREATE UNIQUE INDEX idx_account_identifier_unique ON account_identifiers (user_id, account_id, kind, last4);

CREATE TABLE reward_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  reward_type TEXT NOT NULL CHECK (reward_type IN ('points', 'miles', 'cash')),
  unit_name TEXT NOT NULL,
  initial_units REAL NOT NULL DEFAULT 0,
  notes TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_reward_accounts_user ON reward_accounts (user_id, archived, name);

CREATE TABLE card_reward_settings (
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  reward_type TEXT NOT NULL CHECK (reward_type IN ('none', 'cashback', 'points')),
  cashback_bps INTEGER,
  points_per_currency REAL,
  reward_account_id TEXT,
  settlement_frequency TEXT NOT NULL DEFAULT 'statement' CHECK (settlement_frequency IN ('statement', 'monthly', 'threshold', 'manual')),
  settlement_threshold_cents INTEGER,
  cash_destination TEXT NOT NULL DEFAULT 'statement_credit' CHECK (cash_destination IN ('statement_credit', 'account', 'manual')),
  destination_account_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, account_id)
);
CREATE INDEX idx_card_rewards_account ON card_reward_settings (user_id, reward_account_id);

CREATE TABLE reward_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  reward_account_id TEXT,
  card_account_id TEXT,
  transaction_id TEXT,
  reward_type TEXT NOT NULL CHECK (reward_type IN ('points', 'miles', 'cashback')),
  event_type TEXT NOT NULL CHECK (event_type IN ('earned', 'redeemed', 'adjustment', 'settlement')),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('estimated', 'posted')),
  units REAL,
  amount_cents INTEGER,
  unit_name TEXT,
  note TEXT,
  idempotency_key TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_reward_events_user_date ON reward_events (user_id, occurred_at);
CREATE INDEX idx_reward_events_account ON reward_events (user_id, reward_account_id, status);
CREATE UNIQUE INDEX idx_reward_events_user_idem ON reward_events (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
