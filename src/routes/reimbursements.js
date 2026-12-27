// Reimbursements (route-claim integration): POST /api/reimbursements/import and /confirm.
// Reimbursable expenses are ordinary confirmed expenses (balance deducted); reimbursement_status is orthogonal.
import { json, errorResponse, readJson, pickCents, str, parseTags, normalizeOccurredAt, nowIso, HttpError, isCurrencyCode } from '../utils.js';
import { makeReceiptRef } from '../storage.js';
import { getRate, loadCurrencySettings } from '../fx.js';
import { createTransaction } from './transactions.js';

const MAX_ITEMS = 100;
const MAX_SELECTORS = 200;
const CONFIRMATION_SOURCES = ['auto_callback', 'manual'];

function strArray(v, name) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_SELECTORS) throw new HttpError(400, `${name} must be an array of at most ${MAX_SELECTORS} strings`);
  return [...new Set(v.map((x) => str(x, 200)).filter(Boolean))];
}

function matchCategory(categories, name, kind) {
  const n = str(name, 80)?.toLowerCase();
  if (!n) return null;
  const pool = categories.filter((c) => c.kind === kind);
  return pool.find((c) => c.name.toLowerCase() === n || (c.name_en || '').toLowerCase() === n) || null;
}

/** Apply FX for a non-base-currency input, mirroring POST /api/transactions. */
async function applyFx(env, user, input) {
  if (input.currency === user.default_currency) { input.exchange_rate = 1; return; }
  const s = await loadCurrencySettings(env, user);
  const pair = `${input.currency}:${user.default_currency}`;
  const rev = `${user.default_currency}:${input.currency}`;
  if (!(s.auto_fx_enabled || s.manual_rates[pair] || s.manual_rates[rev])) return;
  const found = await getRate(env, user, input.currency, user.default_currency);
  if (found.source === 'fallback') return;
  input.exchange_rate = found.rate;
  input.fx_source = found.source === 'manual' ? 'manual' : 'auto';
  input.exchange_rate_date = found.rate_date;
  input.exchange_rate_provider = found.source;
}

async function defaultAccountId(env, user) {
  const r = await env.DB.prepare('SELECT id FROM accounts WHERE user_id = ? AND is_default = 1 AND archived = 0').bind(user.id).first();
  return r ? r.id : null;
}

async function importItems(ctx) {
  const { request, env, user } = ctx;
  const body = await readJson(request);
  const source = str(body.source, 60);
  const runId = str(body.run_id, 120);
  if (!source) throw new HttpError(400, 'source is required');
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_ITEMS) {
    throw new HttpError(400, `items must contain 1-${MAX_ITEMS} entries`);
  }
  const { results: categories } = await env.DB.prepare('SELECT id, name, name_en, kind FROM categories WHERE user_id = ?').bind(user.id).all();
  const fallbackAccount = await defaultAccountId(env, user);
  const results = [];
  for (const [idx, item] of body.items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, `items[${idx}] must be an object`);
    const externalRef = str(item.external_ref, 200);
    const idem = str(item.idempotency_key, 200) || (externalRef ? `reimb:${source}:${externalRef}` : null);
    if (!externalRef && !idem) throw new HttpError(400, `items[${idx}] requires external_ref or idempotency_key`);

    // Idempotent replays never touch balances.
    const prior = await env.DB.prepare(
      'SELECT id, reimbursement_status FROM transactions WHERE user_id = ? AND ((? IS NOT NULL AND reimbursement_external_ref = ?) OR idempotency_key = ?)'
    ).bind(user.id, externalRef, externalRef, idem).first();
    if (prior) {
      results.push({ external_ref: externalRef, transaction_id: prior.id, duplicate: true, reimbursement_status: prior.reimbursement_status });
      continue;
    }

    const amount = pickCents(item, 'amount');
    if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, `items[${idx}] amount must be greater than 0`);
    const currency = String(item.currency || user.default_currency).toUpperCase();
    if (!isCurrencyCode(currency)) throw new HttpError(400, `items[${idx}] currency must be a 3-letter ISO code`);
    let occurredAt = null;
    if (item.occurred_at) {
      occurredAt = normalizeOccurredAt(item.occurred_at, user.timezone);
      if (!occurredAt) throw new HttpError(400, `items[${idx}] occurred_at is not a valid date/time`);
    }
    let categoryId = str(item.category_id, 64);
    if (!categoryId && item.category_name) categoryId = matchCategory(categories, item.category_name, 'expense')?.id || null;
    const merchant = str(item.merchant, 120) || str(item.description, 120) || '报销费用';
    const input = {
      kind: 'expense', merchant, description: str(item.description, 500), amount_cents: amount, currency,
      account_id: str(item.account_id, 64) || fallbackAccount, category_id: categoryId, occurred_at: occurredAt,
      source: str(source, 30), idempotency_key: idem, tags: parseTags(item.tags), status: 'confirmed',
      reimbursable: 1, reimbursement_status: 'pending', reimbursement_source: source,
      reimbursement_run_id: runId, reimbursement_external_ref: externalRef,
    };
    await applyFx(env, user, input);
    const receipts = [];
    if (item.receipt_url) {
      const ref = makeReceiptRef(user.id, 'external_url', item.receipt_url);
      if (!ref) throw new HttpError(400, `items[${idx}] receipt_url must be an http(s) URL`);
      receipts.push(ref);
    }
    const { transaction, duplicate } = await createTransaction(env, user, input, { receipts });
    results.push({
      external_ref: externalRef, transaction_id: transaction.id, duplicate,
      reimbursement_status: transaction.reimbursement_status,
    });
  }
  return json({ ok: true, results });
}

const SELECT_CHUNK = 40;

async function queryReimbursementRows(env, cols, baseWhere, baseArgs, refs, ids) {
  const refChunks = refs.length ? Array.from({ length: Math.ceil(refs.length / SELECT_CHUNK) }, (_, i) => refs.slice(i * SELECT_CHUNK, (i + 1) * SELECT_CHUNK)) : [null];
  const idChunks = ids.length ? Array.from({ length: Math.ceil(ids.length / SELECT_CHUNK) }, (_, i) => ids.slice(i * SELECT_CHUNK, (i + 1) * SELECT_CHUNK)) : [null];
  const seen = new Map();
  for (const rc of refChunks) {
    for (const ic of idChunks) {
      const where = [...baseWhere];
      const args = [...baseArgs];
      if (rc) { where.push(`reimbursement_external_ref IN (${rc.map(() => '?').join(',')})`); args.push(...rc); }
      if (ic) { where.push(`id IN (${ic.map(() => '?').join(',')})`); args.push(...ic); }
      const { results } = await env.DB.prepare(`SELECT ${cols} FROM transactions WHERE ${where.join(' AND ')} LIMIT 1000`).bind(...args).all();
      for (const r of results) {
        if (!seen.has(r.id)) seen.set(r.id, r);
        if (seen.size >= 1000) return [...seen.values()];
      }
    }
  }
  return [...seen.values()];
}

async function submit(ctx) {
  const { request, env, user } = ctx;
  const body = await readJson(request);
  const runId = str(body.run_id, 120);
  const refs = strArray(body.external_refs, 'external_refs');
  const ids = strArray(body.transaction_ids, 'transaction_ids');
  if (!runId && !refs.length && !ids.length) throw new HttpError(400, 'Provide run_id, external_refs, or transaction_ids');
  const where = ['user_id = ?', 'reimbursable = 1', "reimbursement_status = 'pending'"];
  const args = [user.id];
  if (runId) { where.push('reimbursement_run_id = ?'); args.push(runId); }
  const rows = await queryReimbursementRows(env, 'id', where, args, refs, ids);
  const note = str(body.note, 500);
  const now = nowIso();
  const stmts = rows.map((r) => env.DB.prepare(
    "UPDATE transactions SET reimbursement_status = 'submitted', reimbursement_note = COALESCE(?, reimbursement_note), updated_at = ? WHERE id = ? AND user_id = ? AND reimbursement_status = 'pending'"
  ).bind(note, now, r.id, user.id));
  let updated = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const res = await env.DB.batch(stmts.slice(i, i + 50));
    for (const r of res) updated += r.meta?.changes || 0;
  }
  return json({ ok: true, updated, transaction_ids: rows.map((r) => r.id) });
}

async function confirm(ctx) {
  const { request, env, user } = ctx;
  const body = await readJson(request);
  const confirmationSource = body.confirmation_source;
  if (!CONFIRMATION_SOURCES.includes(confirmationSource)) throw new HttpError(400, "confirmation_source must be 'auto_callback' or 'manual'");
  const runId = str(body.run_id, 120);
  const source = str(body.source, 60);
  const refs = strArray(body.external_refs, 'external_refs');
  const ids = strArray(body.transaction_ids, 'transaction_ids');
  if (!runId && !refs.length && !ids.length) throw new HttpError(400, 'Provide run_id, external_refs, or transaction_ids');
  let confirmedAt = nowIso();
  if (body.confirmed_at !== undefined && body.confirmed_at !== null && body.confirmed_at !== '') {
    const d = new Date(body.confirmed_at);
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'confirmed_at must be an ISO-8601 timestamp');
    confirmedAt = d.toISOString();
  }
  const confirmedBy = str(body.confirmed_by, 200) || (confirmationSource === 'manual' ? (user.email || user.id) : (source || 'auto_callback'));
  const note = str(body.note, 500);
  const total = pickCents(body, 'total_reimbursed');
  if (total !== undefined && total !== null && total < 0) throw new HttpError(400, 'total_reimbursed must not be negative');
  const wantIncome = body.create_offsetting_income === true;
  if (wantIncome && !runId) throw new HttpError(400, 'run_id is required to create offsetting income');

  const where = ['user_id = ?', 'reimbursable = 1'];
  const args = [user.id];
  if (runId) { where.push('reimbursement_run_id = ?'); args.push(runId); }
  if (source) { where.push('reimbursement_source = ?'); args.push(source); }
  const rows = await queryReimbursementRows(env, 'id, reimbursement_status, reimbursement_confirmation_source', where, args, refs, ids);

  // Updates: not-yet-reimbursed rows, or an auto_callback row being reviewed as manual. Never downgrade manual -> auto.
  const toUpdate = rows.filter((r) => r.reimbursement_status !== 'reimbursed' ||
    (confirmationSource === 'manual' && r.reimbursement_confirmation_source === 'auto_callback'));
  const now = nowIso();
  const stmts = toUpdate.map((r) => env.DB.prepare(
    `UPDATE transactions SET reimbursement_status = 'reimbursed', reimbursement_confirmation_source = ?, reimbursement_confirmed_at = ?,
       reimbursement_confirmed_by = ?, reimbursement_note = COALESCE(?, reimbursement_note), updated_at = ? WHERE id = ? AND user_id = ?`
  ).bind(confirmationSource, confirmedAt, confirmedBy, note, now, r.id, user.id));
  let updatedCount = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const res = await env.DB.batch(stmts.slice(i, i + 50));
    for (const r of res) updatedCount += r.meta?.changes || 0;
  }

  let incomeId = null;
  let incomeDuplicate = false;
  if (wantIncome && Number.isInteger(total) && total > 0) {
    const currency = str(body.currency, 3)?.toUpperCase() || user.default_currency;
    if (!isCurrencyCode(currency)) throw new HttpError(400, 'currency must be a 3-letter ISO code');
    const { results: cats } = await env.DB.prepare('SELECT id, name, name_en, kind FROM categories WHERE user_id = ?').bind(user.id).all();
    const input = {
      kind: 'income', merchant: '报销入账', description: note || `Reimbursement ${runId}`, amount_cents: total, currency,
      account_id: str(body.account_id, 64) || await defaultAccountId(env, user),
      category_id: matchCategory(cats, 'Other income', 'income')?.id || null,
      occurred_at: normalizeOccurredAt(confirmedAt, user.timezone), source: str(source, 30) || 'reimbursement',
      idempotency_key: `reimb_income:${runId}`, status: 'confirmed', tags: ['reimbursement'],
    };
    await applyFx(env, user, input);
    const r = await createTransaction(env, user, input);
    incomeId = r.transaction.id;
    incomeDuplicate = r.duplicate;
  }
  return json({
    ok: true, matched_count: rows.length, updated_count: updatedCount, confirmation_source: confirmationSource,
    transaction_ids: rows.map((r) => r.id), offsetting_income_transaction_id: incomeId, offsetting_income_duplicate: incomeDuplicate,
  });
}

export async function handleReimbursementRoutes(ctx) {
  const { request, url } = ctx;
  if (url.pathname === '/api/reimbursements/submit') {
    if (request.method !== 'POST') return errorResponse(405, 'Use POST');
    return submit(ctx);
  }
  if (url.pathname === '/api/reimbursements/import' || url.pathname === '/api/reimbursements/confirm') {
    if (request.method !== 'POST') return errorResponse(405, 'Use POST');
    return url.pathname.endsWith('/import') ? importItems(ctx) : confirm(ctx);
  }
  return null;
}
