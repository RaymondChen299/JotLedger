# JotLedger (记个账)

> An **iOS-first** personal / multi-user accounting app for Chinese-speaking users, built on **Cloudflare Workers + D1 + R2** with deep **Canada** localization: CAD by default, multi-currency, GST/PST/HST and tip breakdown, Apple Pay auto-logging, iOS Shortcuts, recurring bills, and multimodal Text / Voice / Receipt image / PDF capture via the **Gemini API**. Optional **Microsoft Entra ID SSO** enables multi-user mode.

[中文](README.md) · [Phase 2.1 design notes](docs/PHASE_2_1_PLAN.md)

## Features

| Capability | Notes |
| --- | --- |
| Integer-cent money | Every amount is stored as an **integer in minor units (cents)** — never floats |
| Canadian taxes | Subtotal / GST·PST·HST amount / tax label / tip / discount recorded per transaction; monthly tax and tip totals |
| Multi-currency | Per-transaction currency + exchange rate + converted base amount; CAD by default |
| Multi-currency accounts & transfers | Per-currency sub-balances, cross-account transfers and FX; both sides update atomically and transfers stay out of income/expense totals |
| Reference FX | Frankfurter v2 official reference rates cached for 24 hours, with user overrides and receipt settlement amounts |
| Account management | Card brand / last-4 matching, low-balance alerts, credit utilization, due dates and credit autopay |
| Card rewards | Per-card cashback or points rates, settlement preference and destination; reward accounts stay separate from cash balances and actual issuer activity stays separate from estimates |
| Tips and card aliases | Tip prompts by category; physical, virtual, Apple Pay and Google Pay last-four aliases aid matching without storing full card numbers |
| Category tree | Category group → category → subcategory, with tags for topics that cross categories |
| Savings interest | Daily / monthly / yearly compounding, manual posting and idempotent daily Cron posting |
| Smart capture | Text, voice (`MediaRecorder`), receipt image / PDF → Gemini Structured JSON Output, with automatic account & category matching |
| Rule-based fallback | Without `GEMINI_API_KEY`, or when the daily AI cap is hit, a deterministic parser extracts amount / currency / merchant / date / tax / tip so Shortcuts never break |
| Apple Pay auto-logging | iOS Shortcuts "Transaction" automation → `POST /api/ingest` |
| Idempotency | `idempotency_key` guarantees retried triggers never double-book |
| Recurring bills | Rent / phone / subscriptions posted daily by a Cron Trigger (key `recurring:<rule_id>:<run_date>`) |
| Multi-user auth | Cloudflare Access or Entra SSO; each Shortcut uses its own API token |
| iOS PWA | Add to Home Screen, standalone window, bottom tab bar, safe-area insets, dark/light adaptive |
| CSV export | UTF-8 BOM so Excel opens it correctly; spreadsheet formula injection neutralized |

## Architecture

```mermaid
flowchart LR
  subgraph iPhone
    PWA["PWA (public/)"]
    SC["Shortcuts / Apple Pay"]
  end
  PWA -->|Cookie / Bearer| W
  SC -->|Bearer token| W
  subgraph Cloudflare
    W["Worker (src/worker.js)"]
    D1[("D1: jotledger_d1")]
    R2[("R2: receipt files")]
    CRON["Cron 0 6 * * *"]
  end
  W --> D1
  W --> R2
  CRON -->|"scheduled()"| W
  W -->|generateContent| G["Gemini API"]
  W -. OIDC + PKCE .-> E["Microsoft Entra ID"]
```

### Single-user vs multi-user (Cloudflare Access / Entra SSO)

Every business table carries `user_id`, so both modes share one schema; isolation is enforced by scoping every query.

| `AUTH_MODE` | For | Identity source |
| --- | --- | --- |
| `single` | Local development or an explicitly single-user deployment | Fixed `SINGLE_USER_ID` (default `owner`); the user and starter data are provisioned on first access |
| `access` | Production default, multi-user | Cloudflare Access handles browser SSO. The Worker requires a valid `Cf-Access-Jwt-Assertion` signature, issuer and `ACCESS_AUD`, then isolates data by authenticated email. Disable direct `workers.dev` access |
| `entra` | Family / team multi-user | Microsoft Entra ID OIDC Authorization Code + PKCE (`/api/auth/login` → `/api/auth/callback`), with ID token signature and claims validation before issuing an HMAC-signed HttpOnly session cookie. Browser startup resumes SSO and preserves the current page |

In all modes, **iOS Shortcuts** authenticate with a per-user `Authorization: Bearer <api_token>` (created from that user's web session; only the SHA-256 hash is stored, the plaintext is shown once, revocable any time). Tokens map directly to their owner and do not depend on a browser cookie.

When a web session expires, the page keeps only its same-site path in `sessionStorage` and returns through a top-level same-origin navigation so Access / Entra can resume normally. It never puts credentials in a URL or automatically replays a write request. Network timeouts show a retry state. Shortcuts use only the Bearer API token; a 401 tells the user to create a replacement in the web app and run `config` to update it. An optional Access service token travels only in Shortcut request headers.

Entra app registration: in the Entra admin center create an app → platform **Web** → redirect URI = `ENTRA_REDIRECT_URI` (e.g. `https://<your-domain>/api/auth/callback`) → create a client secret → put tenant ID / client ID / secret into configuration.

## Receipt storage options

| Option | `storage_type` | Pros | Cons | Best for |
| --- | --- | --- | --- | --- |
| **Cloudflare R2** (default) | `r2` | Zero ops; authenticated access; key `<user_id>/<YYYY>/<MM>/<receipt_id>.<ext>`; free tier and no egress fees | Data lives in the cloud; 10 MB per file | Most users |
| **NAS: WebDAV / sFTP** | `webdav` / `nas_sftp` | Photos stay at home — best privacy | Workers cannot reach a LAN; Phase 1 stores a **reference pointer** only (direct upload is on the Phase 2 roadmap) | NAS owners who value privacy |
| **iOS local photo pointer** | `ios_photo_id` | No cloud storage; original stays in Photos; Shortcuts can pass the `PHAsset` identifier | Breaks if the photo is deleted or you change phones; no web preview | "Just leave a breadcrumb" |
| **External URL** | `external_url` | Point at iCloud / Google Photos / any shared link | Links may expire; access control is on you | Existing photo clouds |

With `RECEIPT_STORAGE_MODE=external`, no binary is uploaded: the image can still be sent to Gemini for extraction, but the file is not kept — only the extracted data plus any `receipt_ref_type` / `receipt_ref_value` you pass.

## Layout

```
src/worker.js            router / auth guard / static assets / scheduled()
src/auth.js              single·access·entra auth, API tokens
src/ai.js                Gemini multimodal parsing, daily cap, rule-based fallback
src/fx.js                Symbol mapping, rate cache and FX helpers
src/storage.js           R2 + external refs, GET /api/receipts/:id
src/utils.js             response helpers, money (toCents/fromCents), hashing, starter seed
src/routes/ingest.js     POST /api/ingest (JSON + multipart)
src/routes/transactions.js  transactions CRUD / summary / CSV
src/routes/accounts.js   accounts / categories / budgets
src/routes/recurring.js  recurring rules + processDueRecurringRules()
migrations/0001_init.sql through 0005_reimbursements.sql  additive D1 schema
public/                  iOS PWA (index.html / app.js / styles.css / sw.js / manifest)
```

## Local development

Prerequisites: Node.js 20+ and [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (this project uses `wrangler.toml`, so use the `wrangler` command). `compatibility_date` is `2026-12-18`; if your local Wrangler/workerd is older it will refuse the date — run `npm i -g wrangler@latest` first.

```bash
cp .dev.vars.example .dev.vars          # fill in GEMINI_API_KEY etc.; .dev.vars is git-ignored
wrangler d1 migrations apply jotledger_d1 --local
wrangler dev                            # http://localhost:8787
```

It works fully without `GEMINI_API_KEY` (rule-based parsing). Test the cron: `curl "http://localhost:8787/cdn-cgi/local/scheduled"`.

## Deploy

```bash
# 1. Create resources and put the REAL IDs into wrangler.toml (the repo ships all-zero placeholders — never commit real IDs)
wrangler d1 create jotledger_d1
wrangler r2 bucket create jotledger-receipts

# 2. Migrate the remote DB
wrangler d1 migrations apply jotledger_d1 --remote

# 3. Secrets (never in wrangler.toml)
wrangler secret put GEMINI_API_KEY
wrangler secret put SESSION_SECRET            # entra mode: openssl rand -hex 32
wrangler secret put ENTRA_CLIENT_SECRET       # entra mode

# 4. Ship it
wrangler deploy
```

Production defaults to `access`, which requires `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` and a Cloudflare Access policy on the custom domain. For `entra`, set `AUTH_MODE = "entra"`, add `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_REDIRECT_URI`, and set the `ENTRA_CLIENT_SECRET` and `SESSION_SECRET` secrets. Local development uses `single` from `.dev.vars.example`.

Switching an existing `single` deployment to `access` / `entra` creates a new user identity; the old `owner` ledger is not automatically reassigned. Export a database backup while signed in as the old identity, then sign in with the new identity and import it. Recreate API tokens under the new identity. This project's production setup continues its existing Cloudflare Access user mapping.

GitHub Actions deployment prefers repository **Actions Variables**, then falls back to same-named Secrets. Cloudflare API tokens, Entra client secrets and session secrets are read only from Secrets. The production workflow rejects `AUTH_MODE=single`.

### Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_MODE` | `access` | `access` / `entra`; use `single` only for local development or an explicit single-user deployment |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | — | Both are required to validate Cloudflare Access JWTs |
| `ENTRA_TENANT_ID` / `ENTRA_CLIENT_ID` / `ENTRA_REDIRECT_URI` | — | Entra SSO configuration; the redirect URI must match the app registration |
| `DEFAULT_CURRENCY` / `DEFAULT_TIMEZONE` | `CAD` / `America/Edmonton` | Defaults for new users |
| `DEFAULT_TAX_LABEL` | `GST 5%` | Used when a tax amount has no label |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Model name |
| `AI_DAILY_MAX_REQUESTS` | `50` | Default primary-model quota per reset period for users who have not customised it; when exceeded the user's setting applies (stop, or switch to the backup model), otherwise the rule-based parser is used and `ai_notice` is returned |
| `SETTINGS_ENCRYPTION_KEY` (secret) | — | Key for encrypting per-user Gemini API keys (SHA-256 → AES-256-GCM); falls back to `SESSION_SECRET`, else keys are stored as `plain:`. Changing it requires re-entering saved personal keys |
| `STEPUP_PASSCODE_ENABLED` | `false` | Admin toggle: enable per-user step-up passcode to replace static confirmation phrases (`DELETE_MY_DATA`) on high-risk actions |
| `STEPUP_ENTRA_MFA_ENABLED` | `false` | Admin toggle: enable Microsoft Entra forced SSO re-auth (`prompt=login&max_age=0`, active when `AUTH_MODE=entra`) |
| `STEPUP_ENTRA_REQUIRE_MFA_CLAIM` | `false` | Optional: require an MFA factor in the Entra ID token `amr` claim (`mfa`, `fido`, `otp`, etc.). Note: Entra v2.0 ID tokens omit `amr` by default; configure `amr` as an optional ID token claim in App Registration before enabling |
| `STEPUP_TTL_SECONDS` | `300` | Validity window in seconds (60–1800) for the signed `jgz_stepup` cookie |
| `RECEIPT_STORAGE_MODE` | `r2` | `r2` / `external` |
| `SINGLE_USER_ID` / `SINGLE_USER_EMAIL` | `owner` / empty | Used only in `single` mode |

## AI settings & backups (Settings tab)

- **Key rotation**: each user can save their own Gemini API key (AES-256-GCM at rest, only a masked hint like `AIza...x9Qf` is ever shown), rotate/clear it and test connectivity (consumes no quota). Without one, the server `GEMINI_API_KEY` is used.
- **Models & quota**: primary/backup model (presets + custom), primary and backup quota, over-limit behaviour (`stop` or `fallback_model`), reset schedule (daily/weekly/monthly + hour + weekday/day + IANA timezone). Usage is persisted in D1 `ai_usage_periods` (survives deployments) with the last periods kept as history.
- **Database backup (no secrets)**: `GET /api/export/database` → `jotledger-db-v1`; `POST /api/import/database` upserts strictly scoped to the caller's `user_id` (never deletes). Receipt image files live in R2 and are not included.
- **Excel transaction import**: the Settings tab accepts `.xlsx` files with `收支账单` (date, time, type, amount, category, tags, account and notes) and `内部转账` (source and destination account) sheets. The workbook is parsed in the browser; only normalized transactions are sent after confirmation. The preview lets users map accounts / categories and fill in missing currency or cross-currency destination amounts, and can look up reference FX rates. Stable idempotency keys skip rows already imported from the same file on retry. Book names, split details and per-row budget exclusions are called out because the ledger cannot preserve them as-is.
- **Missing accounts**: the Excel mapping dropdown can create an account and expand fields for type, currency, institution, card brand / last four, credit limit and due date. Opening balance defaults to zero and should represent the balance before the imported date range.
- **Personal vault**: account definitions, card aliases, reward accounts, card reward settings and category structure are included even when the full ledger option is off. The full ledger option adds transactions, balances and reward events; importing definitions alone does not overwrite a current account balance.
- **Personal vault**: `POST /api/export/personal-vault` (`{passphrase?, include_ledger?}`) contains profile, AI settings with the decrypted key, and token metadata; with a passphrase it is PBKDF2-SHA256 (310k) + AES-256-GCM encrypted, otherwise plaintext. `POST /api/import/personal-vault` restores it (key re-encrypted at rest; wrong passphrase → 400).
- Database backups include multi-currency balances and currency settings. Cross-user R2 receipt pointers and transaction idempotency conflicts are reported as skipped during import.
- Settings and backup endpoints reject Bearer API tokens (403); read-only `/api/fx/rates` is available to tokens.

## Accounts, currencies and FX

- **Accounts**: configure card brand, last four digits, credit limit, due date, low-balance threshold, multi-currency balances, autopay source and annual savings rate. The Accounts tab supports balance calibration, transfers / FX, immediate card repayment and interest posting.
- **Rewards**: cards can use no rewards, cashback or points, with an earn rate, settlement preference and destination. Purchase estimates never settle automatically. Issuer statement activity is recorded separately; an ambiguous program is left for manual matching. `reward_credit` reduces card debt without counting as income; a payout to a deposit account is recorded as income.
- **Card identifiers**: the primary card and physical / virtual / Apple Pay / Google Pay last-four aliases can identify one account. Only a unique match is automatic; ambiguous matches are shown for confirmation.
- **Categories and tips**: use up to three levels, group → category → subcategory. Keep tags for topics that cross categories. Receipt recognition prompts for a missing tip for dining or flagged categories, then asks whether the current receipt total already includes it. A POS tip can be added to the posted amount when needed; an already included tip is stored only as a breakdown to prevent double counting. Shortcuts notify the user to finish this check on the web.
- **Transfers**: `POST /api/transactions` with `kind: "transfer"`, `account_id`, `to_account_id`, `amount`, and `currency`. Optional `to_amount` and `to_currency` record the actual amount received in a cross-currency transfer. Both balances update in one database batch; transfers are excluded from monthly income and expense totals.
- **Autopay / interest**: the daily Cron uses stable idempotency keys `autopay:<card_id>:<YYYY-MM>` and `interest:<account_id>:<YYYY-MM>`. Account balances use one sign convention: positive is net assets; credit card debt is negative.
- **Default currency**: it cannot change after transactions exist because historical `base_amount_cents` use the original base currency. New users may change it before their first transaction.
- **FX**: `GET /api/settings/currency` and `PUT /api/settings/currency` manage symbol mappings, manual rates and auto-FX; `GET /api/fx/rates?base=CAD&symbols=USD,EUR` returns reference rates, and `POST /api/fx/refresh` refreshes them. Reference rates can differ from a card issuer's settlement rate. Ingestion uses an explicit rate first, then receipt settlement data, then a cached reference rate, and falls back to 1.0 with a notice.

## iOS Shortcuts

A `.shortcut` downloaded from GitHub may not be recognized as an install link by the iPhone Files app. The recommended path is to import it in the Mac Shortcuts app (double-click or drag it into the app), then enable Shortcuts iCloud Sync on both devices. You can also import it on Mac, copy its iCloud link, and open that link in iPhone Safari to add it. See [shortcuts/README.md](shortcuts/README.md) for the full steps, local signing fallback, and Apple Pay automation setup.

First create a token in the app: **Settings → iOS Shortcut API Token** (shown once). All three shortcuts share:

- **URL**: `https://<your-domain>/api/ingest`　**Method**: `POST`
- **Header**: `Authorization: Bearer <token>`

### 1. Apple Pay auto-logging

1. Shortcuts app → **Automation** → new Personal Automation → **Transaction** (Wallet) → pick the cards → **Run Immediately**.
2. Action: **Get Contents of URL**, method `POST`, request body `JSON`:

   | Key | Value |
   | --- | --- |
   | `merchant` | Shortcut Input → Merchant |
   | `amount` | Shortcut Input → Amount |
   | `card` | Shortcut Input → Card or Pass (matched against your accounts by name / last 4) |
   | `source` | `apple_pay` |
   | `occurred_at` | Current Date (ISO 8601) |
   | `idempotency_key` | `apple_pay-` + current date + merchant + amount (guards against duplicate triggers) |

With both merchant and amount present, **no AI quota is consumed**; the category comes from merchant-keyword rules or the default category. Pass an extra `text` if you want the AI to categorize.

### 2. Snap a receipt

Actions: **Take Photo** → **Get Contents of URL**, method `POST`, body type **Form**: `image` = photo (File), `source` = `shortcut_receipt`, `idempotency_key` = random UUID. Optional `card`, `account_id`, and an external reference `receipt_ref_type=ios_photo_id` + `receipt_ref_value`. The returned `transaction` includes tax, tip and line items.

### 3. Voice capture

Actions: **Record Audio** → **Get Contents of URL**, body **Form**: `audio` = recording, `source` = `shortcut_voice`. Alternatively use **Dictate Text** and send JSON `{"text": "..."}` (cheaper on quota).

> If AI is unavailable and the rules can't find an amount, an image / voice request is saved as a **pending** draft (amount 0) with the receipt kept, so you can complete it in the app.

### `POST /api/ingest` fields

`text`, `merchant`, `amount`, `currency`, `card`, `account_id`, `category_id`, `occurred_at`, `source`, `idempotency_key`, `subtotal`, `tax`, `tax_label`, `tip`, `discount`, `tags`, `line_items`, `receipt_ref_type`, `receipt_ref_value`, `auto_save` (`false` returns a draft only), plus uploaded files `image` / `audio` / `file`. Both `application/json` and `multipart/form-data` are accepted (in JSON use `image_base64` + `image_mime`). Explicit fields always win over AI-extracted ones.


## Reimbursements (route-claim integration)

Reimbursable expenses are ordinary `confirmed` expenses (the account balance is deducted normally); `reimbursement_status` (`pending` / `submitted` / `reimbursed`) is orthogonal to `status`. Schema: `migrations/0005_reimbursements.sql`. Both endpoints accept a per-user `Authorization: Bearer <api_token>` as well as browser sessions.

- `POST /api/reimbursements/import` — `{ source, run_id, items: [{ external_ref, idempotency_key?, occurred_at?, merchant, description?, amount_cents | amount, currency?, category_name | category_id?, account_id?, tags?, receipt_url? }] }` → `{ ok, results: [{ external_ref, transaction_id, duplicate, reimbursement_status }] }`. Idempotent per `(user, external_ref)`; replays never touch balances. `receipt_url` is stored as an `external_url` pointer.
- `POST /api/reimbursements/confirm` — `{ source?, run_id?, external_refs?, transaction_ids?, confirmation_source: 'auto_callback' | 'manual', confirmed_at?, confirmed_by?, total_reimbursed_cents?, account_id?, currency?, create_offsetting_income?, note? }` (at least one of `run_id` / `external_refs` / `transaction_ids`; selectors combine with AND). A `manual` call may review an `auto_callback` confirmation; an `auto_callback` never downgrades a `manual` one. With `create_offsetting_income: true` and `total_reimbursed_cents > 0`, one income transaction keyed `reimb_income:<run_id>` is created (retries never double-credit).
- `POST /api/reimbursements/submit` — `{ run_id?, external_refs?, transaction_ids?, note? }` (at least one selector, ANDed): moves `pending` reimbursable expenses to `submitted`; idempotent and never downgrades `reimbursed`; returns `{ ok, updated, transaction_ids }`. CSV export now includes `reimbursable` and `reimbursement_*` columns. The Bills tab offers a batch manual-confirm button when filtered by reimbursement status / run_id.
- Category-group governance: `PUT` / `DELETE /api/category-groups/:id`, `POST /api/category-groups/reorder`, `POST /api/category-groups/:id/merge` (browser session only; API tokens get 403); `/api/summary` adds `by_category_group` (with `group_budget_cents`). Tag management: `GET /api/tags`, `POST /api/tags/rename`, `DELETE /api/tags`. The Accounts tab has "Manage category groups" and "Tag management" drawers.
- `GET /api/transactions?reimbursement_status=&reimbursement_run_id=` filters; `/api/ingest` optionally accepts `reimbursable` and `reimbursement_*` fields; `jotledger-db-v1` backups include the new columns.


## MCP endpoint (`POST /api/mcp`)

A stateless Streamable-HTTP MCP endpoint (JSON-RPC 2.0, `application/json` responses) behind the same `/api/*` auth and `user_id` isolation. Use a per-user API token (`jgz_...`, created in Settings); add the Service Token headers if Cloudflare Access fronts the Worker. `GET` / `DELETE` return `405` (`Allow: POST`). AI settings, token management and vault export/import are **not** exposed.

```bash
curl -sS https://your-domain.example.com/api/mcp \
  -H "Authorization: Bearer jgz_your-token-here" \
  -H "CF-Access-Client-Id: your-client-id.access" \
  -H "CF-Access-Client-Secret: your-client-secret-here" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ingest_transaction","arguments":{"merchant":"Cafe","amount":"12.50","auto_save":true,"idempotency_key":"demo-1"}}}'
```

Tools: `get_monthly_summary`, `list_transactions` (never returns `raw_input`), `list_accounts_and_categories`, `ingest_transaction` (**`auto_save` defaults to false: draft only**; with `merchant` + `amount` Gemini is not called), `create_transfer`. Business errors come back as tool results with `isError: true` (HTTP 200).

## Vault encryption happens in the browser

The passphrase is never sent to the Worker: export fetches the plaintext vault from `POST /api/export/vault` and encrypts it locally with `public/vault-crypto.js` (Web Crypto, PBKDF2-SHA256 310,000 iterations + AES-256-GCM); encrypted files are decrypted in the browser before `POST /api/import/vault`. Worker-side PBKDF2 is capped at 100,000 iterations (anything higher returns 400) to avoid CPU-limit errors (1102). The envelope format is unchanged, so existing encrypted vault files still import.

## Isolated smoke tests

```bash
bash scripts/run-smoke.sh
```

Creates an ephemeral local D1/R2 under `mktemp -d /tmp/jotledger-smoke-XXXXXX` (`--local --persist-to`, `wrangler.toml`; never live resources), applies migrations 0001-0005, boots a local `wrangler dev`, runs `scripts/smoke-test.mjs` (MCP, vault crypto, transfers, idempotency) and cleans up. Requires a global `wrangler`, Node 20+, `python3` and `curl`.


## Offline queue and one-click wipe

- **Offline queue**: when offline or the network fails, text / manual entries are stored in `localStorage` (`jotledger_offline_queue_v1`, max 50 items, never any token or secret). A "Sync now" pill appears and the queue auto-replays by idempotency key on reconnect, app resume and boot (duplicates count as success, invalid 4xx items are dropped, network / 5xx items stay queued). Photo / voice uploads are not queued.
- **One-click wipe & Step-up Auth**: Settings → Danger Zone calls `POST /api/settings/wipe` (browser session only; API tokens get 403). Admins can independently toggle `STEPUP_PASSCODE_ENABLED` (per-user 8–128 char PBKDF2-SHA256 passcode with 5-attempt / 5-minute lockout) and `STEPUP_ENTRA_MFA_ENABLED` (forced Microsoft Entra `prompt=login&max_age=0` re-auth). When either toggle is enabled, account wipe, personal vault export/import, and AI API key updates require step-up verification (short-lived signed `jgz_stepup` cookie or inline `stepup_passcode`), **replacing** the static `DELETE_MY_DATA` phrase; when both are disabled, `{"confirm":"DELETE_MY_DATA"}` remains backward-compatible. Wipe deletes the current user's accounts, transactions, receipts (including R2 objects), categories, budgets, recurring rules, rewards and currency settings; AI settings/usage are wiped only with `include_ai_settings: true`, and `reseed_defaults: true` recreates default categories and account. The user record and API tokens remain.

## API overview

`/api/transactions` (including transfers / reward credits) · `/api/summary?month=` · `/api/export/csv?month=` · `/api/accounts/:id/balances` · `/api/accounts/:id/identifiers` · `/api/accounts/:id/rewards` · `/api/reward-accounts` · `/api/reward-events` · `/api/category-groups` · `/api/categories` · `/api/budgets` · `/api/recurring` · `POST /api/recurring/run` · `/api/settings/currency` · `/api/fx/rates` · `/api/fx/refresh` · `POST /api/reimbursements/import` · `POST /api/reimbursements/confirm` · `POST /api/reimbursements/submit` · `/api/tags` · `/api/category-groups/:id` · `POST /api/mcp` · `POST /api/settings/wipe` · `POST /api/export/vault` · `POST /api/import/vault` · `/api/receipts/:id` · `/api/tokens` · `/api/ai/usage` · `/api/settings/ai` · `/api/export/database` · `POST /api/import/spreadsheet` · `/api/export/personal-vault` · `/api/auth/{login,callback,logout,me}`.

## Privacy & security

- The repo and config contain no real emails, domains, keys or resource IDs; secrets come only from `wrangler secret` or the git-ignored `.dev.vars`.
- The frontend renders user data via DOM APIs only (no `innerHTML`) under a strict CSP (`public/_headers`).
- Cross-site writes are rejected via `Origin` checks; the Service Worker never caches `/api/*`.
- Receipt / voice content is sent to Gemini for extraction — weigh that for privacy; leave `GEMINI_API_KEY` unset for fully offline rule-based parsing.
- FX returns public reference rates cached for 24 hours. Manual rates and actual receipt settlement amounts take priority; if no usable rate is available, bookkeeping remains available with a 1.0 rate and a notice to verify it.
