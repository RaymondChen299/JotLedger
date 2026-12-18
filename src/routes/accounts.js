// CRUD: /api/accounts, /api/categories, /api/budgets (all scoped by user_id).
import {
  json, errorResponse, readJson, uuid, nowIso, pickCents, str, isCurrencyCode, HttpError, clampInt,
} from '../utils.js';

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

async function accounts(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const all = new URL(request.url).searchParams.get('include_archived') === '1';
    const { results } = await db.prepare(
      `SELECT * FROM accounts WHERE user_id = ? ${all ? '' : 'AND archived = 0'} ORDER BY is_default DESC, created_at`
    ).bind(user.id).all();
    return json({ accounts: results });
  }

  if (m === 'POST' && !id) {
    const b = await readJson(request);
    const name = str(b.name, 60);
    if (!name) throw new HttpError(400, 'name is required');
    const type = ACCOUNT_TYPES.includes(b.type) ? b.type : 'other';
    const currency = b.currency ? String(b.currency).toUpperCase() : user.default_currency;
    if (!isCurrencyCode(currency)) throw new HttpError(400, 'invalid currency');
    const last4 = str(b.last4, 4);
    if (last4 && !/^\d{1,4}$/.test(last4)) throw new HttpError(400, 'last4 must be digits');
    const now = nowIso();
    const aid = uuid();
    const makeDefault = boolInt(b.is_default);
    const stmts = [];
    if (makeDefault) stmts.push(db.prepare('UPDATE accounts SET is_default = 0 WHERE user_id = ?').bind(user.id));
    stmts.push(db.prepare(
      `INSERT INTO accounts (id, user_id, name, type, currency, institution, last4, balance_cents, credit_limit_cents, billing_day, is_default, archived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(aid, user.id, name, type, currency, str(b.institution, 60), last4, pickCents(b, 'balance') ?? 0,
      pickCents(b, 'credit_limit') ?? null, optInt(b.billing_day, 1, 31, 'billing_day') ?? null, makeDefault, now, now));
    await db.batch(stmts);
    const row = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(aid).first();
    return json({ account: row }, 201);
  }

  if (id) {
    const row = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return errorResponse(404, 'Account not found');
    if (m === 'GET') return json({ account: row });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await readJson(request);
      const next = { ...row };
      if (b.name !== undefined) { next.name = str(b.name, 60); if (!next.name) throw new HttpError(400, 'name is required'); }
      if (b.type !== undefined) next.type = ACCOUNT_TYPES.includes(b.type) ? b.type : 'other';
      if (b.currency !== undefined) {
        const c = String(b.currency).toUpperCase();
        if (!isCurrencyCode(c)) throw new HttpError(400, 'invalid currency');
        next.currency = c;
      }
      if (b.institution !== undefined) next.institution = str(b.institution, 60);
      if (b.last4 !== undefined) {
        next.last4 = str(b.last4, 4);
        if (next.last4 && !/^\d{1,4}$/.test(next.last4)) throw new HttpError(400, 'last4 must be digits');
      }
      const bal = pickCents(b, 'balance');
      if (bal !== undefined) next.balance_cents = bal ?? 0;
      const lim = pickCents(b, 'credit_limit');
      if (lim !== undefined) next.credit_limit_cents = lim;
      const bd = optInt(b.billing_day, 1, 31, 'billing_day');
      if (bd !== undefined) next.billing_day = bd;
      if (b.archived !== undefined) next.archived = boolInt(b.archived);
      if (b.is_default !== undefined) next.is_default = boolInt(b.is_default);
      const stmts = [];
      if (next.is_default && !row.is_default) stmts.push(db.prepare('UPDATE accounts SET is_default = 0 WHERE user_id = ?').bind(user.id));
      stmts.push(db.prepare(
        `UPDATE accounts SET name=?, type=?, currency=?, institution=?, last4=?, balance_cents=?, credit_limit_cents=?,
           billing_day=?, is_default=?, archived=?, updated_at=? WHERE id=? AND user_id=?`
      ).bind(next.name, next.type, next.currency, next.institution, next.last4, next.balance_cents, next.credit_limit_cents,
        next.billing_day, next.is_default, next.archived, nowIso(), id, user.id));
      await db.batch(stmts);
      return json({ account: await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first() });
    }
    if (m === 'DELETE') {
      const used = await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND user_id = ?').bind(id, user.id).first();
      if (used.n > 0) {
        await db.prepare('UPDATE accounts SET archived = 1, is_default = 0, updated_at = ? WHERE id = ? AND user_id = ?').bind(nowIso(), id, user.id).run();
        return json({ ok: true, archived: true });
      }
      await db.batch([
        db.prepare('UPDATE recurring_rules SET account_id = NULL WHERE account_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').bind(id, user.id),
      ]);
      return json({ ok: true, archived: false });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

// ---------- Categories ----------

async function categories(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const { results } = await db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY kind, sort_order, created_at').bind(user.id).all();
    return json({ categories: results });
  }
  if (!id && m === 'POST') {
    const b = await readJson(request);
    const name = str(b.name, 40);
    if (!name) throw new HttpError(400, 'name is required');
    const kind = CATEGORY_KINDS.includes(b.kind) ? b.kind : 'expense';
    const max = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories WHERE user_id = ?').bind(user.id).first();
    const cid = uuid();
    await db.prepare(
      `INSERT INTO categories (id, user_id, name, name_en, kind, icon, color, parent_id, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(cid, user.id, name, str(b.name_en, 40), kind, str(b.icon, 8), str(b.color, 9), str(b.parent_id, 64), max.m + 1, nowIso()).run();
    return json({ category: await db.prepare('SELECT * FROM categories WHERE id = ?').bind(cid).first() }, 201);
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
      if (b.parent_id !== undefined) next.parent_id = b.parent_id === id ? null : str(b.parent_id, 64);
      if (b.sort_order !== undefined) next.sort_order = clampInt(b.sort_order, -100000, 100000, row.sort_order);
      await db.prepare(
        'UPDATE categories SET name=?, name_en=?, kind=?, icon=?, color=?, parent_id=?, sort_order=? WHERE id=? AND user_id=?'
      ).bind(next.name, next.name_en, next.kind, next.icon, next.color, next.parent_id, next.sort_order, id, user.id).run();
      return json({ category: await db.prepare('SELECT * FROM categories WHERE id = ?').bind(id).first() });
    }
    if (m === 'DELETE') {
      await db.batch([
        db.prepare('UPDATE transactions SET category_id = NULL WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('UPDATE recurring_rules SET category_id = NULL WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('DELETE FROM budgets WHERE category_id = ? AND user_id = ?').bind(id, user.id),
        db.prepare('UPDATE categories SET parent_id = NULL WHERE parent_id = ? AND user_id = ?').bind(id, user.id),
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
      `SELECT b.*, c.name AS category_name FROM budgets b LEFT JOIN categories c ON c.id = b.category_id AND c.user_id = b.user_id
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
      return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ?').bind(existing.id).first() });
    }
    const bid = uuid();
    await db.prepare(
      `INSERT INTO budgets (id, user_id, category_id, period, limit_cents, currency, created_at, updated_at)
       VALUES (?, ?, ?, 'monthly', ?, ?, ?, ?)`
    ).bind(bid, user.id, categoryId, limit, currency, now, now).run();
    return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ?').bind(bid).first() }, 201);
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
      return json({ budget: await db.prepare('SELECT * FROM budgets WHERE id = ?').bind(id).first() });
    }
    if (m === 'DELETE') {
      await db.prepare('DELETE FROM budgets WHERE id = ? AND user_id = ?').bind(id, user.id).run();
      return json({ ok: true });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

export async function handleAccountRoutes(ctx) {
  const m = /^\/api\/(accounts|categories|budgets)(?:\/([^/]+))?$/.exec(ctx.url.pathname);
  if (!m) return null;
  const [, kind, id] = m;
  if (kind === 'accounts') return accounts(ctx, id);
  if (kind === 'categories') return categories(ctx, id);
  return budgets(ctx, id);
}
