# JotLedger (记个账)

> An **iOS-first** personal / multi-user accounting app for Chinese-speaking users, built on **Cloudflare Workers + D1 + R2** with deep **Canada** localization: CAD by default, multi-currency, GST/PST/HST and tip breakdown, Apple Pay auto-logging, iOS Shortcuts, recurring bills, and multimodal Text / Voice / Receipt image / PDF capture via the **Gemini API**. Optional **Microsoft Entra ID SSO** enables multi-user mode.

[中文](README.md) · [Dev conventions: AGENTS.md](AGENTS.md) · [Roadmap: TODO.md](TODO.md)

## Features

| Capability | Notes |
| --- | --- |
| Integer-cent money | Every amount is stored as an **integer in minor units (cents)** — never floats |
| Canadian taxes | Subtotal / GST·PST·HST amount / tax label / tip / discount recorded per transaction; monthly tax and tip totals |
| Multi-currency | Per-transaction currency + exchange rate + converted base amount; CAD by default |
| Smart capture | Text, voice (`MediaRecorder`), receipt image / PDF → Gemini Structured JSON Output, with automatic account & category matching |
| Rule-based fallback | Without `GEMINI_API_KEY`, or when the daily AI cap is hit, a deterministic parser extracts amount / currency / merchant / date / tax / tip so Shortcuts never break |
| Apple Pay auto-logging | iOS Shortcuts "Transaction" automation → `POST /api/ingest` |
| Idempotency | `idempotency_key` guarantees retried triggers never double-book |
| Recurring bills | Rent / phone / subscriptions posted daily by a Cron Trigger (key `recurring:<rule_id>:<run_date>`) |
| Two identity shapes | Single-user (zero config) or Entra SSO multi-user; Cloudflare Access also supported |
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

### Single-user vs multi-user (Entra SSO)

Every business table carries `user_id`, so both modes share one schema; isolation is enforced by scoping every query.

| `AUTH_MODE` | For | Identity source |
| --- | --- | --- |
| `single` | Personal use | Fixed `SINGLE_USER_ID` (default `owner`); user, starter categories and default account are provisioned on first access. **There is no login page — keep the URL private or put Cloudflare Access in front** |
| `access` | Cloudflare Zero Trust | Reads `Cf-Access-Authenticated-User-Email`. Also set `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` to verify `Cf-Access-Jwt-Assertion`, and disable direct `workers.dev` access |
| `entra` | Family / team | Microsoft Entra ID OIDC Authorization Code + PKCE (`/api/auth/login` → `/api/auth/callback`), HMAC-signed HttpOnly session cookie |

In all modes, **iOS Shortcuts** authenticate with a per-user `Authorization: Bearer <api_token>` (created in Settings; only the SHA-256 hash is stored, the plaintext is shown once, revocable any time).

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
src/storage.js           R2 + external refs, GET /api/receipts/:id
src/utils.js             response helpers, money (toCents/fromCents), hashing, starter seed
src/routes/ingest.js     POST /api/ingest (JSON + multipart)
src/routes/transactions.js  transactions CRUD / summary / CSV
src/routes/accounts.js   accounts / categories / budgets
src/routes/recurring.js  recurring rules + processDueRecurringRules()
migrations/0001_init.sql D1 schema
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

For `entra` mode also set `AUTH_MODE = "entra"` in `[vars]` and add `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_REDIRECT_URI`. `wrangler.toml.example` is the sanitized template.

### Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_MODE` | `single` | `single` / `entra` / `access` |
| `DEFAULT_CURRENCY` / `DEFAULT_TIMEZONE` | `CAD` / `America/Edmonton` | Defaults for new users |
| `DEFAULT_TAX_LABEL` | `GST 5%` | Used when a tax amount has no label |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Model name |
| `AI_DAILY_MAX_REQUESTS` | `50` | Default primary-model quota per reset period for users who have not customised it; when exceeded the user's setting applies (stop, or switch to the backup model), otherwise the rule-based parser is used and `ai_notice` is returned |
| `SETTINGS_ENCRYPTION_KEY` (secret) | — | Key for encrypting per-user Gemini API keys (SHA-256 → AES-256-GCM); falls back to `SESSION_SECRET`, else keys are stored as `plain:`. Changing it requires re-entering saved personal keys |
| `RECEIPT_STORAGE_MODE` | `r2` | `r2` / `external` |
| `SINGLE_USER_ID` / `SINGLE_USER_EMAIL` | `owner` / empty | Single-user identity |

## AI settings & backups (Settings tab)

- **Key rotation**: each user can save their own Gemini API key (AES-256-GCM at rest, only a masked hint like `AIza...x9Qf` is ever shown), rotate/clear it and test connectivity (consumes no quota). Without one, the server `GEMINI_API_KEY` is used.
- **Models & quota**: primary/backup model (presets + custom), primary and backup quota, over-limit behaviour (`stop` or `fallback_model`), reset schedule (daily/weekly/monthly + hour + weekday/day + IANA timezone). Usage is persisted in D1 `ai_usage_periods` (survives deployments) with the last periods kept as history.
- **Database backup (no secrets)**: `GET /api/export/database` → `jotledger-db-v1`; `POST /api/import/database` upserts strictly scoped to the caller's `user_id` (never deletes). Receipt image files live in R2 and are not included.
- **Personal vault**: `POST /api/export/personal-vault` (`{passphrase?, include_ledger?}`) contains profile, AI settings with the decrypted key, and token metadata; with a passphrase it is PBKDF2-SHA256 (310k) + AES-256-GCM encrypted, otherwise plaintext. `POST /api/import/personal-vault` restores it (key re-encrypted at rest; wrong passphrase → 400).
- These endpoints and `/api/settings/ai[/test]` reject Bearer API tokens (403); browser session / Access only.

## iOS Shortcuts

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

## API overview

`/api/transactions` (`month|from|to|account_id|category_id|kind|q|limit|offset`) · `/api/summary?month=` · `/api/export/csv?month=` · `/api/accounts` · `/api/categories` · `/api/budgets` · `/api/recurring` · `POST /api/recurring/run` · `/api/receipts/:id` · `/api/tokens` · `/api/ai/usage` · `/api/settings/ai` · `/api/export/database` · `/api/export/personal-vault` · `/api/auth/{login,callback,logout,me}`.

## Privacy & security

- The repo and config contain no real emails, domains, keys or resource IDs; secrets come only from `wrangler secret` or the git-ignored `.dev.vars`.
- The frontend renders user data via DOM APIs only (no `innerHTML`) under a strict CSP (`public/_headers`).
- Cross-site writes are rejected via `Origin` checks; the Service Worker never caches `/api/*`.
- Receipt / voice content is sent to Gemini for extraction — weigh that for privacy; leave `GEMINI_API_KEY` unset for fully offline rule-based parsing.
- FX: Phase 1 does not fetch rates. For non-default currencies provide an exchange rate, otherwise 1.0 is recorded with a notice (live FX is on the roadmap).
