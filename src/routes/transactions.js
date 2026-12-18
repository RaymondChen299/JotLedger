// Transactions: core create/update/delete (balance-aware), list/detail, summary, CSV export.
import {
  json, errorResponse, readJson, uuid, nowIso, pickCents, fromCents, parseTags, str, clampInt,
  normalizeOccurredAt, monthRange, addDays, todayInTz, isCurrencyCode, HttpError, isDateStr,
} from '../utils.js';
import { receiptView, deleteReceiptObjects, receiptInsertStmt } from '../storage.js';

const KINDS = ['expense', 'income'];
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
    `SELECT t.*, c.name AS category_name, c.icon AS category_icon, a.name AS account_name
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
     LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
     WHERE t.id = ? AND t.user_id = ?`
  ).bind(id, userId).first();
  if (!row) return null;
  const [items, receipts] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, quantity, unit_price_cents, total_cents, category_hint FROM transaction_items WHERE transaction_id = ? AND user_id = ? ORDER BY rowid').bind(id, userId),
    env.DB.prepare('SELECT * FROM receipts WHERE transaction_id = ? AND user_id = ? ORDER BY created_at').bind(id, userId),
  ]);
  return { ...txView(row, { withRaw: true }), items: items.results, receipts: receipts.results.map(receiptView) };
}

// ---------- Input normalization ----------

function baseInput(user) {
  return {
    kind: 'expense', merchant: null, description: null, amount_cents: null, currency: user.default_currency,
    exchange_rate: 1.0, subtotal_cents: null, tax_cents: null, tax_label: null, tip_cents: null, discount_cents: null,
    account_id: null, category_id: null, payment_method: null, occurred_at: null, source: 'manual',
    idempotency_key: null, tags: [], raw_input: null, ai_confidence: null, status: 'confirmed', items: null,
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
    if (!KINDS.includes(body.kind)) throw new HttpError(400, 'kind must be expense or income');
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

function balanceDelta(input, account, baseCurrency) {
  if (!account || input.status === 'pending') return null;
  const sign = input.kind === 'income' ? 1 : -1;
  if (account.currency === input.currency) return sign * input.amount_cents;
  if (account.currency === baseCurrency) return sign * input.base_amount_cents;
  return null;
}

function balanceStmt(env, userId, accountId, delta) {
  return env.DB.prepare('UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(delta, nowIso(), accountId, userId);
}

async function loadAccount(env, userId, id) {
  if (!id) return null;
  return env.DB.prepare('SELECT id, currency FROM accounts WHERE id = ? AND user_id = ?').bind(id, userId).first();
}

async function assertOwned(env, userId, table, id) {
  if (!id) return;
  const r = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, userId).first();
  if (!r) throw new HttpError(400, `${table === 'accounts' ? 'account_id' : 'category_id'} not found`);
}

function finalize(input, user) {
  if (!input.merchant) throw new HttpError(400, 'merchant is required');
  if (!Number.isInteger(input.amount_cents) || input.amount_cents < 0) throw new HttpError(400, 'amount is required');
  if (input.amount_cents === 0 && input.status !== 'pending') throw new HttpError(400, 'amount must be greater than 0');
  if (!input.occurred_at) input.occurred_at = normalizeOccurredAt(null, user.timezone);
  if (input.currency === user.default_currency) input.exchange_rate = 1.0;
  input.base_amount_cents = Math.round(input.amount_cents * input.exchange_rate);
  return input;
}

function txInsertStmt(env, userId, id, i, now) {
  return env.DB.prepare(
    `INSERT INTO transactions (id, user_id, kind, merchant, description, amount_cents, currency, exchange_rate, base_amount_cents,
       subtotal_cents, tax_cents, tax_label, tip_cents, discount_cents, account_id, category_id, payment_method, occurred_at,
       source, idempotency_key, tags_json, raw_input, ai_confidence, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, userId, i.kind, i.merchant, i.description, i.amount_cents, i.currency, i.exchange_rate, i.base_amount_cents,
    i.subtotal_cents, i.tax_cents, i.tax_label, i.tip_cents, i.discount_cents, i.account_id, i.category_id,
    i.payment_method, i.occurred_at, i.source, i.idempotency_key, JSON.stringify(i.tags || []), i.raw_input,
    i.ai_confidence, i.status, now, now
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
export async function createTransaction(env, user, rawInput, { receipts = [] } = {}) {
  const input = finalize(deriveBreakdown({ ...baseInput(user), ...rawInput }), user);
  if (input.idempotency_key) {
    const ex = await env.DB.prepare('SELECT id FROM transactions WHERE user_id = ? AND idempotency_key = ?')
      .bind(user.id, input.idempotency_key).first();
    if (ex) return { duplicate: true, transaction: await getTransactionFull(env, user.id, ex.id) };
  }
  await assertOwned(env, user.id, 'accounts', input.account_id);
  await assertOwned(env, user.id, 'categories', input.category_id);
  const account = await loadAccount(env, user.id, input.account_id);

  const id = uuid();
  const now = nowIso();
  const stmts = [txInsertStmt(env, user.id, id, input, now), ...itemStmts(env, user.id, id, input.items)];
  for (const r of receipts) stmts.push(receiptInsertStmt(env, r, id));
  const delta = balanceDelta(input, account, user.default_currency);
  if (delta) stmts.push(balanceStmt(env, user.id, account.id, delta));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (input.idempotency_key && /UNIQUE/i.test(String(e && e.message))) {
      const ex = await env.DB.prepare('SELECT id FROM transactions WHERE user_id = ? AND idempotency_key = ?')
        .bind(user.id, input.idempotency_key).first();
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
  const input = finalize(applyBody(old, body, user), user);
  await assertOwned(env, user.id, 'accounts', input.account_id);
  await assertOwned(env, user.id, 'categories', input.category_id);
  const [oldAcc, newAcc] = await Promise.all([
    loadAccount(env, user.id, existing.account_id),
    loadAccount(env, user.id, input.account_id),
  ]);

  const stmts = [];
  const oldDelta = balanceDelta(existing, oldAcc, user.default_currency);
  if (oldDelta) stmts.push(balanceStmt(env, user.id, oldAcc.id, -oldDelta));
  stmts.push(
    env.DB.prepare(
      `UPDATE transactions SET kind=?, merchant=?, description=?, amount_cents=?, currency=?, exchange_rate=?, base_amount_cents=?,
         subtotal_cents=?, tax_cents=?, tax_label=?, tip_cents=?, discount_cents=?, account_id=?, category_id=?, payment_method=?,
         occurred_at=?, tags_json=?, status=?, updated_at=? WHERE id=? AND user_id=?`
    ).bind(
      input.kind, input.merchant, input.description, input.amount_cents, input.currency, input.exchange_rate,
      input.base_amount_cents, input.subtotal_cents, input.tax_cents, input.tax_label, input.tip_cents,
      input.discount_cents, input.account_id, input.category_id, input.payment_method, input.occurred_at,
      JSON.stringify(input.tags || []), input.status, nowIso(), id, user.id
    )
  );
  if (input.items !== null) {
    stmts.push(env.DB.prepare('DELETE FROM transaction_items WHERE transaction_id = ? AND user_id = ?').bind(id, user.id));
    stmts.push(...itemStmts(env, user.id, id, input.items));
  }
  const newDelta = balanceDelta(input, newAcc, user.default_currency);
  if (newDelta) stmts.push(balanceStmt(env, user.id, newAcc.id, newDelta));
  await env.DB.batch(stmts);
  return getTransactionFull(env, user.id, id);
}

export async function deleteTransaction(env, user, id) {
  const existing = await env.DB.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!existing) return false;
  const [acc, recs] = await Promise.all([
    loadAccount(env, user.id, existing.account_id),
    env.DB.prepare('SELECT * FROM receipts WHERE transaction_id = ? AND user_id = ?').bind(id, user.id).all(),
  ]);
  const stmts = [];
  const delta = balanceDelta(existing, acc, user.default_currency);
  if (delta) stmts.push(balanceStmt(env, user.id, acc.id, -delta));
  stmts.push(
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
  if (p.get('account_id')) { where.push('t.account_id = ?'); args.push(p.get('account_id')); }
  if (p.get('category_id')) { where.push('t.category_id = ?'); args.push(p.get('category_id')); }
  if (p.get('kind')) {
    if (!KINDS.includes(p.get('kind'))) throw new HttpError(400, 'kind must be expense or income');
    where.push('t.kind = ?');
    args.push(p.get('kind'));
  }
  const q = (p.get('q') || '').trim().slice(0, 100);
  if (q) {
    where.push("(t.merchant LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.tags_json LIKE ? ESCAPE '\\')");
    const like = `%${likeEscape(q)}%`;
    args.push(like, like, like);
  }
  return { where: where.join(' AND '), args };
}

const LIST_SELECT = `SELECT t.*, c.name AS category_name, c.icon AS category_icon, a.name AS account_name,
  (SELECT COUNT(*) FROM receipts r WHERE r.transaction_id = t.id AND r.user_id = t.user_id) AS receipt_count
  FROM transactions t
  LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
  LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id`;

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
  const w = 'user_id = ? AND occurred_at >= ? AND occurred_at < ?';
  const a = [user.id, range[0], range[1]];
  const [totals, byCat, byAcc, daily, budgets] = await env.DB.batch([
    env.DB.prepare(
      `SELECT kind, COUNT(*) AS count, COALESCE(SUM(base_amount_cents),0) AS total_cents,
         COALESCE(SUM(${SCALED('tax_cents')}),0) AS tax_cents, COALESCE(SUM(${SCALED('tip_cents')}),0) AS tip_cents
       FROM transactions WHERE ${w} GROUP BY kind`
    ).bind(...a),
    env.DB.prepare(
      `SELECT t.category_id, COALESCE(c.name, '未分类') AS name, c.icon, c.color, SUM(t.base_amount_cents) AS total_cents, COUNT(*) AS count
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
       WHERE t.user_id = ? AND t.occurred_at >= ? AND t.occurred_at < ? AND t.kind = 'expense'
       GROUP BY t.category_id ORDER BY total_cents DESC`
    ).bind(...a),
    env.DB.prepare(
      `SELECT t.account_id, COALESCE(a.name, '未指定') AS name, SUM(t.base_amount_cents) AS total_cents, COUNT(*) AS count
       FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id AND a.user_id = t.user_id
       WHERE t.user_id = ? AND t.occurred_at >= ? AND t.occurred_at < ? AND t.kind = 'expense'
       GROUP BY t.account_id ORDER BY total_cents DESC`
    ).bind(...a),
    env.DB.prepare(
      `SELECT substr(occurred_at, 1, 10) AS date,
         COALESCE(SUM(CASE WHEN kind='expense' THEN base_amount_cents END),0) AS expense_cents,
         COALESCE(SUM(CASE WHEN kind='income' THEN base_amount_cents END),0) AS income_cents
       FROM transactions WHERE ${w} GROUP BY date ORDER BY date`
    ).bind(...a),
    env.DB.prepare("SELECT id, category_id, limit_cents, currency FROM budgets WHERE user_id = ? AND period = 'monthly'").bind(user.id),
  ]);
  const t = { expense: null, income: null };
  for (const r of totals.results) t[r.kind] = r;
  const exp = t.expense || { total_cents: 0, count: 0, tax_cents: 0, tip_cents: 0 };
  const inc = t.income || { total_cents: 0, count: 0 };
  const totalExpense = exp.total_cents;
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
    by_category: byCat.results.map((r) => ({ ...r, percent: totalExpense ? Math.round((r.total_cents / totalExpense) * 1000) / 10 : 0 })),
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
  const header = ['date', 'kind', 'merchant', 'description', 'amount', 'currency', 'exchange_rate', 'base_amount', 'subtotal', 'tax', 'tax_label', 'tip', 'discount', 'account', 'category', 'payment_method', 'source', 'tags', 'status', 'id'];
  const lines = [header.join(',')];
  for (const r of results) {
    let tags = '';
    try { tags = JSON.parse(r.tags_json).join(' '); } catch { tags = ''; }
    lines.push([
      csvCell(r.occurred_at.replace('T', ' ')), csvCell(r.kind), csvCell(r.merchant, true), csvCell(r.description, true),
      fromCents(r.amount_cents), csvCell(r.currency), r.exchange_rate, fromCents(r.base_amount_cents),
      fromCents(r.subtotal_cents), fromCents(r.tax_cents), csvCell(r.tax_label, true), fromCents(r.tip_cents),
      fromCents(r.discount_cents), csvCell(r.account_name, true), csvCell(r.category_name, true),
      csvCell(r.payment_method, true), csvCell(r.source), csvCell(tags, true), csvCell(r.status), csvCell(r.id),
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

// ---------- Router ----------

export async function handleTransactionRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/summary' && method === 'GET') return summary(env, url, user);
  if (path === '/api/export/csv' && method === 'GET') return exportCsv(env, url, user);

  if (path === '/api/transactions') {
    if (method === 'GET') return listTransactions(env, url, user);
    if (method === 'POST') {
      const body = await readJson(request);
      const input = applyBody(baseInput(user), body, user);
      if (body.source) input.source = str(body.source, 30);
      if (body.idempotency_key) input.idempotency_key = str(body.idempotency_key, 200);
      if (body.account_id === undefined) {
        const def = await env.DB.prepare('SELECT id FROM accounts WHERE user_id = ? AND is_default = 1 AND archived = 0').bind(user.id).first();
        if (def) input.account_id = def.id;
      }
      const { transaction, duplicate } = await createTransaction(env, user, input);
      return json({ transaction, duplicate }, duplicate ? 200 : 201);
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
