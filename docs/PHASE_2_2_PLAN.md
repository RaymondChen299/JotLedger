# Phase 2.2 — rewards, category structure, and session recovery

## Implemented in this change

- Additive D1 migration `0004_rewards_categories_identifiers.sql` adds reward accounts/events, per-card reward settings, card identifier aliases, category groups, and a tip expectation flag. Existing categories keep their IDs and existing transaction rows are untouched.
- Credit card purchase rewards are estimates. They are replaced when a transaction is edited and removed when it is deleted. Actual issuer activity is a separate posted event and may stay unlinked until a user chooses the correct points or cash account.
- Cashback settlement requires a user-entered issuer-confirmed amount. It can create a `reward_credit` transaction against the card or income against a configured non-credit account. Estimated cashback is never posted as money. A settlement preference (statement, monthly, threshold, or manual) is saved, but the frequency does not schedule a settlement job.
- AI keeps reward activity separate from the purchase total. Unknown or ambiguous reward programs are preserved as unlinked events. A reward account is never inferred from the payment card alone. Recognized issuer events and purchase rows are committed in one D1 batch.
- Categories have three levels: group, category, and optional subcategory. Transactions continue to point at their existing category ID. Tags remain for topics that span categories. Unknown AI categories can be added only after the user presses the suggestion button; automatic category creation is off.
- Tip is part of the actual charged total. Dining and categories marked as tip expected prompt after recognition when no tip was extracted. After entry, the web UI asks whether the current amount excludes the tip so a POS slip can add it to the account balance while a payment receipt that already includes it records only the breakdown. Shortcut notices direct the user to finish this check on the web.
- Card matching supports physical, virtual, Apple Pay, Google Pay, and other last-four aliases. A unique match is automatic; a tie leaves the account blank and asks the user to choose in the web UI.
- Spreadsheet and backup imports let the user map accounts to compatible existing accounts or create new ones. A full ledger cannot merge into a different account that already has transaction history; it returns a conflict so the user can choose a new account. Profile-only vault import preserves current balances and initializes new accounts at zero.
- Web reauthentication uses a same-origin top-level navigation. Only the in-app path is kept in `sessionStorage`; credentials are never placed in URLs and non-idempotent requests are not replayed. API calls have a bounded timeout. Access key fetch failures are a temporary 503, distinct from an invalid session. The service worker does not cache redirected login pages.
- iOS Shortcut source now distinguishes a missing transaction response from success and tells the user how to replace a revoked Bearer token. API tokens remain request-header credentials and are separate from browser Access / Entra sessions.

## Category design rationale

The fixed-depth tree follows familiar budgeting patterns: YNAB groups related categories for navigation and planning; Monarch keeps one transaction category and uses tags for cross-category themes; Quicken Simplifi documents a maximum of three category levels. This project uses the same separation: one stable category ID per transaction, a group for navigation, one optional subcategory, and tags for travel / reimbursement / tax-style overlays.

- [YNAB: Category Groups](https://support.ynab.com/en_us/ynab-glossary-a-guide-BJd80SORq?mobile-help=true)
- [Monarch: tags across categories](https://help.monarch.com/hc/en-us/articles/4409690120596-Organizing-Transactions-with-Tags)
- [Quicken Simplifi: three category levels](https://support.simplifi.quicken.com/en/articles/4378958-managing-categories-and-subcategories)

## Follow-up work and acceptance

1. Add optional merchant-to-category rules and an opt-in high-confidence auto-add setting. Keep it off by default; normalize names and check existing full paths before proposing a new group/category/subcategory.
2. Add category-group rename, reorder, and safe delete/move UI, then make group-level budget rollups. Current create/select and three-level display are in place, but group maintenance is limited.
3. Consider a later scheduled settlement job only if issuers provide trustworthy actual amounts. Current `settlement_frequency` is a user preference; settlement always requires an actual issuer amount so estimates cannot silently change balances.
4. Run authenticated browser checks on iOS Safari for Access expiry, Entra expiry, offline timeout, foreground resume, tip prompt, ambiguous card matching, and database/vault account mapping. Regenerate and install the updated Shortcut files from the source builder and verify Apple Pay automation behavior.
5. Apply migration 0004 and deploy only after review. This commit does not run the remote migration or publish a deployment.
