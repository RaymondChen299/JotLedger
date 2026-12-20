# Phase 2.1 — Accounts, transfers and currencies

This document records the Phase 2.1 implementation shape. The current workspace contains an uncommitted implementation. Migration `0003` has been applied to local D1 only; production D1 and Worker remain unchanged.

## Accounting rules

- All amounts are integer minor units. `exchange_rate` and annual interest rates are the only floating point values.
- A confirmed expense reduces account balance; a confirmed income increases it. Credit card debt is a negative balance.
- A transfer reduces the source account and increases the destination account. A pending transaction never changes a balance.
- Both transfer legs and the transaction record are written in the same D1 batch. Monthly income and expense summaries exclude transfers and pending transactions.
- Multi-currency accounts store each currency in `account_balances`; `accounts.balance_cents` mirrors the account's native currency.
- A single-currency account tracks its native currency. A base-currency account can also track other transaction currencies through `base_amount_cents`; a non-base account requires matching transaction currency. A transfer destination's currency must match its account currency unless that account is multi-currency.
- The user's base currency cannot change after any transaction exists. Historical `base_amount_cents` therefore keeps its original meaning.

## Migration 0003

`migrations/0003_accounts_fx_interest.sql` adds:

- Account card metadata, multi-currency flag, low-balance threshold, due date and autopay settings, interest settings and scheduler checkpoints.
- Transaction destination account / amount / currency and FX provenance fields.
- Per-account currency balances, per-user currency settings and a shared non-personal 24-hour FX cache.

Published migrations `0001_init.sql` and `0002_user_ai_settings.sql` remain unchanged.

## Accounts and scheduled actions

- Account CRUD validates card and interest fields, seeds the native currency row when multi-currency mode is enabled, and preserves currency meaning after transactions exist.
- Account deletion archives accounts referenced by either side of a transaction. An unused account can be removed after clearing recurring-rule, autopay-source and balance references.
- `GET/PUT /api/accounts/:id/balances` reads and calibrates multi-currency sub-balances.
- `POST /api/accounts/:id/repay` creates a transfer to a credit account. The Accounts page falls back to the transfer form when no saved source account exists.
- `POST /api/accounts/:id/post-interest` posts interest with the stable `interest:<account_id>:<YYYY-MM>` key. Repeating a request for the same month does not create another entry.
- The daily scheduled handler processes recurring rules, credit autopay and interest separately. Autopay uses `autopay:<card_id>:<YYYY-MM>`; interest uses `interest:<account_id>:<YYYY-MM>`.

## FX and ingestion

- `src/fx.js` uses Frankfurter v2 reference rates, stores returned currency pairs in D1 and reuses fresh rows for 24 hours. It supports per-user manual pair overrides and stale-cache fallback.
- Routes: `GET/PUT /api/settings/currency`, `GET /api/fx/rates`, and session-only `POST /api/fx/refresh`.
- A user's manual symbol mapping is used by rule parsing and included in the Gemini extraction prompt. Card brand and last four digits are extracted separately for account matching.
- Ingestion rate priority: caller-provided rate, receipt settlement amount / printed rate, cached automatic rate, then 1.0 with a notice. A non-empty invalid caller rate returns 400.
- When a receipt gives an exact settlement amount in the base currency, that integer amount becomes `base_amount_cents` directly.
- Reference rates are not guaranteed to match issuer settlement rates. The receipt's posted amount or a user-entered rate takes precedence.

## Backups and permissions

- `jotledger-db-v1` and ledger-enabled personal vaults include the new account fields, transfer fields, `account_balances` and `user_currency_settings`.
- Older backups receive defaults for new non-null account fields. Import skips conflicting transaction idempotency keys and foreign-user R2 pointers and returns skip counts.
- API tokens cannot list or revoke tokens, edit currency settings, refresh FX or access AI settings / backups. Read-only FX rate lookup remains available to tokens.
- User data stays scoped by `user_id`; R2 bytes remain in R2 and are never placed in JSON backups.

## Review and verification status

- JavaScript syntax checks, local D1 migration, and sanitized Wrangler dry-run have passed. No automated test suite or browser workflow has been run for this phase.
- Transfer edits and deletes use the same atomic balance path as creation. A single-currency destination now rejects a mismatched transfer currency.
- Production D1 and Worker have not been changed. Browser interaction review remains open.
- Keep AGENTS.md and TODO.md as local handoff notes. They are ignored and excluded from public commits by user request.
