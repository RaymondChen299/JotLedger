// CRUD: /api/accounts, /api/categories, /api/budgets (all scoped by user_id).
import {
  json, errorResponse, readJson, uuid, nowIso, pickCents, str, isCurrencyCode, HttpError, clampInt,
  todayInTz, daysInMonth, addDays,
} from '../utils.js';
import { createTransaction } from './transactions.js';
import { getRate, loadCurrencySettings } from '../fx.js';

const ACCOUNT_TYPES = ['cash', 'checking', 'savings', 'credit', 'debit', 'ewallet', 'investment', 'other'];
const CATEGORY_KINDS = ['expense', 'income'];

function boolInt(v) {
  return v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
}

function optInt(v, min, max, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be an integer ${min}-${max}`);
  return n;
}

// ---------- Accounts ----------

function nextDueDate(day, today) {
  if (!day) return null;
  const [year, month] = today.split('-').map(Number);
  const dateFor = (y, m) => `${y}-${String(m).padStart(2, '0')}-${String(Math.min(day, daysInMonth(y, m))).padStart(2, '0')}`;
  let date = dateFor(year, month);
  if (date < today) date = month === 12 ? dateFor(year + 1, 1) : dateFor(year, month + 1);
  return date;
}

function decorateAccount(row, balances, today) {
  const result = { ...row };
  if (row.is_multicurrency) result.balances = balances.filter((b) => b.account_id === row.id);
  if (row.type === 'credit') {
    const debt = Math.max(0, -row.balance_cents);
    const due = nextDueDate(row.payment_due_day || row.billing_day, today);
    const days = due ? Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000) : null;
    result.debt_cents = debt;
    result.available_credit_cents = row.credit_limit_cents == null ? null : Math.max(0, row.credit_limit_cents + row.balance_cents);
    result.utilization_pct = row.credit_limit_cents > 0 ? Math.round((debt / row.credit_limit_cents) * 1000) / 10 : null;
    result.next_due_date = due;
    result.days_until_due = days;
    result.alerts = [
      ...(result.utilization_pct !== null && result.utilization_pct >= 80 ? ['high_utilization'] : []),
      ...(debt > 0 && days !== null && days <= 3 ? ['due_soon'] : []),
    ];
  } else {
    result.low_balance_alert = row.low_balance_alert_cents != null && row.balance_cents < row.low_balance_alert_cents;
    const rate = Number(row.annual_interest_rate || 0) / 100;
    if (row.interest_enabled && rate > 0 && row.balance_cents > 0) {
      result.estimated_monthly_interest_cents = row.interest_compounding === 'daily'
        ? Math.round(row.balance_cents * (Math.pow(1 + rate / 365, 30) - 1))
        : Math.round(row.balance_cents * rate / 12);
      result.estimated_yearly_interest_cents = row.interest_compounding === 'daily'
        ? Math.round(row.balance_cents * (Math.pow(1 + rate / 365, 365) - 1))
        : row.interest_compounding === 'monthly'
          ? Math.round(row.balance_cents * (Math.pow(1 + rate / 12, 12) - 1))
          : Math.round(row.balance_cents * rate);
    }
  }
  return result;
}

async function decoratedAccounts(db, rows, user) {
  const { results: balances } = await db.prepare('SELECT account_id, currency, balance_cents, updated_at FROM account_balances WHERE user_id = ?').bind(user.id).all();
  const today = todayInTz(user.timezone);
  return rows.map((row) => decorateAccount(row, balances, today));
}

function currencyField(value, fallback) {
  const c = value === undefined ? fallback : String(value || '').toUpperCase();
  if (!isCurrencyCode(c)) throw new HttpError(400, 'invalid currency');
  return c;
}

async function allowedRate(env, user, from, to) {
  if (from === to) return { rate: 1, source: 'same', rate_date: null, stale: false };
  const settings = await loadCurrencySettings(env, user);
  const hasManual = settings.manual_rates[`${from}:${to}`] || settings.manual_rates[`${to}:${from}`];
  if (!settings.auto_fx_enabled && !hasManual) return { rate: 1, source: 'fallback', rate_date: null, stale: true };
  return getRate(env, user, from, to);
}

async function validateAccountLinks(db, userId, account) {
  if (account.type !== 'credit' && account.autopay_enabled) throw new HttpError(400, 'autopay is only available for credit accounts');
  if (account.type === 'credit' && account.interest_enabled) throw new HttpError(400, 'interest posting is only available for non-credit accounts');
  if (!['full', 'fixed'].includes(account.autopay_mode)) throw new HttpError(400, 'autopay_mode must be full or fixed');
  if (!['daily', 'monthly', 'yearly'].includes(account.interest_compounding)) throw new HttpError(400, 'invalid interest_compounding');
  if (account.annual_interest_rate != null && (!Number.isFinite(Number(account.annual_interest_rate)) || account.annual_interest_rate < 0 || account.annual_interest_rate > 100)) {
    throw new HttpError(400, 'annual_interest_rate must be between 0 and 100');
  }
  if (account.autopay_mode === 'fixed' && account.autopay_enabled && (!Number.isInteger(account.autopay_fixed_cents) || account.autopay_fixed_cents <= 0)) {
    throw new HttpError(400, 'autopay_fixed must be greater than 0 for fixed autopay');
  }
  if (account.autopay_enabled && !account.autopay_source_account_id) throw new HttpError(400, 'autopay_source_account_id is required when autopay is enabled');
  if (account.autopay_enabled && !account.payment_due_day && !account.billing_day) throw new HttpError(400, 'payment_due_day or billing_day is required when autopay is enabled');
  if (account.interest_enabled && !(Number(account.annual_interest_rate) > 0)) throw new HttpError(400, 'annual_interest_rate must be positive when interest is enabled');
  if (account.autopay_source_account_id) {
    const source = await db.prepare('SELECT id, type FROM accounts WHERE id = ? AND user_id = ?').bind(account.autopay_source_account_id, userId).first();
    if (!source || source.id === account.id || source.type === 'credit') throw new HttpError(400, 'autopay_source_account_id must be another non-credit account owned by this user');
  }
}

function accountInput(body, current, user) {
  const account = { ...current };
  if (body.name !== undefined) account.name = str(body.name, 60);
  if (!account.name) throw new HttpError(400, 'name is required');
  if (body.type !== undefined) {
    if (!ACCOUNT_TYPES.includes(body.type)) throw new HttpError(400, 'invalid account type');
    account.type = body.type;
  } else if (!current) account.type = 'other';
  if (body.currency !== undefined || !current) account.currency = currencyField(body.currency, user.default_currency);
  for (const field of ['institution', 'card_brand']) if (body[field] !== undefined) account[field] = str(body[field], field === 'institution' ? 60 : 30);
  if (account.card_brand) account.card_brand = account.card_brand.toLowerCase();
  if (body.last4 !== undefined || !current) {
    account.last4 = str(body.last4, 4);
    if (account.last4 && !/^\d{1,4}$/.test(account.last4)) throw new HttpError(400, 'last4 must be digits');
  }
  for (const [field, input] of [['balance_cents', 'balance'], ['credit_limit_cents', 'credit_limit'], ['low_balance_alert_cents', 'low_balance_alert'], ['autopay_fixed_cents', 'autopay_fixed']]) {
    const value = pickCents(body, input);
    if (value !== undefined) account[field] = value;
  }
  for (const [field, label] of [['billing_day', 'billing_day'], ['payment_due_day', 'payment_due_day'], ['interest_payout_day', 'interest_payout_day']]) {
    const value = optInt(body[field], 1, 31, label);
    if (value !== undefined) account[field] = value;
  }
  for (const [field, fallback] of [['is_default', 0], ['archived', 0], ['is_multicurrency', 0], ['autopay_enabled', 0], ['interest_enabled', 0]]) {
    if (body[field] !== undefined || !current) account[field] = body[field] === undefined ? fallback : boolInt(body[field]);
  }
  account.institution ??= null;
  account.card_brand ??= null;
  if (body.autopay_mode !== undefined || !current) account.autopay_mode = body.autopay_mode || 'full';
  if (body.autopay_source_account_id !== undefined || !current) account.autopay_source_account_id = str(body.autopay_source_account_id, 64);
  if (body.annual_interest_rate !== undefined || !current) {
    account.annual_interest_rate = body.annual_interest_rate === '' || body.annual_interest_rate === null || body.annual_interest_rate === undefined
      ? null : Number(body.annual_interest_rate);
  }
  if (body.interest_compounding !== undefined || !current) account.interest_compounding = body.interest_compounding || 'monthly';
  account.balance_cents = account.balance_cents ?? 0;
  if (account.credit_limit_cents != null && account.credit_limit_cents < 0) throw new HttpError(400, 'credit_limit must not be negative');
  if (account.low_balance_alert_cents != null && account.low_balance_alert_cents < 0) throw new HttpError(400, 'low_balance_alert must not be negative');
  return account;
}

async function accounts(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const all = new URL(request.url).searchParams.get('include_archived') === '1';
    const { results } = await db.prepare(
      `SELECT * FROM accounts WHERE user_id = ? ${all ? '' : 'AND archived = 0'} ORDER BY is_default DESC, created_at`
    ).bind(user.id).all();
    return json({ accounts: await decoratedAccounts(db, results, user) });
  }

  if (m === 'POST' && !id) {
    const b = await readJson(request);
    const account = accountInput(b, null, user);
    const now = nowIso();
    const aid = uuid();
    account.id = aid;
    await validateAccountLinks(db, user.id, account);
    const stmts = [];
    if (account.is_default) stmts.push(db.prepare('UPDATE accounts SET is_default = 0 WHERE user_id = ?').bind(user.id));
    stmts.push(db.prepare(
      `INSERT INTO accounts (id, user_id, name, type, currency, institution, last4, balance_cents, credit_limit_cents, billing_day,
         is_default, archived, created_at, updated_at, card_brand, is_multicurrency, low_balance_alert_cents, payment_due_day,
         autopay_enabled, autopay_mode, autopay_fixed_cents, autopay_source_account_id, interest_enabled, annual_interest_rate,
         interest_compounding, interest_payout_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(aid, user.id, account.name, account.type, account.currency, account.institution, account.last4, account.balance_cents,
      account.credit_limit_cents ?? null, account.billing_day ?? null, account.is_default, account.archived, now, now, account.card_brand ?? null,
      account.is_multicurrency, account.low_balance_alert_cents ?? null, account.payment_due_day ?? null, account.autopay_enabled,
      account.autopay_mode, account.autopay_fixed_cents ?? null, account.autopay_source_account_id ?? null, account.interest_enabled,
      account.annual_interest_rate ?? null, account.interest_compounding, account.interest_payout_day ?? null));
    if (account.is_multicurrency) stmts.push(db.prepare(
      'INSERT INTO account_balances (account_id, user_id, currency, balance_cents, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(aid, user.id, account.currency, account.balance_cents, now));
    await db.batch(stmts);
    const row = decorateAccount(await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(aid, user.id).first(), [], todayInTz(user.timezone));
    return json({ account: row }, 201);
  }

  if (id) {
    const row = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return errorResponse(404, 'Account not found');
    if (m === 'GET') {
      const [account] = await decoratedAccounts(db, [row], user);
      return json({ account });
    }
    if (m === 'PUT' || m === 'PATCH') {
      const b = await readJson(request);
      const next = accountInput(b, row, user);
      next.id = id;
      await validateAccountLinks(db, user.id, next);
      if (next.currency !== row.currency) {
        const used = await db.prepare('SELECT 1 FROM transactions WHERE user_id = ? AND (account_id = ? OR to_account_id = ?) LIMIT 1').bind(user.id, id, id).first();
        if (used) throw new HttpError(400, 'account currency cannot change after transactions exist');
        if (row.is_multicurrency) throw new HttpError(400, 'disable multi-currency before changing the account currency');
      }
      if (row.is_multicurrency && !next.is_multicurrency) {
        const other = await db.prepare('SELECT 1 FROM account_balances WHERE account_id = ? AND user_id = ? AND currency <> ? AND balance_cents <> 0 LIMIT 1')
          .bind(id, user.id, row.currency).first();
        if (other) throw new HttpError(400, 'cannot disable multi-currency while foreign balances remain');
      }
      const stmts = [];
      if (next.is_default && !row.is_default) stmts.push(db.prepare('UPDATE accounts SET is_default = 0 WHERE user_id = ?').bind(user.id));
      stmts.push(db.prepare(
        `UPDATE accounts SET name=?, type=?, currency=?, institution=?, last4=?, balance_cents=?, credit_limit_cents=?,
           billing_day=?, is_default=?, archived=?, card_brand=?, is_multicurrency=?, low_balance_alert_cents=?, payment_due_day=?,
           autopay_enabled=?, autopay_mode=?, autopay_fixed_cents=?, autopay_source_account_id=?, interest_enabled=?, annual_interest_rate=?,
           interest_compounding=?, interest_payout_day=?, updated_at=? WHERE id=? AND user_id=?`
      ).bind(next.name, next.type, next.currency, next.institution, next.last4, next.balance_cents, next.credit_limit_cents,
        next.billing_day, next.is_default, next.archived, next.card_brand, next.is_multicurrency, next.low_balance_alert_cents,
        next.payment_due_day, next.autopay_enabled, next.autopay_mode, next.autopay_fixed_cents, next.autopay_source_account_id,
        next.interest_enabled, next.annual_interest_rate, next.interest_compounding, next.interest_payout_day, nowIso(), id, user.id));
      if (next.is_multicurrency) stmts.push(db.prepare(
        `INSERT OR IGNORE INTO account_balances (account_id, user_id, currency, balance_cents, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(id, user.id, next.currency, next.balance_cents, nowIso()));
      if (row.is_multicurrency && !next.is_multicurrency) {
        stmts.push(db.prepare('DELETE FROM account_balances WHERE account_id = ? AND user_id = ?').bind(id, user.id));
      }
      if (next.is_multicurrency && (b.balance !== undefined || b.balance_cents !== undefined)) {
        stmts.push(db.prepare(
          `INSERT INTO account_balances (account_id, user_id, currency, balance_cents, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (account_id, currency) DO UPDATE SET balance_cents = excluded.balance_cents, updated_at = excluded.updated_at
           WHERE account_balances.user_id = excluded.user_id`
        ).bind(id, user.id, next.currency, next.balance_cents, nowIso()));
      }
      await db.batch(stmts);
      const [saved] = await decoratedAccounts(db, [await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first()], user);
      return json({ account: saved });
    }
    if (m === 'DELETE') {
      const used = await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE (account_id = ? OR to_account_id = ?) AND user_id = ?').bind(id, id, user.id).first();
      const rewarded = await db.prepare('SELECT COUNT(*) AS n FROM reward_events WHERE card_account_id = ? AND user_id = ?').bind(id, user.id).first();
      const unlinkCashbackDestination = db.prepare(
        "UPDATE card_reward_settings SET cash_destination = 'manual', destination_account_id = NULL, updated_at = ? WHERE destination_account_id = ? AND user_id = ?"
      ).bind(nowIso(), id, user.id);
      if (used.n > 0 || rewarded.n > 0) {
        await db.batch([
          db.prepare('UPDATE accounts SET archived = 1, is_default = 0, updated_at = ? WHERE id = ? AND user_id = ?').bind(nowIso(), id, user.id),
          db.prepare('UPDATE accounts SET autopay_source_account_id = NULL, autopay_enabled = 0, updated_at = ? WHERE autopay_source_account_id = ? AND user_id = ?').bind(nowIso(), id, user.id),
          unlinkCashbackDestination,
        ]);
        return json({ ok: true, archived: true });
      }
      await db.batch([
        db.prepare('UPDATE recurring_rules SET account_id = NULL WHERE account_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('UPDATE accounts SET autopay_source_account_id = NULL, autopay_enabled = 0, updated_at = ? WHERE autopay_source_account_id = ? AND user_id = ?').bind(nowIso(), id, user.id),
        unlinkCashbackDestination,
        db.prepare('DELETE FROM card_reward_settings WHERE account_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM account_identifiers WHERE account_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM account_balances WHERE account_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id),
      ]);
      return json({ ok: true, archived: false });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

async function accountAction(ctx, id, action) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const account = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!account) return errorResponse(404, 'Account not found');
  if (action === 'balances') {
    if (request.method === 'GET') {
      if (!account.is_multicurrency) throw new HttpError(400, 'account is not multi-currency');
      const { results } = await db.prepare('SELECT currency, balance_cents, updated_at FROM account_balances WHERE account_id = ? AND user_id = ? ORDER BY currency').bind(id, user.id).all();
      return json({ balances: results });
    }
    if (request.method !== 'PUT') return errorResponse(405, 'Method not allowed');
    if (!account.is_multicurrency) throw new HttpError(400, 'account is not multi-currency');
    const body = await readJson(request);
    const entries = Array.isArray(body.balances) ? body.balances : [body];
    if (!entries.length || entries.length > 50) throw new HttpError(400, 'balances must contain 1-50 entries');
    const seen = new Set();
    const stmts = [];
    for (const entry of entries) {
      const currency = currencyField(entry.currency, null);
      const balance = pickCents(entry, 'balance');
      if (!Number.isInteger(balance)) throw new HttpError(400, 'balance is required');
      if (seen.has(currency)) throw new HttpError(400, 'duplicate currency');
      seen.add(currency);
      const now = nowIso();
      stmts.push(db.prepare(
        `INSERT INTO account_balances (account_id, user_id, currency, balance_cents, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account_id, currency) DO UPDATE SET balance_cents = excluded.balance_cents, updated_at = excluded.updated_at
         WHERE account_balances.user_id = excluded.user_id`
      ).bind(id, user.id, currency, balance, now));
      if (currency === account.currency) stmts.push(db.prepare('UPDATE accounts SET balance_cents = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(balance, now, id, user.id));
    }
    await db.batch(stmts);
    const { results } = await db.prepare('SELECT currency, balance_cents, updated_at FROM account_balances WHERE account_id = ? AND user_id = ? ORDER BY currency').bind(id, user.id).all();
    return json({ balances: results });
  }
  if (request.method !== 'POST') return errorResponse(405, 'Method not allowed');
  const body = await readJson(request);
  if (action === 'repay') {
    if (account.type !== 'credit') throw new HttpError(400, 'repay is only available for credit accounts');
    const sourceId = str(body.source_account_id, 64) || account.autopay_source_account_id;
    const source = sourceId ? await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ? AND archived = 0').bind(sourceId, user.id).first() : null;
    if (!source || source.type === 'credit' || source.id === account.id) throw new HttpError(400, 'a valid non-credit source_account_id is required');
    const debt = Math.max(0, -account.balance_cents);
    const cardAmount = pickCents(body, 'amount') ?? debt;
    if (!Number.isInteger(cardAmount) || cardAmount <= 0 || cardAmount > debt) throw new HttpError(400, 'repayment amount must be positive and no greater than current debt');
    const pair = await allowedRate(env, user, account.currency, source.currency);
    if (pair.source === 'fallback') throw new HttpError(400, 'exchange rate unavailable for repayment');
    const sourceAmount = source.currency === account.currency ? cardAmount : Math.round(cardAmount * pair.rate);
    const base = await allowedRate(env, user, source.currency, user.default_currency);
    if (base.source === 'fallback') throw new HttpError(400, 'base currency exchange rate unavailable');
    const result = await createTransaction(env, user, {
      kind: 'transfer', merchant: `偿还 ${account.name}`, amount_cents: sourceAmount, currency: source.currency,
      exchange_rate: base.rate, account_id: source.id, to_account_id: account.id, to_amount_cents: cardAmount,
      to_currency: account.currency, source: 'repayment', idempotency_key: str(body.idempotency_key, 200) || `repay:${account.id}:${uuid()}`,
      occurred_at: body.occurred_at,
    });
    return json({ ...result, transfer: true }, result.duplicate ? 200 : 201);
  }
  if (action === 'post-interest') {
    if (account.type === 'credit' || !account.interest_enabled) throw new HttpError(400, 'interest is not enabled for this account');
    if (body.month !== undefined && (typeof body.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.month))) {
      throw new HttpError(400, 'month must be YYYY-MM');
    }
    const month = body.month || todayInTz(user.timezone).slice(0, 7);
    const amount = pickCents(body, 'amount');
    const amountCents = amount === undefined ? interestFor(account, month) : amount;
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new HttpError(400, 'interest amount must be positive');
    const date = `${month}-${String(Math.min(account.interest_payout_day || daysInMonth(...month.split('-').map(Number)), daysInMonth(...month.split('-').map(Number)))).padStart(2, '0')}T09:00:00`;
    const fx = await allowedRate(env, user, account.currency, user.default_currency);
    if (fx.source === 'fallback') throw new HttpError(400, 'base currency exchange rate unavailable');
    const category = await db.prepare("SELECT id FROM categories WHERE user_id = ? AND kind = 'income' AND (name LIKE '%利息%' OR name LIKE '%投资收益%' OR name_en LIKE '%interest%') ORDER BY sort_order LIMIT 1").bind(user.id).first();
    const result = await createTransaction(env, user, {
      kind: 'income', merchant: `利息收入 - ${account.name}`, amount_cents: amountCents, currency: account.currency,
      exchange_rate: fx.rate, account_id: account.id, category_id: category?.id || null, occurred_at: body.occurred_at || date,
      source: 'interest', idempotency_key: `interest:${account.id}:${month}`, tags: ['interest'],
    });
    await db.prepare('UPDATE accounts SET last_interest_month = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(month, nowIso(), id, user.id).run();
    return json(result, result.duplicate ? 200 : 201);
  }
  return errorResponse(404, 'Unknown account action');
}

function interestFor(account, month) {
  const [year, mon] = month.split('-').map(Number);
  const dim = daysInMonth(year, mon);
  const rate = Number(account.annual_interest_rate || 0) / 100;
  if (account.interest_compounding === 'yearly') return mon === 12 ? Math.round(account.balance_cents * rate) : 0;
  if (account.interest_compounding === 'daily') return Math.round(account.balance_cents * (Math.pow(1 + rate / 365, dim) - 1));
  return Math.round(account.balance_cents * rate / 12);
}

export async function processDueCreditAutopay(env) {
  const stats = { checked: 0, created: 0, skipped: 0, errors: 0 };
  const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE type = 'credit' AND archived = 0 AND autopay_enabled = 1 AND autopay_source_account_id IS NOT NULL").all();
  for (const card of results) {
    try {
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(card.user_id).first();
      if (!user) continue;
      stats.checked++;
      const today = todayInTz(user.timezone);
      const month = today.slice(0, 7);
      const day = card.payment_due_day || card.billing_day;
      if (!day || card.last_autopay_month === month || today < nextDueDate(day, `${month}-01`)) { stats.skipped++; continue; }
      const debt = Math.max(0, -card.balance_cents);
      if (!debt) {
        await env.DB.prepare('UPDATE accounts SET last_autopay_month = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(month, nowIso(), card.id, user.id).run();
        stats.skipped++;
        continue;
      }
      const source = await env.DB.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ? AND archived = 0 AND type <> \'credit\'').bind(card.autopay_source_account_id, user.id).first();
      if (!source) { stats.skipped++; continue; }
      const cardToSource = await allowedRate(env, user, card.currency, source.currency);
      if (cardToSource.source === 'fallback') { stats.skipped++; continue; }
      const repay = card.autopay_mode === 'fixed' && card.autopay_fixed_cents > 0 ? Math.min(debt, card.autopay_fixed_cents) : debt;
      const sourceAmount = Math.round(repay * cardToSource.rate);
      const base = await allowedRate(env, user, source.currency, user.default_currency);
      if (base.source === 'fallback') { stats.skipped++; continue; }
      const result = await createTransaction(env, user, {
        kind: 'transfer', merchant: `自动还款 - ${card.name}`, amount_cents: sourceAmount, currency: source.currency,
        exchange_rate: base.rate, account_id: source.id, to_account_id: card.id, to_amount_cents: repay, to_currency: card.currency,
        source: 'autopay', idempotency_key: `autopay:${card.id}:${month}`, occurred_at: `${nextDueDate(day, `${month}-01`)}T09:00:00`, tags: ['autopay'],
      });
      await env.DB.prepare('UPDATE accounts SET last_autopay_month = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(month, nowIso(), card.id, user.id).run();
      if (result.duplicate) stats.skipped++; else stats.created++;
    } catch (e) {
      stats.errors++;
      console.log(JSON.stringify({ level: 'error', msg: 'credit autopay failed', account_id: card.id, err: String(e && e.message) }));
    }
  }
  return stats;
}

export async function processDueSavingsInterest(env) {
  const stats = { checked: 0, created: 0, skipped: 0, errors: 0 };
  const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE type <> 'credit' AND archived = 0 AND interest_enabled = 1 AND annual_interest_rate > 0").all();
  for (const account of results) {
    try {
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(account.user_id).first();
      if (!user) continue;
      stats.checked++;
      const today = todayInTz(user.timezone);
      const month = today.slice(0, 7);
      if (account.last_interest_month === month) { stats.skipped++; continue; }
      const [year, mon] = month.split('-').map(Number);
      const dim = daysInMonth(year, mon);
      const payoutDay = Math.min(account.interest_payout_day || dim, dim);
      const payoutDate = `${month}-${String(payoutDay).padStart(2, '0')}`;
      if (today < payoutDate || (account.interest_compounding === 'yearly' && mon !== 12)) { stats.skipped++; continue; }
      const interestCents = interestFor(account, month);
      if (interestCents <= 0) {
        await env.DB.prepare('UPDATE accounts SET last_interest_month = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(month, nowIso(), account.id, user.id).run();
        stats.skipped++;
        continue;
      }
      const fx = await allowedRate(env, user, account.currency, user.default_currency);
      if (fx.source === 'fallback') { stats.skipped++; continue; }
      const category = await env.DB.prepare("SELECT id FROM categories WHERE user_id = ? AND kind = 'income' AND (name LIKE '%利息%' OR name LIKE '%投资收益%' OR name_en LIKE '%interest%') ORDER BY sort_order LIMIT 1").bind(user.id).first();
      const result = await createTransaction(env, user, {
        kind: 'income', merchant: `利息收入 - ${account.name}`, amount_cents: interestCents, currency: account.currency,
        exchange_rate: fx.rate, account_id: account.id, category_id: category?.id || null, occurred_at: `${payoutDate}T09:00:00`,
        source: 'interest', idempotency_key: `interest:${account.id}:${month}`, tags: ['interest'],
      });
      await env.DB.prepare('UPDATE accounts SET last_interest_month = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(month, nowIso(), account.id, user.id).run();
      if (result.duplicate) stats.skipped++; else stats.created++;
    } catch (e) {
      stats.errors++;
      console.log(JSON.stringify({ level: 'error', msg: 'savings interest failed', account_id: account.id, err: String(e && e.message) }));
    }
  }
  return stats;
}

// ---------- Categories ----------

async function categories(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT c.*, g.name AS group_name FROM categories c
       LEFT JOIN category_groups g ON g.id = c.group_id AND g.user_id = c.user_id
       WHERE c.user_id = ? ORDER BY c.kind, g.sort_order, c.sort_order, c.created_at`
    ).bind(user.id).all();
    return json({ categories: results });
  }
  if (!id && m === 'POST') {
    const b = await readJson(request);
    const name = str(b.name, 40);
    if (!name) throw new HttpError(400, 'name is required');
    const kind = CATEGORY_KINDS.includes(b.kind) ? b.kind : 'expense';
    const parentId = str(b.parent_id, 64);
    const groupId = str(b.group_id, 64);
    const tipExpected = boolInt(b.tip_expected);
    if (parentId) {
      const parent = await db.prepare('SELECT id, kind, group_id, parent_id FROM categories WHERE id = ? AND user_id = ?').bind(parentId, user.id).first();
      if (!parent || parent.kind !== kind || parent.parent_id) throw new HttpError(400, 'parent_id must be a top-level category of the same kind');
    }
    if (groupId) {
      const group = await db.prepare('SELECT id, kind FROM category_groups WHERE id = ? AND user_id = ?').bind(groupId, user.id).first();
      if (!group || group.kind !== kind) throw new HttpError(400, 'group_id must be a category group of the same kind');
    }
    const max = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories WHERE user_id = ?').bind(user.id).first();
    const cid = uuid();
    await db.prepare(
      `INSERT INTO categories (id, user_id, name, name_en, kind, icon, color, parent_id, sort_order, created_at, group_id, tip_expected)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(cid, user.id, name, str(b.name_en, 40), kind, str(b.icon, 8), str(b.color, 9), parentId, max.m + 1, nowIso(), groupId, tipExpected).run();
    return json({ category: await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?').bind(cid, user.id).first() }, 201);
  }
  if (id) {
    const row = await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return errorResponse(404, 'Category not found');
    if (m === 'GET') return json({ category: row });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await readJson(request);
      const next = { ...row };
      if (b.name !== undefined) { next.name = str(b.name, 40); if (!next.name) throw new HttpError(400, 'name is required'); }
      if (b.name_en !== undefined) next.name_en = str(b.name_en, 40);
      if (b.kind !== undefined && CATEGORY_KINDS.includes(b.kind)) next.kind = b.kind;
      if (b.icon !== undefined) next.icon = str(b.icon, 8);
      if (b.color !== undefined) next.color = str(b.color, 9);
      if (b.tip_expected !== undefined) next.tip_expected = boolInt(b.tip_expected);
      if (b.group_id !== undefined) {
        next.group_id = str(b.group_id, 64);
        if (next.group_id) {
          const group = await db.prepare('SELECT kind FROM category_groups WHERE id = ? AND user_id = ?').bind(next.group_id, user.id).first();
          if (!group || group.kind !== next.kind || next.parent_id) throw new HttpError(400, 'group_id is only allowed on top-level categories of the same kind');
        }
      }
      if (b.parent_id !== undefined) next.parent_id = b.parent_id === id ? null : str(b.parent_id, 64);
      if (b.sort_order !== undefined) next.sort_order = clampInt(b.sort_order, -100000, 100000, row.sort_order);
      if (next.parent_id) {
        const parent = await db.prepare('SELECT id, kind, parent_id FROM categories WHERE id = ? AND user_id = ?').bind(next.parent_id, user.id).first();
        if (!parent || parent.kind !== next.kind || parent.parent_id) throw new HttpError(400, 'parent_id must be a top-level category of the same kind');
        next.group_id = null;
      }
      await db.prepare(
        'UPDATE categories SET name=?, name_en=?, kind=?, icon=?, color=?, parent_id=?, sort_order=?, group_id=?, tip_expected=? WHERE id=? AND user_id=?'
      ).bind(next.name, next.name_en, next.kind, next.icon, next.color, next.parent_id, next.sort_order, next.group_id, next.tip_expected, id, user.id).run();
      return json({ category: await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?').bind(id, user.id).first() });
    }
    if (m === 'DELETE') {
      await db.batch([
        db.prepare('UPDATE transactions SET category_id = NULL WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('UPDATE recurring_rules SET category_id = NULL WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM budgets WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('UPDATE categories SET parent_id = NULL, group_id = ? WHERE parent_id = ? AND user_id = ?').bind(row.group_id, id, user.id),
        db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').bind(id, user.id),
      ]);
      return json({ ok: true });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

// ---------- Budgets ----------

async function budgets(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT b.*, CASE WHEN c.id IS NULL THEN NULL ELSE COALESCE(g.name || ' / ', '') || COALESCE(pc.name || ' / ', '') || c.name END AS category_name
       FROM budgets b LEFT JOIN categories c ON c.id = b.category_id AND c.user_id = b.user_id
       LEFT JOIN categories pc ON pc.id = c.parent_id AND pc.user_id = c.user_id
       LEFT JOIN category_groups g ON g.id = COALESCE(c.group_id, pc.group_id) AND g.user_id = c.user_id
       WHERE b.user_id = ? ORDER BY b.created_at`
    ).bind(user.id).all();
    return json({ budgets: results });
  }
  if (!id && m === 'POST') {
    const b = await readJson(request);
    const limit = pickCents(b, 'limit');
    if (!limit || limit <= 0) throw new HttpError(400, 'limit must be greater than 0');
    const categoryId = str(b.category_id, 64);
    if (categoryId) {
      const c = await db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?').bind(categoryId, user.id).first();
      if (!c) throw new HttpError(400, 'category_id not found');
    }
    const currency = b.currency ? String(b.currency).toUpperCase() : user.default_currency;
    if (!isCurrencyCode(currency)) throw new HttpError(400, 'invalid currency');
    const now = nowIso();
    // One monthly budget per category (null category = overall): upsert.
    const existing = await db.prepare(
      "SELECT id FROM budgets WHERE user_id = ? AND period = 'monthly' AND COALESCE(category_id,'') = COALESCE(?,'')"
    ).bind(user.id, categoryId).first();
    if (existing) {
      await db.prepare('UPDATE budgets SET limit_cents=?, currency=?, updated_at=? WHERE id=? AND user_id=?')
        .bind(limit, currency, now, existing.id, user.id).run();
      return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').bind(existing.id, user.id).first() });
    }
    const bid = uuid();
    await db.prepare(
      `INSERT INTO budgets (id, user_id, category_id, period, limit_cents, currency, created_at, updated_at)
       VALUES (?, ?, ?, 'monthly', ?, ?, ?, ?)`
    ).bind(bid, user.id, categoryId, limit, currency, now, now).run();
    return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').bind(bid, user.id).first() }, 201);
  }
  if (id) {
    const row = await db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return errorResponse(404, 'Budget not found');
    if (m === 'GET') return json({ budget: row });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await readJson(request);
      const limit = pickCents(b, 'limit');
      if (limit !== undefined && (!limit || limit <= 0)) throw new HttpError(400, 'limit must be greater than 0');
      const currency = b.currency ? String(b.currency).toUpperCase() : row.currency;
      if (!isCurrencyCode(currency)) throw new HttpError(400, 'invalid currency');
      await db.prepare('UPDATE budgets SET limit_cents=?, currency=?, updated_at=? WHERE id=? AND user_id=?')
        .bind(limit ?? row.limit_cents, currency, nowIso(), id, user.id).run();
      return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').bind(id, user.id).first() });
    }
    if (m === 'DELETE') {
      await db.prepare('DELETE FROM budgets WHERE id = ? AND user_id = ?').bind(id, user.id).run();
      return json({ ok: true });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

export async function handleAccountRoutes(ctx) {
  const action = /^\/api\/accounts\/([^/]+)\/(balances|repay|post-interest)$/.exec(ctx.url.pathname);
  if (action) return accountAction(ctx, action[1], action[2]);
  const m = /^\/api\/(accounts|categories|budgets)(?:\/([^/]+))?$/.exec(ctx.url.pathname);
  if (!m) return null;
  const [, kind, id] = m;
  if (kind === 'accounts') return accounts(ctx, id);
  if (kind === 'categories') return categories(ctx, id);
  return budgets(ctx, id);
}
