// Transactions: core create/update/delete (balance-aware), list/detail, summary, CSV export.
import {
  json, errorResponse, readJson, uuid, nowIso, pickCents, fromCents, parseTags, str, clampInt,
  normalizeOccurredAt, monthRange, addDays, todayInTz, isCurrencyCode, HttpError, isDateStr,
} from '../utils.js';
import { receiptView, deleteReceiptObjects, receiptInsertStmt } from '../storage.js';
import { getRate, loadCurrencySettings } from '../fx.js';
import { estimatedRewardStmts, recognizedRewardStmts } from './rewards.js';

const KINDS = ['expense', 'income', 'transfer', 'reward_credit'];
const STATUSES = ['confirmed', 'pending'];

// ---------- Shaping ----------

export function txView(row, { withRaw = false } = {}) {
  const { tags_json, raw_input, ...rest } = row;
  let tags = [];
  try {
    tags = JSON.parse(tags_json || '[]');
  } catch {
    tags = [];
  }
  return { ...rest, tags, ...(withRaw ? { raw_input } : {}) };
}

export async function getTransactionFull(env, userId, id) {
  const row = await env.DB.prepare(
    `SELECT t.*, CASE WHEN c.id IS NULL THEN NULL ELSE COALESCE(g.name || ' / ', '') || COALESCE(pc.name || ' / ', '') || c.name END AS category_name,
       c.icon AS category_icon, a.name AS account_name, ta.name AS to_account_name
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
     LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.user_id = c.user_id
     LEFT JOIN category_groups g ON g.id = COALESCE(c.group_id, pc.group_id) AND g.user_id = c.user_id
     LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
     LEFT JOIN accounts ta ON ta.id = t.to_account_id AND ta.user_id = t.user_id
     WHERE t.id = ? AND t.user_id = ?`
  ).bind(id, userId).first();
  if (!row) return null;
  const [items, receipts] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, quantity, unit_price_cents, total_cents, category_hint FROM transaction_items WHERE transaction_id = ? AND user_id = ? ORDER BY rowid').bind(id, userId),
    env.DB.prepare('SELECT * FROM receipts WHERE transaction_id = ? AND user_id = ? ORDER BY created_at').bind(id, userId),
  ]);
  return { ...txView(row, { withRaw: true }), to_account_name: row.to_account_name || null, items: items.results, receipts: receipts.results.map(receiptView) };
}

// ---------- Input normalization ----------

export function baseInput(user) {
  return {
    kind: 'expense', merchant: null, description: null, amount_cents: null, currency: user.default_currency,
    exchange_rate: 1.0, subtotal_cents: null, tax_cents: null, tax_label: null, tip_cents: null, discount_cents: null,
    to_account_id: null, to_amount_cents: null, to_currency: null, fx_source: null,
    exchange_rate_date: null, exchange_rate_provider: null,
    account_id: null, category_id: null, payment_method: null, occurred_at: null, source: 'manual',
    idempotency_key: null, tags: [], raw_input: null, ai_confidence: null, status: 'confirmed', items: null,
    reimbursable: 0, reimbursement_status: null, reimbursement_source: null, reimbursement_run_id: null, reimbursement_external_ref: null,
  };
}

export function itemsFromBody(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 100).map((it) => {
    const total = pickCents(it, 'total');
    const unit = pickCents(it, 'unit_price');
    const qty = Number(it.quantity);
    return {
      name: str(it.name, 200) || '项目',
      quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
      unit_price_cents: unit ?? null,
      total_cents: total ?? 0,
      category_hint: str(it.category_hint, 60),
    };
  });
}

/** Overlay request body onto an input object, validating each provided field. */
export function applyBody(input, body, user) {
  const out = { ...input };
  if (body.kind !== undefined) {
    if (!KINDS.includes(body.kind)) throw new HttpError(400, 'kind must be expense, income, transfer, or reward_credit');
    out.kind = body.kind;
  }
  if (body.merchant !== undefined) out.merchant = str(body.merchant, 120);
  if (body.description !== undefined) out.description = str(body.description, 500);
  if (body.currency !== undefined) {
    const c = String(body.currency || '').toUpperCase();
    if (!isCurrencyCode(c)) throw new HttpError(400, 'currency must be a 3-letter ISO code');
    out.currency = c;
  }
  for (const f of ['amount', 'subtotal', 'tax', 'tip', 'discount']) {
    const v = pickCents(body, f);
    if (v !== undefined) {
      if (v !== null && v < 0) throw new HttpError(400, `${f} must not be negative`);
      out[`${f}_cents`] = v;
    }
  }
  const toAmount = pickCents(body, 'to_amount');
  if (toAmount !== undefined) {
    if (toAmount !== null && toAmount < 0) throw new HttpError(400, 'to_amount must not be negative');
    out.to_amount_cents = toAmount;
  }
  if (body.to_account_id !== undefined) out.to_account_id = str(body.to_account_id, 64);
  if (body.to_currency !== undefined) {
    const c = String(body.to_currency || '').toUpperCase();
    if (!isCurrencyCode(c)) throw new HttpError(400, 'to_currency must be a 3-letter ISO code');
    out.to_currency = c;
  }
  if (body.fx_source !== undefined) {
    const source = body.fx_source === null ? null : String(body.fx_source);
    if (source !== null && !['manual', 'receipt', 'auto'].includes(source)) throw new HttpError(400, 'invalid fx_source');
    out.fx_source = source;
  }
  if (body.exchange_rate !== undefined && body.exchange_rate !== null && body.exchange_rate !== '') {
    const r = Number(body.exchange_rate);
    if (!Number.isFinite(r) || r <= 0) throw new HttpError(400, 'exchange_rate must be a positive number');
    out.exchange_rate = r;
  }
  if (body.tax_label !== undefined) out.tax_label = str(body.tax_label, 60);
  if (body.account_id !== undefined) out.account_id = str(body.account_id, 64);
  if (body.category_id !== undefined) out.category_id = str(body.category_id, 64);
  if (body.payment_method !== undefined) out.payment_method = str(body.payment_method, 60);
  if (body.occurred_at !== undefined) {
    const o = normalizeOccurredAt(body.occurred_at, user.timezone);
    if (!o) throw new HttpError(400, 'occurred_at is not a valid date/time');
    out.occurred_at = o;
  }
  if (body.tags !== undefined) out.tags = parseTags(body.tags);
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) throw new HttpError(400, 'status must be confirmed or pending');
    out.status = body.status;
  }
  if (body.line_items !== undefined) out.items = itemsFromBody(body.line_items);
  return out;
}

/** Fill in missing amount/subtotal from the tax breakdown (create-time convenience). */
export function deriveBreakdown(i) {
  const tax = i.tax_cents || 0;
  const tip = i.tip_cents || 0;
  const disc = i.discount_cents || 0;
  if ((i.amount_cents === null || i.amount_cents === undefined) && i.subtotal_cents !== null && i.subtotal_cents !== undefined) {
    i.amount_cents = i.subtotal_cents + tax + tip - disc;
  } else if (i.amount_cents != null && (i.subtotal_cents === null || i.subtotal_cents === undefined) && i.tax_cents != null) {
    const sub = i.amount_cents - tax - tip + disc;
    if (sub >= 0) i.subtotal_cents = sub;
  }
  return i;
}

// ---------- Balance helpers ----------

async function loadAccount(env, userId, id) {
  if (!id) return null;
  return env.DB.prepare('SELECT id, type, currency, balance_cents, is_multicurrency FROM accounts WHERE id = ? AND user_id = ?').bind(id, userId).first();
}

function accountLegStmts(env, user, account, currency, amountCents, baseCents, direction, now) {
  if (!account || !Number.isInteger(amountCents) || amountCents === 0) return [];
  const delta = direction * amountCents;
  if (account.is_multicurrency) {
    const stmts = [
      env.DB.prepare(
        `INSERT OR IGNORE INTO account_balances (account_id, user_id, currency, balance_cents, updated_at)
         SELECT id, user_id, currency, balance_cents, ? FROM accounts WHERE id = ? AND user_id = ?`
      ).bind(now, account.id, user.id),
      env.DB.prepare(
        `INSERT INTO account_balances (account_id, user_id, currency, balance_cents, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account_id, currency) DO UPDATE SET balance_cents = account_balances.balance_cents + excluded.balance_cents,
           updated_at = excluded.updated_at WHERE account_balances.user_id = excluded.user_id`
      ).bind(account.id, user.id, currency, delta, now),
    ];
    if (currency === account.currency) {
      stmts.push(env.DB.prepare('UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(delta, now, account.id, user.id));
    }
    return stmts;
  }
  let nativeDelta;
  if (account.currency === currency) nativeDelta = delta;
  else if (account.currency === user.default_currency) nativeDelta = direction * baseCents;
  else throw new HttpError(400, `Account currency ${account.currency} cannot track ${currency}; enable multi-currency or use a matching currency`);
  return [env.DB.prepare('UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(nativeDelta, now, account.id, user.id)];
}

function balanceStmts(env, user, input, accounts, direction, now) {
  if (input.status === 'pending' || input._skip_balance) return [];
  if (direction < 0 && input.fx_source === 'legacy_untracked') return [];
  const sourceSign = input.kind === 'income' || input.kind === 'reward_credit' ? 1 : -1;
  const stmts = accountLegStmts(env, user, accounts[0], input.currency, input.amount_cents, input.base_amount_cents, direction * sourceSign, now);
  if (input.kind === 'transfer') {
    const toAmount = input.to_amount_cents ?? input.amount_cents;
    const toCurrency = input.to_currency || input.currency;
    const toBaseCents = toCurrency === user.default_currency ? toAmount : input.base_amount_cents;
    stmts.push(...accountLegStmts(env, user, accounts[1], toCurrency, toAmount, toBaseCents, direction, now));
  }
  return stmts;
}

async function assertOwned(env, userId, table, id) {
  if (!id) return;
  const r = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, userId).first();
  if (!r) throw new HttpError(400, `${table === 'accounts' ? 'account_id' : 'category_id'} not found`);
}

function finalize(input, user) {
  if (input.kind === 'transfer') {
    input.merchant = input.merchant || '账户转账';
    if (!input.to_account_id) throw new HttpError(400, 'to_account_id is required for transfers');
  }
  if (!input.merchant) throw new HttpError(400, 'merchant is required');
  if (!Number.isInteger(input.amount_cents) || input.amount_cents < 0) throw new HttpError(400, 'amount is required');
  if (input.amount_cents === 0 && input.status !== 'pending') throw new HttpError(400, 'amount must be greater than 0');
  if (!input.occurred_at) input.occurred_at = normalizeOccurredAt(null, user.timezone);
  if (input.currency === user.default_currency) input.exchange_rate = 1.0;
  input.base_amount_cents = Number.isInteger(input._base_amount_cents) && input._base_amount_cents >= 0
    ? input._base_amount_cents : Math.round(input.amount_cents * input.exchange_rate);
  if (input.kind === 'transfer') {
    input.to_currency = input.to_currency || input.currency;
    if (input.to_currency === input.currency) input.to_amount_cents = input.to_amount_cents ?? input.amount_cents;
    if (!Number.isInteger(input.to_amount_cents) || input.to_amount_cents <= 0) {
      throw new HttpError(400, 'to_amount is required for cross-currency transfers');
    }
  } else {
    input.to_account_id = null;
    input.to_amount_cents = null;
    input.to_currency = null;
  }
  return input;
}

function txInsertStmt(env, userId, id, i, now) {
  return env.DB.prepare(
    `INSERT INTO transactions (id, user_id, kind, merchant, description, amount_cents, currency, exchange_rate, base_amount_cents,
       subtotal_cents, tax_cents, tax_label, tip_cents, discount_cents, account_id, category_id, payment_method, occurred_at,
       source, idempotency_key, tags_json, raw_input, ai_confidence, status, to_account_id, to_amount_cents, to_currency,
       fx_source, exchange_rate_date, exchange_rate_provider, created_at, updated_at,
       reimbursable, reimbursement_status, reimbursement_source, reimbursement_run_id, reimbursement_external_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, userId, i.kind, i.merchant, i.description, i.amount_cents, i.currency, i.exchange_rate, i.base_amount_cents,
    i.subtotal_cents, i.tax_cents, i.tax_label, i.tip_cents, i.discount_cents, i.account_id, i.category_id,
    i.payment_method, i.occurred_at, i.source, i.idempotency_key, JSON.stringify(i.tags || []), i.raw_input,
    i.ai_confidence, i.status, i.to_account_id, i.to_amount_cents, i.to_currency, i.fx_source,
    i.exchange_rate_date, i.exchange_rate_provider, now, now,
    i.reimbursable ? 1 : 0, i.reimbursable ? i.reimbursement_status || 'pending' : null,
    i.reimbursement_source ?? null, i.reimbursement_run_id ?? null, i.reimbursement_external_ref ?? null
  );
}

function itemStmts(env, userId, txId, items) {
  return (items || []).map((it) =>
    env.DB.prepare(
      `INSERT INTO transaction_items (id, transaction_id, user_id, name, quantity, unit_price_cents, total_cents, category_hint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(uuid(), txId, userId, it.name, it.quantity, it.unit_price_cents, it.total_cents, it.category_hint)
  );
}

// ---------- Core operations (shared by API, ingest, recurring) ----------

/**
 * Create a transaction atomically (transaction + items + receipt rows + account balance).
 * Honors idempotency_key: returns { duplicate: true } with the existing record.
 */
export async function createTransaction(env, user, rawInput, { receipts = [], recognizedRewards = [] } = {}) {
  const draft = { ...baseInput(user), ...rawInput };
  if (draft.kind === 'transfer') {
    if (rawInput.currency === undefined && draft.account_id) {
      const from = await loadAccount(env, user.id, draft.account_id);
      if (from) draft.currency = from.currency;
    }
    if (draft.to_account_id) {
      const to = await loadAccount(env, user.id, draft.to_account_id);
      if (to && (rawInput.to_currency === undefined || rawInput.to_currency === null)) draft.to_currency = to.is_multicurrency ? draft.currency : to.currency;
    }
    const currencySettings = await loadCurrencySettings(env, user);
    const hasManualPair = !!(currencySettings.manual_rates[`${draft.currency}:${draft.to_currency}`] || currencySettings.manual_rates[`${draft.to_currency}:${draft.currency}`]);
    const allowRateLookup = currencySettings.auto_fx_enabled || hasManualPair;
    if (draft.currency !== draft.to_currency && draft.to_amount_cents == null) {
      if (!allowRateLookup) throw new HttpError(400, 'auto FX is disabled; provide to_amount explicitly');
      const pair = await getRate(env, user, draft.currency, draft.to_currency);
      if (pair.source === 'fallback') throw new HttpError(400, 'exchange rate unavailable; provide to_amount explicitly');
      draft.to_amount_cents = Math.round(Number(draft.amount_cents) * pair.rate);
    }
    if (draft.currency !== user.default_currency && draft.exchange_rate === 1 && allowRateLookup) {
      const base = await getRate(env, user, draft.currency, user.default_currency);
      if (base.source === 'fallback') throw new HttpError(400, 'base currency exchange rate unavailable');
      draft.exchange_rate = base.rate;
      draft.exchange_rate_date = base.rate_date;
      draft.exchange_rate_provider = base.source;
      draft.fx_source = draft.fx_source || (base.source === 'manual' ? 'manual' : 'auto');
    }
  }
  const input = finalize(deriveBreakdown(draft), user);
  if (input.idempotency_key) {
    const ex = await env.DB.prepare('SELECT id FROM transactions WHERE user_id = ? AND idempotency_key = ?')
      .bind(user.id, input.idempotency_key).first();
    if (ex) return { duplicate: true, transaction: await getTransactionFull(env, user.id, ex.id) };
  }
  await assertOwned(env, user.id, 'accounts', input.account_id);
  if (input.kind === 'transfer') await assertOwned(env, user.id, 'accounts', input.to_account_id);
  await assertOwned(env, user.id, 'categories', input.category_id);
  const accounts = await Promise.all([
    loadAccount(env, user.id, input.account_id),
    loadAccount(env, user.id, input.kind === 'transfer' ? input.to_account_id : null),
  ]);
  if (input.kind === 'reward_credit' && accounts[0]?.type !== 'credit') throw new HttpError(400, 'reward_credit must be applied to a credit card');
  if (input.kind === 'transfer' && accounts[1] && !accounts[1].is_multicurrency && input.to_currency !== accounts[1].currency) {
    throw new HttpError(400, `Destination account currency must be ${accounts[1].currency}; enable multi-currency to receive ${input.to_currency}`);
  }
  if (input.kind === 'transfer' && input.account_id && input.account_id === input.to_account_id &&
      !(accounts[0]?.is_multicurrency && input.currency !== input.to_currency)) {
    throw new HttpError(400, 'Transfers must use two different accounts unless exchanging currencies within a multi-currency account');
  }

  const id = uuid();
  const now = nowIso();
  const stmts = [txInsertStmt(env, user.id, id, input, now), ...itemStmts(env, user.id, id, input.items)];
  for (const r of receipts) stmts.push(receiptInsertStmt(env, r, id));
  stmts.push(...balanceStmts(env, user, input, accounts, 1, now));
  stmts.push(...await estimatedRewardStmts(env, user, id, input, now));
  stmts.push(...recognizedRewardStmts(env, user, id, input, recognizedRewards, now));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) {
      const ex = await env.DB.prepare(
        'SELECT id FROM transactions WHERE user_id = ? AND ((? IS NOT NULL AND idempotency_key = ?) OR (? IS NOT NULL AND reimbursement_external_ref = ?))'
      ).bind(user.id, input.idempotency_key ?? null, input.idempotency_key ?? null,
        input.reimbursement_external_ref ?? null, input.reimbursement_external_ref ?? null).first();
      if (ex) return { duplicate: true, transaction: await getTransactionFull(env, user.id, ex.id) };
    }
    throw e;
  }
  return { duplicate: false, transaction: await getTransactionFull(env, user.id, id) };
}

export async function updateTransaction(env, user, id, body) {
  const existing = await env.DB.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!existing) return null;
  const old = {
    ...existing,
    tags: parseTags(existing.tags_json),
    items: null,
  };
  const draft = applyBody(old, body, user);
  if (draft.kind === 'transfer') {
    const destination = draft.to_account_id ? await loadAccount(env, user.id, draft.to_account_id) : null;
    if (body.to_currency === undefined && destination && (body.to_account_id !== undefined || existing.kind !== 'transfer')) {
      draft.to_currency = destination.is_multicurrency ? draft.currency : destination.currency;
    }
    const transferChanged = body.amount !== undefined || body.amount_cents !== undefined || body.currency !== undefined ||
      body.to_currency !== undefined || body.to_account_id !== undefined || existing.kind !== 'transfer';
    if (transferChanged && body.to_amount === undefined && body.to_amount_cents === undefined) {
      draft.to_amount_cents = null;
      if (draft.to_currency === draft.currency) draft.to_amount_cents = draft.amount_cents;
      else {
        const settings = await loadCurrencySettings(env, user);
        const hasManual = !!(settings.manual_rates[`${draft.currency}:${draft.to_currency}`] || settings.manual_rates[`${draft.to_currency}:${draft.currency}`]);
        if (!settings.auto_fx_enabled && !hasManual) throw new HttpError(400, 'auto FX is disabled; provide to_amount explicitly');
        const pair = await getRate(env, user, draft.currency, draft.to_currency);
        if (pair.source === 'fallback') throw new HttpError(400, 'exchange rate unavailable; provide to_amount explicitly');
        draft.to_amount_cents = Math.round(draft.amount_cents * pair.rate);
      }
    }
  }
  const input = finalize(draft, user);
  if (existing.fx_source === 'legacy_untracked') {
    const balanceUnchanged = ['kind', 'amount_cents', 'currency', 'account_id', 'status', 'exchange_rate']
      .every((key) => input[key] === existing[key]);
    if (balanceUnchanged) input._skip_balance = true;
    else if (body.fx_source === undefined) input.fx_source = null;
  }
  if (body.exchange_rate !== undefined && body.exchange_rate !== null && body.exchange_rate !== '') {
    input.fx_source = body.fx_source || 'manual';
    if (!body.fx_source) {
      input.exchange_rate_date = null;
      input.exchange_rate_provider = null;
    }
  }
  if (body.currency !== undefined && String(body.currency).toUpperCase() !== existing.currency && body.exchange_rate === undefined) {
    input._base_amount_cents = null;
    if (input.currency === user.default_currency) {
      input.exchange_rate = 1;
      input.fx_source = null;
      input.exchange_rate_date = null;
      input.exchange_rate_provider = null;
    } else {
      const settings = await loadCurrencySettings(env, user);
      if (settings.auto_fx_enabled || settings.manual_rates[`${input.currency}:${user.default_currency}`] || settings.manual_rates[`${user.default_currency}:${input.currency}`]) {
        const found = await getRate(env, user, input.currency, user.default_currency);
        input.exchange_rate = found.source === 'fallback' ? 1 : found.rate;
        input.fx_source = found.source === 'fallback' ? null : (found.source === 'manual' ? 'manual' : 'auto');
        input.exchange_rate_date = found.rate_date;
        input.exchange_rate_provider = found.source === 'fallback' ? null : found.source;
      } else {
        input.exchange_rate = 1;
        input.fx_source = null;
        input.exchange_rate_date = null;
        input.exchange_rate_provider = null;
      }
    }
  }
  input.base_amount_cents = Number.isInteger(input._base_amount_cents) ? input._base_amount_cents : Math.round(input.amount_cents * input.exchange_rate);
  await assertOwned(env, user.id, 'accounts', input.account_id);
  if (input.kind === 'transfer') await assertOwned(env, user.id, 'accounts', input.to_account_id);
  await assertOwned(env, user.id, 'categories', input.category_id);
  const [oldAcc, newAcc, oldToAcc, newToAcc] = await Promise.all([
    loadAccount(env, user.id, existing.account_id),
    loadAccount(env, user.id, input.account_id),
    loadAccount(env, user.id, existing.to_account_id),
    loadAccount(env, user.id, input.kind === 'transfer' ? input.to_account_id : null),
  ]);
  if (input.kind === 'reward_credit' && newAcc?.type !== 'credit') throw new HttpError(400, 'reward_credit must be applied to a credit card');
  if (input.kind === 'transfer' && newToAcc && !newToAcc.is_multicurrency && input.to_currency !== newToAcc.currency) {
    throw new HttpError(400, `Destination account currency must be ${newToAcc.currency}; enable multi-currency to receive ${input.to_currency}`);
  }
  if (input.kind === 'transfer' && input.account_id === input.to_account_id &&
      !(newAcc?.is_multicurrency && input.currency !== input.to_currency)) {
    throw new HttpError(400, 'Transfers must use two different accounts unless exchanging currencies within a multi-currency account');
  }

  const stmts = [];
  stmts.push(...balanceStmts(env, user, existing, [oldAcc, oldToAcc], -1, nowIso()));
  stmts.push(
    env.DB.prepare(
      `UPDATE transactions SET kind=?, merchant=?, description=?, amount_cents=?, currency=?, exchange_rate=?, base_amount_cents=?,
         subtotal_cents=?, tax_cents=?, tax_label=?, tip_cents=?, discount_cents=?, account_id=?, category_id=?, payment_method=?,
         occurred_at=?, tags_json=?, status=?, to_account_id=?, to_amount_cents=?, to_currency=?, fx_source=?,
         exchange_rate_date=?, exchange_rate_provider=?, updated_at=? WHERE id=? AND user_id=?`
    ).bind(
      input.kind, input.merchant, input.description, input.amount_cents, input.currency, input.exchange_rate,
      input.base_amount_cents, input.subtotal_cents, input.tax_cents, input.tax_label, input.tip_cents,
      input.discount_cents, input.account_id, input.category_id, input.payment_method, input.occurred_at,
      JSON.stringify(input.tags || []), input.status, input.to_account_id, input.to_amount_cents, input.to_currency,
      input.fx_source, input.exchange_rate_date, input.exchange_rate_provider, nowIso(), id, user.id
    )
  );
  if (input.items !== null) {
    stmts.push(env.DB.prepare('DELETE FROM transaction_items WHERE transaction_id = ? AND user_id = ?').bind(id, user.id));
    stmts.push(...itemStmts(env, user.id, id, input.items));
  }
  stmts.push(...balanceStmts(env, user, input, [newAcc, newToAcc], 1, nowIso()));
  stmts.push(...await estimatedRewardStmts(env, user, id, input, nowIso()));
  await env.DB.batch(stmts);
  return getTransactionFull(env, user.id, id);
}

export async function deleteTransaction(env, user, id) {
  const existing = await env.DB.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!existing) return false;
  const [acc, toAcc, recs] = await Promise.all([
    loadAccount(env, user.id, existing.account_id),
    loadAccount(env, user.id, existing.to_account_id),
    env.DB.prepare('SELECT * FROM receipts WHERE transaction_id = ? AND user_id = ?').bind(id, user.id).all(),
  ]);
  const stmts = [];
  stmts.push(...balanceStmts(env, user, existing, [acc, toAcc], -1, nowIso()));
  stmts.push(
    env.DB.prepare("DELETE FROM reward_events WHERE user_id = ? AND transaction_id = ? AND status = 'estimated'").bind(user.id, id),
    env.DB.prepare("UPDATE reward_events SET transaction_id = NULL WHERE user_id = ? AND transaction_id = ? AND status = 'posted'").bind(user.id, id),
    env.DB.prepare('DELETE FROM transaction_items WHERE transaction_id = ? AND user_id = ?').bind(id, user.id),
    env.DB.prepare('DELETE FROM receipts WHERE transaction_id = ? AND user_id = ?').bind(id, user.id),
    env.DB.prepare('DELETE FROM transactions WHERE id = ? AND user_id = ?').bind(id, user.id)
  );
  await env.DB.batch(stmts);
  await deleteReceiptObjects(env, recs.results);
  return true;
}

// ---------- Queries ----------

function likeEscape(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function buildFilters(url, user) {
  const p = url.searchParams;
  const where = ['t.user_id = ?'];
  const args = [user.id];
  const month = p.get('month');
  if (month) {
    const r = monthRange(month);
    if (!r) throw new HttpError(400, 'month must be YYYY-MM');
    where.push('t.occurred_at >= ? AND t.occurred_at < ?');
    args.push(r[0], r[1]);
  }
  const from = p.get('from');
  const to = p.get('to');
  if (from) {
    if (!isDateStr(from)) throw new HttpError(400, 'from must be YYYY-MM-DD');
    where.push('t.occurred_at >= ?');
    args.push(from);
  }
  if (to) {
    if (!isDateStr(to)) throw new HttpError(400, 'to must be YYYY-MM-DD');
    where.push('t.occurred_at < ?');
    args.push(addDays(to, 1));
  }
  if (p.get('account_id')) { where.push('(t.account_id = ? OR t.to_account_id = ?)'); args.push(p.get('account_id'), p.get('account_id')); }
  if (p.get('category_id')) { where.push('t.category_id = ?'); args.push(p.get('category_id')); }
  if (p.get('kind')) {
    if (!KINDS.includes(p.get('kind'))) throw new HttpError(400, 'kind must be expense, income, transfer, or reward_credit');
    where.push('t.kind = ?');
    args.push(p.get('kind'));
  }
  if (p.get('status')) {
    if (!STATUSES.includes(p.get('status'))) throw new HttpError(400, 'status must be confirmed or pending');
    where.push('t.status = ?');
    args.push(p.get('status'));
  }
  const rs = p.get('reimbursement_status');
  if (rs) {
    if (!['pending', 'submitted', 'reimbursed'].includes(rs)) throw new HttpError(400, 'reimbursement_status must be pending, submitted, or reimbursed');
    where.push('t.reimbursement_status = ?');
    args.push(rs);
  }
  if (p.get('reimbursement_run_id')) { where.push('t.reimbursement_run_id = ?'); args.push(p.get('reimbursement_run_id')); }
  const q = (p.get('q') || '').trim().slice(0, 100);
  if (q) {
    where.push("(t.merchant LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.tags_json LIKE ? ESCAPE '\\')");
    const like = `%${likeEscape(q)}%`;
    args.push(like, like, like);
  }
  return { where: where.join(' AND '), args };
}

const LIST_SELECT = `SELECT t.*, CASE WHEN c.id IS NULL THEN NULL ELSE COALESCE(g.name || ' / ', '') || COALESCE(pc.name || ' / ', '') || c.name END AS category_name,
  c.icon AS category_icon, a.name AS account_name, ta.name AS to_account_name,
  (SELECT COUNT(*) FROM receipts r WHERE r.transaction_id = t.id AND r.user_id = t.user_id) AS receipt_count
  FROM transactions t
  LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
  LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.user_id = c.user_id
  LEFT JOIN category_groups g ON g.id = COALESCE(c.group_id, pc.group_id) AND g.user_id = c.user_id
  LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
  LEFT JOIN accounts ta ON ta.id = t.to_account_id AND ta.user_id = t.user_id`;

async function listTransactions(env, url, user) {
  const { where, args } = buildFilters(url, user);
  const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
  const offset = clampInt(url.searchParams.get('offset'), 0, 1_000_000, 0);
  const [rows, count] = await env.DB.batch([
    env.DB.prepare(`${LIST_SELECT} WHERE ${where} ORDER BY t.occurred_at DESC, t.created_at DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM transactions t WHERE ${where}`).bind(...args),
  ]);
  return json({ transactions: rows.results.map((r) => txView(r)), total: count.results[0].n, limit, offset });
}

const SCALED = (col) => `CAST(ROUND(${col} * exchange_rate) AS INTEGER)`;

async function summary(env, url, user) {
  const month = url.searchParams.get('month') || todayInTz(user.timezone).slice(0, 7);
  const range = monthRange(month);
  if (!range) throw new HttpError(400, 'month must be YYYY-MM');
  const w = "user_id = ? AND occurred_at >= ? AND occurred_at < ? AND status = 'confirmed' AND kind IN ('expense','income')";
  const a = [user.id, range[0], range[1]];
  const [totals, byCat, byAcc, daily, budgets, transfers, catRowsRes, groupRowsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT kind, COUNT(*) AS count, COALESCE(SUM(base_amount_cents),0) AS total_cents,
         COALESCE(SUM(${SCALED('tax_cents')}),0) AS tax_cents, COALESCE(SUM(${SCALED('tip_cents')}),0) AS tip_cents
       FROM transactions WHERE ${w} GROUP BY kind`
    ).bind(...a),
    env.DB.prepare(
       `SELECT t.category_id, COALESCE(g.name || ' / ', '') || COALESCE(pc.name || ' / ', '') || COALESCE(c.name, '未分类') AS name, c.icon, c.color, SUM(t.base_amount_cents) AS total_cents, COUNT(*) AS count
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
       LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.user_id = c.user_id
       LEFT JOIN category_groups g ON g.id = COALESCE(c.group_id, pc.group_id) AND g.user_id = c.user_id
       WHERE t.user_id = ? AND t.occurred_at >= ? AND t.occurred_at < ? AND t.kind = 'expense' AND t.status = 'confirmed'
       GROUP BY t.category_id ORDER BY total_cents DESC`
    ).bind(...a),
    env.DB.prepare(
      `SELECT t.account_id, COALESCE(a.name, '未指定') AS name, SUM(t.base_amount_cents) AS total_cents, COUNT(*) AS count
       FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
       WHERE t.user_id = ? AND t.occurred_at >= ? AND t.occurred_at < ? AND t.kind = 'expense' AND t.status = 'confirmed'
       GROUP BY t.account_id ORDER BY total_cents DESC`
    ).bind(...a),
    env.DB.prepare(
      `SELECT substr(occurred_at, 1, 10) AS date,
         COALESCE(SUM(CASE WHEN kind='expense' THEN base_amount_cents END),0) AS expense_cents,
         COALESCE(SUM(CASE WHEN kind='income' THEN base_amount_cents END),0) AS income_cents
       FROM transactions WHERE ${w} GROUP BY date ORDER BY date`
    ).bind(...a),
    env.DB.prepare("SELECT id, category_id, limit_cents, currency FROM budgets WHERE user_id = ? AND period = 'monthly'").bind(user.id),
    env.DB.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(base_amount_cents), 0) AS total_cents FROM transactions WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ? AND kind = 'transfer' AND status = 'confirmed'").bind(user.id, range[0], range[1]),
    env.DB.prepare(
      `SELECT c.id AS category_id, COALESCE(c.group_id, pc.group_id) AS group_id FROM categories c
       LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.user_id = c.user_id WHERE c.user_id = ?`
    ).bind(user.id),
    env.DB.prepare("SELECT id, name FROM category_groups WHERE user_id = ? AND kind = 'expense'").bind(user.id),
  ]);
  const t = { expense: null, income: null };
  for (const r of totals.results) t[r.kind] = r;
  const exp = t.expense || { total_cents: 0, count: 0, tax_cents: 0, tip_cents: 0 };
  const inc = t.income || { total_cents: 0, count: 0 };
  const totalExpense = exp.total_cents;
  const groupOfCat = Object.fromEntries(catRowsRes.results.map((r) => [r.category_id, r.group_id || null]));
  const groupNames = Object.fromEntries(groupRowsRes.results.map((g) => [g.id, g.name]));
  const byGroupMap = new Map();
  for (const r of byCat.results) {
    const gid = groupNames[groupOfCat[r.category_id]] ? groupOfCat[r.category_id] : null;
    const e = byGroupMap.get(gid) || { group_id: gid, name: gid ? groupNames[gid] : '未分组', total_cents: 0, count: 0, group_budget_cents: null };
    e.total_cents += r.total_cents;
    e.count += r.count;
    byGroupMap.set(gid, e);
  }
  for (const b of budgets.results) {
    if (!b.category_id) continue;
    const gid = groupOfCat[b.category_id];
    const e = gid ? byGroupMap.get(gid) : null;
    if (e) e.group_budget_cents = (e.group_budget_cents || 0) + b.limit_cents;
  }
  const byCategoryGroup = [...byGroupMap.values()].sort((x, y) => y.total_cents - x.total_cents)
    .map((e) => ({ ...e, percent: totalExpense ? Math.round((e.total_cents / totalExpense) * 1000) / 10 : 0 }));
  const spentByCat = Object.fromEntries(byCat.results.map((r) => [r.category_id, r.total_cents]));
  return json({
    month,
    currency: user.default_currency,
    expense_cents: totalExpense,
    income_cents: inc.total_cents,
    net_cents: inc.total_cents - totalExpense,
    tax_cents: exp.tax_cents,
    tip_cents: exp.tip_cents,
    expense_count: exp.count,
    income_count: inc.count,
    transfer_count: transfers.results[0]?.count || 0,
    transfer_cents: transfers.results[0]?.total_cents || 0,
    by_category: byCat.results.map((r) => ({ ...r, percent: totalExpense ? Math.round((r.total_cents / totalExpense) * 1000) / 10 : 0 })),
    by_category_group: byCategoryGroup,
    by_account: byAcc.results,
    daily: daily.results,
    budgets: budgets.results.map((b) => {
      const spent = b.category_id ? spentByCat[b.category_id] || 0 : totalExpense;
      return { ...b, spent_cents: spent, remaining_cents: b.limit_cents - spent };
    }),
  });
}

function csvCell(v, textual = false) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (textual && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // neutralize spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv(env, url, user) {
  const month = url.searchParams.get('month') || todayInTz(user.timezone).slice(0, 7);
  const fake = new URL(url);
  fake.searchParams.set('month', month);
  const { where, args } = buildFilters(fake, user);
  const { results } = await env.DB.prepare(`${LIST_SELECT} WHERE ${where} ORDER BY t.occurred_at ASC LIMIT 50000`).bind(...args).all();
  const header = ['date', 'kind', 'merchant', 'description', 'amount', 'currency', 'exchange_rate', 'base_amount', 'subtotal', 'tax', 'tax_label', 'tip', 'discount', 'to_amount', 'to_currency', 'from_account', 'to_account', 'category', 'payment_method', 'source', 'tags', 'status', 'id', 'reimbursable', 'reimbursement_status', 'reimbursement_run_id', 'reimbursement_confirmation_source', 'reimbursement_confirmed_at'];
  const lines = [header.join(',')];
  for (const r of results) {
    let tags = '';
    try { tags = JSON.parse(r.tags_json).join(' '); } catch { tags = ''; }
    lines.push([
      csvCell(r.occurred_at.replace('T', ' ')), csvCell(r.kind), csvCell(r.merchant, true), csvCell(r.description, true),
      fromCents(r.amount_cents), csvCell(r.currency), r.exchange_rate, fromCents(r.base_amount_cents),
      fromCents(r.subtotal_cents), fromCents(r.tax_cents), csvCell(r.tax_label, true), fromCents(r.tip_cents), fromCents(r.discount_cents),
      fromCents(r.to_amount_cents), csvCell(r.to_currency), csvCell(r.account_name, true), csvCell(r.to_account_name, true), csvCell(r.category_name, true),
      csvCell(r.payment_method, true), csvCell(r.source), csvCell(tags, true), csvCell(r.status), csvCell(r.id),
      csvCell(r.reimbursable ? 1 : 0), csvCell(r.reimbursement_status, true), csvCell(r.reimbursement_run_id, true),
      csvCell(r.reimbursement_confirmation_source, true), csvCell(r.reimbursement_confirmed_at, true),
    ].join(','));
  }
  return new Response('\uFEFF' + lines.join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="jotledger-${month}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}


// ---------- Tag management ----------

function tagList(raw) {
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; }
}

async function tagRows(env, user, matchTag = null) {
  if (matchTag !== null) {
    const needle = `%${likeEscape(JSON.stringify(matchTag))}%`;
    const { results } = await env.DB.prepare(
      "SELECT id, tags_json, kind, status, base_amount_cents FROM transactions WHERE user_id = ? AND tags_json IS NOT NULL AND tags_json != '[]' AND tags_json LIKE ? ESCAPE '\\' LIMIT 50000"
    ).bind(user.id, needle).all();
    return results;
  }
  const { results } = await env.DB.prepare("SELECT id, tags_json, kind, status, base_amount_cents FROM transactions WHERE user_id = ? AND tags_json IS NOT NULL AND tags_json != '[]' LIMIT 50000").bind(user.id).all();
  return results;
}

async function tagRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const method = request.method;
  if (method === 'GET') {
    if (url.pathname !== '/api/tags') return errorResponse(405, 'Use POST');
    const map = new Map();
    for (const r of await tagRows(env, user)) {
      for (const name of new Set(tagList(r.tags_json))) {
        const e = map.get(name) || { name, count: 0, total_cents: 0 };
        e.count++;
        if (r.kind === 'expense' && r.status === 'confirmed') e.total_cents += r.base_amount_cents || 0;
        map.set(name, e);
      }
    }
    return json({ tags: [...map.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) });
  }
  if (method !== 'POST' && method !== 'DELETE') return errorResponse(405, 'Method not allowed');
  if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot manage tags');
  const isRename = method === 'POST';
  if (isRename && url.pathname !== '/api/tags/rename') return errorResponse(404, 'Not found');
  if (!isRename && url.pathname !== '/api/tags') return errorResponse(404, 'Not found');
  let body = {};
  if (isRename || (request.headers.get('content-type') || '').includes('json')) body = await readJson(request);
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const from = clean(isRename ? body.from : (body.name ?? url.searchParams.get('name')));
  const to = isRename ? clean(body.to) : null;
  if (!from || from.length > 40) throw new HttpError(400, 'tag name must be 1-40 characters');
  if (isRename && (!to || to.length > 32 || /[,，#\s]/.test(to) || to === from)) {
    throw new HttpError(400, 'to must be a different tag of 1-32 characters without spaces, commas, or #');
  }
  const now = nowIso();
  const stmts = [];
  for (const r of await tagRows(env, user, from)) {
    const tags = tagList(r.tags_json);
    if (!tags.includes(from)) continue;
    const next = [...new Set(isRename ? tags.map((x) => (x === from ? to : x)) : tags.filter((x) => x !== from))];
    stmts.push(env.DB.prepare('UPDATE transactions SET tags_json = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(JSON.stringify(next), now, r.id, user.id));
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return json({ ok: true, updated: stmts.length });
}

// ---------- Router ----------

export async function handleTransactionRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/summary' && method === 'GET') return summary(env, url, user);
  if (path === '/api/tags' || path === '/api/tags/rename') return tagRoutes(ctx);
  if (path === '/api/export/csv' && method === 'GET') return exportCsv(env, url, user);

  if (path === '/api/transactions') {
    if (method === 'GET') return listTransactions(env, url, user);
    if (method === 'POST') {
      const body = await readJson(request);
      const input = applyBody(baseInput(user), body, user);
      const notices = [];
      if (input.currency === user.default_currency) {
        input.exchange_rate = 1;
      } else if (body.exchange_rate !== undefined && body.exchange_rate !== null && body.exchange_rate !== '') {
        input.fx_source = body.fx_source || 'manual';
      } else {
        const settings = await loadCurrencySettings(env, user);
        if (settings.auto_fx_enabled || settings.manual_rates[`${input.currency}:${user.default_currency}`] || settings.manual_rates[`${user.default_currency}:${input.currency}`]) {
          const found = await getRate(env, user, input.currency, user.default_currency);
          if (found.source !== 'fallback') {
            input.exchange_rate = found.rate;
            input.fx_source = found.source === 'manual' ? 'manual' : 'auto';
            input.exchange_rate_date = found.rate_date;
            input.exchange_rate_provider = found.source;
            if (found.stale) notices.push('汇率来自过期缓存，请确认金额后再保存。');
          } else notices.push('未能取得参考汇率，按 1.0 记录，请核对本位币金额。');
        } else notices.push('自动汇率已关闭，按 1.0 记录；请在保存前填写汇率或稍后核对本位币金额。');
      }
      if (body.source) input.source = str(body.source, 30);
      if (body.idempotency_key) input.idempotency_key = str(body.idempotency_key, 200);
      if (body.account_id === undefined) {
        const def = await env.DB.prepare('SELECT id FROM accounts WHERE user_id = ? AND is_default = 1 AND archived = 0').bind(user.id).first();
        if (def) input.account_id = def.id;
      }
      const { transaction, duplicate } = await createTransaction(env, user, input);
      return json({ transaction, duplicate, notices }, duplicate ? 200 : 201);
    }
    return errorResponse(405, 'Method not allowed');
  }

  const m = /^\/api\/transactions\/([^/]+)$/.exec(path);
  if (m) {
    const id = m[1];
    if (method === 'GET') {
      const tx = await getTransactionFull(env, user.id, id);
      return tx ? json({ transaction: tx }) : errorResponse(404, 'Transaction not found');
    }
    if (method === 'PUT' || method === 'PATCH') {
      const tx = await updateTransaction(env, user, id, await readJson(request));
      return tx ? json({ transaction: tx }) : errorResponse(404, 'Transaction not found');
    }
    if (method === 'DELETE') {
      return (await deleteTransaction(env, user, id)) ? json({ ok: true }) : errorResponse(404, 'Transaction not found');
    }
    return errorResponse(405, 'Method not allowed');
  }
  return null;
}
