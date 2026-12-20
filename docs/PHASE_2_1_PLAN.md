# JotLedger Phase 2.1 实施蓝图（账户深度管理 + 多币种与换汇）

> **定位**：面向下一位接手编码模型的「零探索、一次性落地」执行规范。所有表结构、余额符号规则、接口契约、定时任务幂等键、备份兼容与前端 DOM 改动均已对齐当前代码库（基线：`ed6805f` + 本地 Phase 1.5 未提交改动）。
>
> **严守红线**：
> 1. **增量迁移**：仅新增 `migrations/0003_accounts_fx_interest.sql`，严禁修改 `0001_init.sql` 或 `0002_user_ai_settings.sql`。
> 2. **金额整数分**：所有金额继续使用整数 `*_cents`；仅 `exchange_rate` 与 `annual_interest_rate` 允许 `REAL`。
> 3. **全表多租户隔离**：所有业务查询/更新/删除/JOIN 必须携带 `WHERE user_id = ?`。
> 4. **AI 永不阻塞记账**：汇率接口失败、AI 失败或额度耗尽时必须可降级保存。
> 5. **前端零 `innerHTML`**：所有动态内容仅用 `h()` / `textContent` DOM API 渲染；改完静态文件必须递增 `public/sw.js` 缓存版本号至 `jotledger-shell-v3`。
> 6. **脱敏红线**：仓库内零个人邮箱、域名、真实 ID、密钥或本机绝对路径；除非用户明确指示，不执行 `git commit` / `git push`。

---

## 1. 余额符号不变量（已基于 `src/routes/transactions.js` 实码核验）

当前实现（`src/routes/transactions.js` `balanceDelta` 与 `public/app.js` 账户表单）对**所有账户类型（含 `credit` 信用卡与非信用账户）采用统一的「净余额（Signed Net Balance）」约定**：

- **非信用账户**（`cash` / `checking` / `savings` / `debit` / `ewallet` / `investment` / `other`）：
  - 正数 = 持有资金（如 `500000` = $5,000.00）；负数 = 透支。
- **信用卡账户**（`type = 'credit'`）：
  - **负数 = 当前欠款**（如 `-12550` = 欠款 $125.50）；`0` = 已还清；正数 = 溢缴款/贷方余额。
  - **派生指标公式**：
    - `debt_cents = Math.max(0, -account.balance_cents)`
    - `overpayment_cents = Math.max(0, account.balance_cents)`
    - `available_credit_cents = account.credit_limit_cents != null ? account.credit_limit_cents + account.balance_cents : null`
    - `utilization_pct = account.credit_limit_cents > 0 ? Math.round((debt_cents / account.credit_limit_cents) * 1000) / 10 : null`

### 1.1 三类交易的原子余额变更表（`status = 'confirmed'` 时生效；`status = 'pending'` 一律不改余额）

| 交易类型 (`kind`) | 转出/主账户 (`account_id`) | 转入账户 (`to_account_id`) | 典型场景示例 |
| :--- | :--- | :--- | :--- |
| `expense` | `-amount_cents`（消费币种） | 无 | 信用卡消费 $100：`0 -> -10000`（欠款 $100）；储蓄卡消费 $100：`50000 -> 40000` |
| `income` | `+amount_cents`（入账币种） | 无 | 信用卡退款 $20：`-10000 -> -8000`；储蓄账户结息 $15：`50000 -> 51500` |
| `transfer` | `-amount_cents`（`currency`） | `+(to_amount_cents ?? amount_cents)`（`to_currency ?? currency`） | 储蓄卡还信用卡 $100：储蓄 `50000 -> 40000`，信用卡 `-10000 -> 0`（**无需按账户类型反转符号**） |

### 1.2 单币种账户 vs 多币种账户（`is_multicurrency`）落账规则

抽离统一辅助函数 `buildBalanceStmts(env, user, tx, direction)`（`direction = +1` 应用，`-1` 回滚，返回 SQL 语句数组，供 `createTransaction`、`updateTransaction`、`deleteTransaction` 在同一个 `env.DB.batch` 中原子执行）：

1. **单腿变更（`applyLeg(account, deltaCents, txCurrency, baseDeltaCents)`）**：
   - 若 `account.is_multicurrency === 1`：
     - 原子 UPSERT `account_balances (account_id, user_id, currency, balance_cents, updated_at)`：
       `ON CONFLICT (account_id, currency) DO UPDATE SET balance_cents = balance_cents + excluded.balance_cents, updated_at = excluded.updated_at WHERE account_balances.user_id = excluded.user_id`
     - 若 `txCurrency === account.currency`（命中主币种），**同步**执行 `UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND user_id = ?`，保持 `accounts.balance_cents` 作为主币种镜像。
   - 若 `account.is_multicurrency === 0`（单币种账户）：
     - 若 `account.currency === txCurrency`：`accounts.balance_cents += deltaCents`。
     - 否则若 `account.currency === user.default_currency`：`accounts.balance_cents += baseDeltaCents`。
     - 否则（第三方外币刷到单币种非默认币种账户）：若有传入 `account_delta_cents` 或可经 `src/fx.js` 折算则折算记入，否则返回 `notices` 提示余额未自动折算（避免静默丢失）。
2. **双腿变更（`kind === 'transfer'`）**：
   - 校验：`account_id` 与 `to_account_id` 均非空且归属当前 `user.id`。
   - **同账户换汇特例**：仅当 `fromAcc.id === toAcc.id` 且 `fromAcc.is_multicurrency === 1` 且 `to_currency !== currency` 时允许自转（实现多币种账户内部 CAD -> USD 换汇）；否则禁止 `account_id === to_account_id`（返回 `400`）。
   - `to_currency` 默认取 `toAcc.is_multicurrency ? (body.to_currency || currency) : toAcc.currency`。
   - `to_amount_cents`：同币种默认等于 `amount_cents`；跨币种时优先取显式 `to_amount` / `to_amount_cents`，否则按 `Math.round(amount_cents * pairRate)` 计算。
   - 扣减腿：`applyLeg(fromAcc, -direction * amount_cents, currency, -direction * base_amount_cents)`。
   - 入账腿：`applyLeg(toAcc, +direction * to_amount_cents, to_currency, +direction * base_amount_cents)`。
3. **月度汇总排除转账**：
   - `GET /api/summary` 所有聚合查询（`totals`、`by_category`、`by_account`、`daily`、`budgets`）**必须排除 `kind = 'transfer'`**（`AND kind IN ('expense', 'income')`），防止信用卡还款与内部转账虚增月度支出/收入。可选附加返回 `transfer_count` 与 `transfer_cents`。

---

## 2. 数据库增量迁移：`migrations/0003_accounts_fx_interest.sql`

> SQLite / D1 规范：`ALTER TABLE ... ADD COLUMN` 一次加一列且不支持 `IF NOT EXISTS`；带 `NOT NULL` 的新列必须指定 `DEFAULT`；由 D1 `d1_migrations` 保证单次执行。

```sql
-- JotLedger 0003: Deep account management (card brand, credit autopay, savings interest),
-- transfers, multi-currency sub-balances, custom currency symbol map, and FX rate cache.
-- ADDITIVE ONLY: never modifies 0001_init.sql or 0002_user_ai_settings.sql.

-- 1. accounts extensions
ALTER TABLE accounts ADD COLUMN card_brand TEXT;
ALTER TABLE accounts ADD COLUMN is_multicurrency INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN low_balance_alert_cents INTEGER;

-- Credit card repayment & autopay
ALTER TABLE accounts ADD COLUMN payment_due_day INTEGER;
ALTER TABLE accounts ADD COLUMN autopay_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN autopay_mode TEXT NOT NULL DEFAULT 'full'; -- 'full' | 'fixed'
ALTER TABLE accounts ADD COLUMN autopay_fixed_cents INTEGER;
ALTER TABLE accounts ADD COLUMN autopay_source_account_id TEXT;
ALTER TABLE accounts ADD COLUMN last_autopay_month TEXT;                   -- 'YYYY-MM'

-- Savings / wallet interest
ALTER TABLE accounts ADD COLUMN interest_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN annual_interest_rate REAL;                 -- percentage, e.g. 4.25 = 4.25%
ALTER TABLE accounts ADD COLUMN interest_compounding TEXT NOT NULL DEFAULT 'monthly'; -- 'daily' | 'monthly' | 'yearly'
ALTER TABLE accounts ADD COLUMN interest_payout_day INTEGER;               -- 1..31 (clamped to month end; NULL = month end)
ALTER TABLE accounts ADD COLUMN last_interest_month TEXT;                  -- 'YYYY-MM'

-- 2. transactions extensions (transfers & FX provenance)
ALTER TABLE transactions ADD COLUMN to_account_id TEXT;
ALTER TABLE transactions ADD COLUMN to_amount_cents INTEGER;
ALTER TABLE transactions ADD COLUMN to_currency TEXT;
ALTER TABLE transactions ADD COLUMN fx_source TEXT;                        -- 'manual' | 'receipt' | 'auto' | NULL

CREATE INDEX IF NOT EXISTS idx_tx_user_to_account ON transactions (user_id, to_account_id);

-- 3. Multi-currency account sub-balances
CREATE TABLE IF NOT EXISTS account_balances (
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, currency)
);
CREATE INDEX IF NOT EXISTS idx_account_balances_user ON account_balances (user_id, account_id);

-- 4. Per-user currency & symbol mapping settings
CREATE TABLE IF NOT EXISTS user_currency_settings (
  user_id TEXT PRIMARY KEY,
  default_currency TEXT NOT NULL DEFAULT 'CAD',
  symbol_map_json TEXT NOT NULL DEFAULT '{}',      -- e.g. {"$":"CAD","¥":"CNY","A$":"AUD"}
  manual_rates_json TEXT NOT NULL DEFAULT '{}',    -- optional per-user overrides e.g. {"USD:CAD":1.38}
  auto_fx_enabled INTEGER NOT NULL DEFAULT 1,
  fx_provider TEXT NOT NULL DEFAULT 'frankfurter', -- 'frankfurter' | 'open_er'
  updated_at TEXT NOT NULL
);

-- 5. Shared 24h market FX rate cache (public market data, non-PII)
CREATE TABLE IF NOT EXISTS fx_rates (
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate REAL NOT NULL,
  rate_date TEXT NOT NULL,                         -- 'YYYY-MM-DD'
  source TEXT NOT NULL DEFAULT 'frankfurter',
  fetched_at TEXT NOT NULL,                        -- UTC ISO
  PRIMARY KEY (base_currency, quote_currency)
);
```

---

## 3. 模块与 API 契约

### 3.1 `src/fx.js`（新增：币种符号映射 + 24h 汇率缓存 + 换汇服务）

#### 默认符号映射（`DEFAULT_SYMBOL_MAP`）
```js
export const DEFAULT_SYMBOL_MAP = {
  '$': null,     // null => 跟随用户 default_currency（如 CAD / USD / AUD）
  'C$': 'CAD',
  'CA$': 'CAD',
  'US$': 'USD',
  'A$': 'AUD',
  'AU$': 'AUD',
  'HK$': 'HKD',
  '¥': 'CNY',
  '￥': 'CNY',
  'CN¥': 'CNY',
  'JP¥': 'JPY',
  '£': 'GBP',
  '€': 'EUR',
};
```
- `loadCurrencySettings(env, user)`：查询 `user_currency_settings WHERE user_id = ?`，无记录时以 `user.default_currency` 与 `DEFAULT_SYMBOL_MAP` 合并返回规范化配置：
  `{ default_currency, symbol_map, manual_rates, auto_fx_enabled, fx_provider, updated_at }`。
  其中 `symbol_map['$']` 若为 `null` 则解析为 `default_currency`；允许用户将其改为 `CAD` / `USD` / `AUD` / 任意 3 位 ISO 码，同理可改 `¥` 为 `CNY` 或 `JPY`。
- `resolveSymbolCurrency(symbol, symbolMap, defaultCurrency)`：供 `src/ai.js`（`ruleBasedParse` + `systemPrompt`）复用。

#### 24h D1 汇率缓存与拉取策略（`getRate(env, user, from, to, { forceRefresh = false } = {})`）
返回 `{ rate, source, rate_date, stale }`：
1. **同币种**：`from === to` -> `{ rate: 1.0, source: 'same', rate_date: utcToday(), stale: false }`。
2. **用户手动覆盖（严格按 `user_id` 隔离）**：查 `manual_rates['FROM:TO']`（或反向 `1 / manual_rates['TO:FROM']`），命中返回 `{ rate, source: 'manual_override', rate_date: null, stale: false }`。
3. **24h D1 缓存**：若 `!forceRefresh`，查 `fx_rates` 中 `fetched_at >= now - 24h` 的 `(from, to)`；若无则查反向 `(to, from)` 取倒数；仍无则尝试经 `USD` 或 `EUR` 交叉计算。
4. **公开免费 API 拉取（超时 5000ms，无 API Key）**：
   - 主源（ECB）：`https://api.frankfurter.dev/v1/latest?base=${from}`（返回 `{ date, rates }`）。
   - 备源（覆盖币种更全，含 TWD/HKD/CNY 等）：`https://open.er-api.com/v6/latest/${from}`（返回 `{ time_last_update_utc, rates }`）。
   - 拉取成功后将所有 3 位合法币种的 `(from, quote, rate, rate_date, source, fetched_at)` 批量 `INSERT ... ON CONFLICT DO UPDATE` 写入 `fx_rates`。
5. **过期缓存兜底**：若公网拉取失败但 D1 存在过期记录，返回该旧汇率并标记 `stale: true`。
6. **最终兜底**：返回 `{ rate: 1.0, source: 'fallback', rate_date: null, stale: true }`（绝不抛出异常阻塞记账）。

#### 路由契约（可在 `src/routes/settings.js` 或新建 `src/routes/fx.js` 并注册至 `src/worker.js`）
- `GET /api/settings/currency`（拒绝 `ctx.via === 'token'`，返回 403）：返回当前用户币种与符号映射配置及可用预设列表。
- `PUT /api/settings/currency`（拒绝 `ctx.via === 'token'`，返回 403）：
  - 字段校验：`default_currency`（3 位 ISO，更新时在同一个 `DB.batch` 同步更新 `users.default_currency`）、`symbol_map`（对象，键长 1..6，值为 3 位 ISO 码）、`manual_rates`（对象，键匹配 `/^[A-Z]{3}:[A-Z]{3}$/`，值为正有限数）、`auto_fx_enabled`（boolean）、`fx_provider`（`'frankfurter' | 'open_er'`）。
- `GET /api/fx/rates?base=CAD&symbols=USD,CNY,EUR`（允许会话与 Token）：返回各币种对 `base` 的汇率、日期与来源。
- `POST /api/fx/refresh`（拒绝 `ctx.via === 'token'`，返回 403）：支持 `{ base }`，强制拉取最新汇率并写入 `fx_rates` 返回结果。

---

### 3.2 `src/ai.js` 与 `src/routes/ingest.js`（卡品牌识别 + 票面换汇 + 汇率优先级）

#### `src/ai.js` 变更
1. **`RESPONSE_SCHEMA` 新增字段**（均设 `nullable: true`）：
   - `card_brand`: `STR`（如 `Visa` / `Mastercard` / `Amex` / `UnionPay` / `Discover` / `JCB` / `Interac`）
   - `card_last4`: `STR`（4 位数字）
   - `settled_amount`: `NUM`（发票/小票/信用卡刷卡单上显示的结算币种最终入账金额，如原币 USD 10.00，结算 CAD 13.85）
   - `settled_currency`: `STR`（3 位 ISO 码，如 `CAD`）
   - `receipt_exchange_rate`: `NUM`（票面明确标明的汇率，如 `1.3850`）
2. **`systemPrompt(ctx)` 增强**：
   - 注入用户的 `symbol_map` 规则（例如：`Currency symbols: "$" means CAD, "¥" means CNY, "A$" means AUD, "US$" means USD.`）。
   - 要求提取 `card_brand`、`card_last4`（同时保留 `account_hint` 兼容），以及若小票/账单同时印有外币原价与结算币种金额/汇率，分别填入 `amount`/`currency` 与 `settled_amount`/`settled_currency`/`receipt_exchange_rate`。
3. **`normalizeParsed` 与 `ruleBasedParse` 增强**：
   - `normalizeParsed` 产出 `card_brand`（归一化小写）、`card_last4`（仅 4 位数字）、`settled_amount_cents`、`settled_currency`、`receipt_exchange_rate`（正有限数）。
   - `ruleBasedParse` 接收 `symbolMap`：优先按最长前缀匹配用户符号表（`US$`/`CA$`/`A$`/`HK$`/`CN¥` 先于 `$`/`¥`），并同时抽取 `card_brand` 与 `card_last4`。

#### `src/routes/ingest.js` 变更
1. **账户匹配打分算法（`matchAccount`）**：
   - 定义品牌别名映射表：`BRAND_ALIASES`（`american express`/`ae` -> `amex`，`mc`/`master`/`万事达` -> `mastercard`，`银联` -> `unionpay`，`维萨` -> `visa` 等）。
   - 从 `f.card`、`P.card_brand`、`P.card_last4`、`P.account_hint` 综合提取 `{ brand, last4, hint }`。
   - 评分顺序（仅在 `archived = 0` 中匹配，取最高分；同分优先 `is_default = 1`）：
     1. `last4` 精确匹配 **且** `brand` 匹配（`100` 分）
     2. `last4` 精确匹配（`80` 分）
     3. `account.name` 精确匹配 `hint`（`60` 分）
     4. `account.name` 或 `institution` 模糊包含 `hint`（`40` 分）
     5. `brand` 匹配 `account.card_brand` 或 `account.name`（`25` 分，仅当命中唯一账户或默认账户）
     6. 兜底：`is_default = 1` 账户 -> `accounts[0]` -> `null`。
2. **汇率解析优先级（严格：`manual > receipt > auto > 1.0`）**：
   - 先严格校验调用方 `f.exchange_rate`：若传入非空但不是正有限数，返回 `400 exchange_rate must be a positive number`（同时修复 Phase 1.5 审计发现的静默吞错问题）。
   - 若 `currency === user.default_currency`：`exchange_rate = 1.0`，`fx_source = null`。
   - 否则按以下优先级确定 `{ exchange_rate, fx_source, override_base_amount_cents }`：
     1. **`manual`**：调用方显式传 `f.exchange_rate > 0`。
     2. **`receipt`**：
        - 若 `P.settled_currency === user.default_currency && P.settled_amount_cents > 0 && amount > 0`：`exchange_rate = P.settled_amount_cents / amount`，并保留精确 `base_amount_cents = P.settled_amount_cents`，`fx_source = 'receipt'`。
        - 否则若 `P.receipt_exchange_rate > 0`：`exchange_rate = P.receipt_exchange_rate`，`fx_source = 'receipt'`。
     3. **`auto`**：若 `currencySettings.auto_fx_enabled` 为真，调用 `getRate(env, user, currency, user.default_currency)`；若 `source !== 'fallback'`，则采用该汇率并设 `fx_source = 'auto'`（若 `stale` 则附加 `notices` 提醒）。
     4. **`1.0` 兜底**：上述均不可用时 `exchange_rate = 1.0`，`fx_source = null`，并在 `notices` 提示用户手动修正。

---

### 3.3 `src/routes/accounts.js`（信用卡/储蓄分组、监控指标、一键还款与结息）

#### CRUD 扩展（`POST /api/accounts`、`PUT/PATCH /api/accounts/:id`）
- 校验新增字段：
  - `card_brand`：`str(b.card_brand, 30)?.toLowerCase()`
  - `is_multicurrency`：`boolInt`
  - `low_balance_alert` / `low_balance_alert_cents`：`pickCents`（允许 `null` 或非负整数）
  - `payment_due_day` / `interest_payout_day`：`optInt(..., 1, 31)`
  - `autopay_enabled`：`boolInt`（仅 `type === 'credit'` 允许为 1）
  - `autopay_mode`：`'full' | 'fixed'`
  - `autopay_fixed` / `autopay_fixed_cents`：`pickCents`（`autopay_mode === 'fixed'` 且启用时须 `> 0`）
  - `autopay_source_account_id`：若非空，须查询确认属于当前 `user.id`、非自身、且 `type !== 'credit'`（否则 400）
  - `interest_enabled`：`boolInt`（仅 `type !== 'credit'` 允许为 1）
  - `annual_interest_rate`：若非空须为有限数且 `0 <= r <= 100`
  - `interest_compounding`：`'daily' | 'monthly' | 'yearly'`
- **多币种初始化**：当创建或更新为 `is_multicurrency = 1` 时，自动将 `(account.id, user.id, account.currency, account.balance_cents)` `INSERT OR IGNORE` 到 `account_balances`。
- **删除清理（修复审计问题）**：`DELETE /api/accounts/:id` 须检查 `SELECT COUNT(*) AS n FROM transactions WHERE (account_id = ? OR to_account_id = ?) AND user_id = ?`；若有交易则归档（并清空依赖它的信用卡自动还款绑定或标警）；若无交易则在同一 `DB.batch` 中清理 `account_balances`、`recurring_rules.account_id`、其他信用卡指向它的 `autopay_source_account_id`（同时置 `autopay_enabled = 0`）再删除账户。

#### 列表增强（`GET /api/accounts` 与 `GET /api/accounts/:id`）
除原表字段外，附带计算字段：
- `balances`：若 `is_multicurrency = 1`，附带该账户在 `account_balances` 中的所有币种列表。
- **信用卡监控字段**（`type === 'credit'`）：
  - `debt_cents`、`available_credit_cents`、`utilization_pct`、`next_due_date`、`days_until_due`
  - `alerts` 数组（如 `utilization_pct >= 80` -> `'high_utilization'`；`debt_cents > 0 && days_until_due <= 3` -> `'due_soon'`）。
- **储蓄/钱包监控与计息预测**（`type !== 'credit'`）：
  - `low_balance_alert`（布尔：`low_balance_alert_cents != null && balance_cents < low_balance_alert_cents`）
  - 若 `interest_enabled && annual_interest_rate > 0 && balance_cents > 0`（设 `r = annual_interest_rate / 100`）：
    - `estimated_monthly_interest_cents`：
      - `daily`：`Math.round(balance_cents * (Math.pow(1 + r / 365, 30) - 1))`
      - `monthly`：`Math.round(balance_cents * (r / 12))`
      - `yearly`：`Math.round(balance_cents * (r / 12))`（折算月均展示；实际年付在年结日按 `Math.round(balance_cents * r)` 入账）
    - `estimated_yearly_interest_cents`：
      - `daily`：`Math.round(balance_cents * (Math.pow(1 + r / 365, 365) - 1))`
      - `monthly`：`Math.round(balance_cents * (Math.pow(1 + r / 12, 12) - 1))`
      - `yearly`：`Math.round(balance_cents * r)`

#### 新增动作端点
1. `GET /api/accounts/:id/balances` & `PUT /api/accounts/:id/balances`：
   - 校准/新增多币种账户的单个或多个分币种子余额 `{ currency, balance }`（仅允许 `is_multicurrency = 1`；若 `currency === account.currency` 同步更新 `accounts.balance_cents`）。
2. `POST /api/accounts/:id/repay`（信用卡一键还款）：
   - 仅限 `type === 'credit'`。
   - Body：`{ source_account_id?, amount?, amount_cents?, occurred_at?, exchange_rate?, notes? }`。
   - 默认 `source_account_id = card.autopay_source_account_id`，默认 `amount_cents = Math.max(0, -card.balance_cents)`（无欠款或 `<= 0` 返回 400）。
   - 若来源账户币种与信用卡币种不同，自动通过 `src/fx.js`（或显式 `exchange_rate`）计算 `source_amount_cents` 与 `to_amount_cents = repay_cents`。
   - 调用 `createTransaction(env, user, { kind: 'transfer', account_id: source.id, to_account_id: card.id, ... })`。
3. `POST /api/accounts/:id/post-interest`（储蓄/钱包一键结息）：
   - 仅限 `type !== 'credit'`。
   - Body：`{ month?, amount?, amount_cents?, force? }`。默认计算当月利息（`daysInMonth` 实际天数），幂等键 `interest:<account_id>:<YYYY-MM>`（若 `force: true` 则使用独立随机键），调用 `createTransaction(env, user, { kind: 'income', source: 'interest', ... })` 并更新 `last_interest_month`。

---

### 3.4 定时任务自动化（`src/worker.js` `scheduled()`）

在 `scheduled(event, env, ectx)` 中顺序或独立 `Promise.allSettled` 执行以下任务（单任务异常不得阻断其他任务，并输出脱敏统计日志）：

1. **`processDueRecurringRules(env)`**（已有；Phase 2.1 增强：当 `rule.currency !== user.default_currency` 且 `auto_fx_enabled = 1` 时，自动从 `src/fx.js` 获取汇率填充 `exchange_rate` 与 `fx_source = 'auto'`）。
2. **`processDueCreditAutopay(env)`**（新增，可放 `src/routes/accounts.js` 或 `src/cron.js`）：
   - 查询 `accounts WHERE type = 'credit' AND archived = 0 AND autopay_enabled = 1 AND payment_due_day IS NOT NULL AND autopay_source_account_id IS NOT NULL`。
   - 按用户时区计算 `today = todayInTz(user.timezone)`、`ym = today.slice(0, 7)`、`dueDate = clampedDate(y, m, payment_due_day)`。
   - 当 `today >= dueDate && card.last_autopay_month !== ym`：
     - 验证来源账户仍存在、未归档且非信用卡。
     - 计算 `debt = Math.max(0, -card.balance_cents)`；若 `debt <= 0`，直接更新 `last_autopay_month = ym` 跳过。
     - `repayCents = card.autopay_mode === 'fixed' && card.autopay_fixed_cents > 0 ? Math.min(debt, card.autopay_fixed_cents) : debt`。
     - 跨币种时通过 `getRate(env, user, card.currency, source.currency)` 换算来源扣款额。
     - 通过 `createTransaction` 创建 `kind = 'transfer'`，幂等键 **`autopay:<card_id>:<YYYY-MM>`**，`source = 'autopay'`，`occurred_at = `${dueDate}T09:00:00``，`tags = ['autopay']`。
     - 更新 `accounts.last_autopay_month = ym`。
3. **`processDueSavingsInterest(env)`**（新增）：
   - 查询 `accounts WHERE type != 'credit' AND archived = 0 AND interest_enabled = 1 AND annual_interest_rate > 0`。
   - 按用户时区计算 `today`、`ym`、当月天数 `dim = daysInMonth(y, m)`、`payoutDay = Math.min(account.interest_payout_day || dim, dim)`、`payoutDate = clampedDate(y, m, payoutDay)`。
   - 若 `interest_compounding === 'yearly'`，仅在 `m === 12` 且 `today >= payoutDate` 时触发；`daily` / `monthly` 每月在 `today >= payoutDate` 时触发；且要求 `last_interest_month !== ym`。
   - 若 `balance_cents <= 0`，仅标记 `last_interest_month = ym` 跳过。
   - 计算 `interestCents`（`r = annual_interest_rate / 100`）：
     - `daily`：`Math.round(balance_cents * (Math.pow(1 + r / 365, dim) - 1))`
     - `monthly`：`Math.round(balance_cents * (r / 12))`
     - `yearly`：`Math.round(balance_cents * r)`
   - 若 `interestCents > 0`，通过 `createTransaction` 创建 `kind = 'income'`，幂等键 **`interest:<account_id>:<YYYY-MM>`**，`source = 'interest'`，`occurred_at = `${payoutDate}T09:00:00``，`tags = ['interest']`，分类自动匹配用户「投资收益」或「其他收入」。
   - 更新 `accounts.last_interest_month = ym`。

---

### 3.5 备份导出/导入扩展（`src/routes/settings.js`）

1. **`LEDGER_TABLES` 更新**：
   - `accounts.cols` 追加 14 个新列（并为每个 `NOT NULL DEFAULT` 列配置 `defaults` 映射，确保导入旧版 `jotledger-db-v1` 备份时不因缺失字段写入 `NULL` 而触发约束错误！）。
   - `transactions.cols` 追加 `to_account_id`、`to_amount_cents`、`to_currency`、`fx_source`。
   - 新增两张表：
     - `account_balances`（`pk: ['account_id', 'currency']`）
     - `user_currency_settings`（`pk: ['user_id']`）
   - `fx_rates` 为公共缓存，不纳入个人账本导出。
2. **`transactions` 导入冲突安全**（顺带修复 Phase 1.5 审计发现）：
   - `importLedger` 导入 `transactions` 前或失败回退时，妥善处理 `(user_id, idempotency_key)` 唯一索引冲突（例如在插入前检查同 `idempotency_key` 不同 `id` 的记录，避免整批中断）。
3. **保险库 (`jotledger-vault-v1`)**：
   - 导出 `data.currency_settings`（不含密钥，方便跨部署完整恢复币种符号映射与手动汇率）；导入时一并恢复。

---

### 3.6 前端 iOS PWA 改动（`public/app.js`、`public/styles.css`、`public/sw.js`）

> 严格只用 DOM API (`h()`, `textContent`)，**零 `innerHTML`**；`public/sw.js` 的 `CACHE` 必须递增为 `'jotledger-shell-v3'`。

1. **账户 Tab（`viewAccounts`）**：
   - 拆分为两个清晰分区：
     - **信用卡**：展示卡品牌徽标 + 尾号、欠款/可用额度、使用率进度条（>=80% 警示色）、账单日/还款日与倒计时、自动还款状态标签、快捷按钮「立即还款」。
     - **储蓄卡 / 钱包 / 现金**：展示余额、低余额预警标签、多币种账户子余额胶囊（点击可校准）、年化利率与预计月息/年息、快捷按钮「结息」。
   - 顶部增加操作入口「⇄ 转账 / 换汇」打开转账抽屉（支持任意两账户间转账、信用卡还款、多币种账户内部/跨币种换汇，自动拉取 `/api/fx/rates` 预填汇率与目标金额）。
   - 账户新增/编辑抽屉按 `type` 动态切换显隐：
     - 通用：名称、类型、卡品牌、币种、是否多币种账户、银行/机构、后四位、当前余额、默认账户、低余额预警。
     - `credit` 专属：信用额度、账单日、还款日、自动还款开关、还款模式（全额/固定金额）、关联扣款来源账户。
     - 非 `credit` 专属：开启自动计息、年化利率（%）、计息方式（日复利/月付/年付）、付息日。
2. **记一笔 & 账单 Tab**：
   - 手动模式与编辑抽屉支持 `kind = 'transfer'`（选择转出/转入账户、目标币种与目标金额，自动带出汇率）。
   - `txRow` 支持 `transfer` 样式（`⇄` 图标、中性色金额、跨币种展示 `140.00 CAD -> 100.00 USD`），以及显示 `fx_source` 微标（`票面汇率` / `自动汇率` / `手动汇率`）。
3. **设置 Tab（`viewSettings`）**：
   - 新增卡片 **「多币种与符号映射」**：
     - 默认本位币选择（CAD / USD / AUD / CNY / EUR / GBP / HKD / JPY 等）。
     - 常用符号映射编辑（`$` 默认可选 CAD / USD / AUD / HKD，`¥` 可选 CNY / JPY，以及 `C$`、`US$`、`A$`、`HK$`、`£`、`€`）。
     - 自动拉取汇率开关、自定义手动覆盖汇率（如 `USD:CAD = 1.38`）与「刷新今日汇率」按钮。

---

## 4. 顺带合入的 Phase 1.5 审计高优修复（建议随 Phase 2.1 一并修复）

1. **`.github/workflows/deploy.yml` 管道 `SIGPIPE` Bug**：将 `yes | npx --yes wrangler@4 d1 migrations apply ...` 改为 `CI=true npx --yes wrangler@4 d1 migrations apply jotledger_d1 --remote --config wrangler.ci.toml`（或在非交互下用 `printf 'y\n'` 替代 `yes`），避免 GitHub Actions 默认 `bash -eo pipefail` 因 `yes` 收到 SIGPIPE 返回 `141` 导致部署失败；同时规范化 `CUSTOM_DOMAIN`（剥离意外的 `https://` 与尾部斜杠），并确保 `replaceOrAppendVar` 显式定位 `[vars]` 段。
2. **`src/auth.js` Token 权限收口**：在 `GET /api/tokens` 与 `DELETE /api/tokens/:id` 同样拒绝 `ctx.via === 'token'`（返回 `403`），与 `POST /api/tokens` 和 `src/routes/settings.js` 保持一致的最小权限边界。
3. **`src/routes/ingest.js` 汇率输入校验**：传入非法 `exchange_rate`（非数字或 `<= 0`）时返回 `400`，不再静默降级为 `1.0`。
4. **`src/routes/settings.js` 备份导入兼容性**：为 `LEDGER_TABLES` 中所有 `NOT NULL DEFAULT` 列配置缺省值，并优雅处理 `transactions` 的 `(user_id, idempotency_key)` 冲突。

---

## 5. 执行顺序与最终校验清单

### 推荐编码顺序（单轮完成）
1. `migrations/0003_accounts_fx_interest.sql`
2. `src/fx.js`
3. `src/routes/transactions.js`（`transfer` + 多币种 `buildBalanceStmts` + `summary()` 排除 `transfer`）
4. `src/routes/accounts.js`（扩展 CRUD + 监控/计息计算 + `/balances` + `/repay` + `/post-interest` + `processDueCreditAutopay` + `processDueSavingsInterest`）
5. `src/ai.js` & `src/routes/ingest.js`（卡品牌/后四位打分 + 符号映射 + 票面换汇 + 汇率优先级）
6. `src/routes/recurring.js` & `src/worker.js`（接入新路由与 Cron 任务）
7. `src/routes/settings.js` & `src/auth.js`（`/api/settings/currency` + `/api/fx/*` + 扩展导出/导入 + Token 权限收口）
8. `public/app.js`、`public/styles.css`、`public/sw.js`（递增至 `jotledger-shell-v3`）
9. `.github/workflows/deploy.yml`（修复 `SIGPIPE` 与 `CUSTOM_DOMAIN` 规范化）

### 必跑校验命令
```bash
# 1. 全量 JS 语法检查
for f in src/*.js src/routes/*.js public/app.js public/sw.js; do node --check "$f"; done

# 2. 本地 D1 迁移（验证 0001 -> 0002 -> 0003 顺序执行无误）
wrangler d1 migrations apply jotledger_d1 --local

# 3. 脱敏配置预检
wrangler deploy --dry-run --config wrangler.toml

# 4. 本地冒烟测试（wrangler dev，注意兼容日期若本地 workerd 较旧可临时加 --compatibility-date 2025-12-01）
#    - 信用卡消费 -> balance_cents 变负；一键还款 -> 储蓄减、信用卡归零；summary 不计入 transfer
#    - 多币种账户分币种记账与跨币种转账
#    - /api/settings/currency 修改 "$" -> "AUD" 后 /api/ingest 规则解析生效
#    - 导出的 jotledger-db-v1 重新导入无报错（并测试旧版缺新字段的 JSON 导入）

# 5. 脱敏扫描（必须 0 命中）
grep -rnE '(@(gmail|outlook|icloud|hotmail|qq|163)\.com|/Users/|/home/|AIza[0-9A-Za-z_-]{20,}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})' \
  src public migrations docs .github AGENTS.md TODO.md README.md README_EN.md wrangler.toml wrangler.toml.example

# 6. 远程生产迁移与部署（需用户确认后执行）
wrangler d1 migrations apply jotledger_d1 --remote --config wrangler.local.toml && wrangler deploy --config wrangler.local.toml
```
