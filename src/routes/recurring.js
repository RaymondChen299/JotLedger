// Recurring bills: CRUD, manual trigger, and the daily cron processor.
import {
  json, errorResponse, readJson, uuid, nowIso, pickCents, str, isCurrencyCode, isDateStr, HttpError,
  todayInTz, utcToday, addDays, daysInMonth,
} from '../utils.js';
import { createTransaction } from './transactions.js';
import { getRate, loadCurrencySettings } from '../fx.js';

const SCHEDULES = ['monthly', 'weekly', 'interval', 'daily', 'yearly'];
const MAX_CATCHUP_RUNS = 62;

function ymd(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { y, m, d };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function clampedDate(y, m, d) {
  return `${y}-${pad(m)}-${pad(Math.min(d, daysInMonth(y, m)))}`;
}

/** Next run date strictly after `fromDate` (the run date just processed). */
export function computeNext(rule, fromDate) {
  const { y, m, d } = ymd(fromDate);
  switch (rule.schedule_type) {
    case 'monthly': {
      const dom = rule.day_of_month || d;
      const ny = m === 12 ? y + 1 : y;
      const nm = m === 12 ? 1 : m + 1;
      return clampedDate(ny, nm, dom);
    }
    case 'yearly':
      return clampedDate(y + 1, m, rule.day_of_month || d);
    case 'weekly':
      return addDays(fromDate, 7);
    case 'daily':
      return addDays(fromDate, 1);
    default:
      return addDays(fromDate, Math.max(1, rule.interval_days || 1));
  }
}

/** First run date on/after `today` for a new rule with no explicit start date. */
function firstRunDate(rule, today) {
  const { y, m, d } = ymd(today);
  if (rule.schedule_type === 'monthly') {
    const cand = clampedDate(y, m, rule.day_of_month || d);
    return cand >= today ? cand : computeNext({ ...rule }, cand);
  }
  if (rule.schedule_type === 'weekly') {
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return addDays(today, (rule.day_of_week - dow + 7) % 7);
  }
  return today;
}

function view(r) {
  return { ...r, auto_post: !!r.auto_post, enabled: !!r.enabled };
}

function boolInt(v, dflt) {
  if (v === undefined) return dflt;
  return v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
}

function intField(v, min, max, label) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be an integer ${min}-${max}`);
  return n;
}

async function checkRefs(env, userId, accountId, categoryId) {
  if (accountId) {
    const a = await env.DB.prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ?').bind(accountId, userId).first();
    if (!a) throw new HttpError(400, 'account_id not found');
  }
  if (categoryId) {
    const c = await env.DB.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?').bind(categoryId, userId).first();
    if (!c) throw new HttpError(400, 'category_id not found');
  }
}

function mergeRule(base, b, user) {
  const r = { ...base };
  if (b.name !== undefined) r.name = str(b.name, 80);
  if (b.kind !== undefined) {
    if (!['expense', 'income'].includes(b.kind)) throw new HttpError(400, 'kind must be expense or income');
    r.kind = b.kind;
  }
  if (b.merchant !== undefined) r.merchant = str(b.merchant, 120);
  const amt = pickCents(b, 'amount');
  if (amt !== undefined) r.amount_cents = amt;
  if (b.currency !== undefined) {
    const c = String(b.currency).toUpperCase();
    if (!isCurrencyCode(c)) throw new HttpError(400, 'invalid currency');
    r.currency = c;
  }
  if (b.account_id !== undefined) r.account_id = str(b.account_id, 64);
  if (b.category_id !== undefined) r.category_id = str(b.category_id, 64);
  if (b.schedule_type !== undefined) {
    if (!SCHEDULES.includes(b.schedule_type)) throw new HttpError(400, `schedule_type must be one of ${SCHEDULES.join(', ')}`);
    r.schedule_type = b.schedule_type;
  }
  if (b.day_of_month !== undefined) r.day_of_month = intField(b.day_of_month, 1, 31, 'day_of_month');
  if (b.day_of_week !== undefined) r.day_of_week = intField(b.day_of_week, 0, 6, 'day_of_week');
  if (b.interval_days !== undefined) r.interval_days = intField(b.interval_days, 1, 3650, 'interval_days');
  if (b.next_run_date !== undefined) {
    if (!isDateStr(b.next_run_date)) throw new HttpError(400, 'next_run_date must be YYYY-MM-DD');
    r.next_run_date = b.next_run_date;
  }
  r.auto_post = boolInt(b.auto_post, r.auto_post);
  r.enabled = boolInt(b.enabled, r.enabled);
  if (b.notes !== undefined) r.notes = str(b.notes, 500);
  return r;
}

function validateRule(r, user, explicitStart) {
  if (!r.name) throw new HttpError(400, 'name is required');
  if (!r.merchant) r.merchant = r.name;
  if (!Number.isInteger(r.amount_cents) || r.amount_cents <= 0) throw new HttpError(400, 'amount must be greater than 0');
  if (r.schedule_type === 'weekly' && r.day_of_week === null) throw new HttpError(400, 'day_of_week is required for weekly');
  if (r.schedule_type === 'interval' && !r.interval_days) throw new HttpError(400, 'interval_days is required for interval');
  if (!r.next_run_date || !explicitStart) {
    if (!r.next_run_date) r.next_run_date = firstRunDate(r, todayInTz(user.timezone));
  }
  if (r.schedule_type === 'monthly' && !r.day_of_month) r.day_of_month = ymd(r.next_run_date).d;
  return r;
}

async function recurringCrud(ctx, id) {
  const { request, env, user } = ctx;
  const db = env.DB;
  const m = request.method;

  if (!id && m === 'GET') {
    const { results } = await db.prepare(
      'SELECT * FROM recurring_rules WHERE user_id = ? ORDER BY enabled DESC, next_run_date'
    ).bind(user.id).all();
    return json({ rules: results.map(view) });
  }
  if (!id && m === 'POST') {
    const b = await readJson(request);
    const blank = {
      name: null, kind: 'expense', merchant: null, amount_cents: null, currency: user.default_currency,
      account_id: null, category_id: null, schedule_type: 'monthly', day_of_month: null, day_of_week: null,
      interval_days: null, next_run_date: null, auto_post: 1, enabled: 1, notes: null,
    };
    const r = validateRule(mergeRule(blank, b, user), user, b.next_run_date !== undefined);
    await checkRefs(env, user.id, r.account_id, r.category_id);
    const rid = uuid();
    const now = nowIso();
    await db.prepare(
      `INSERT INTO recurring_rules (id, user_id, name, kind, merchant, amount_cents, currency, account_id, category_id, schedule_type,
         day_of_month, day_of_week, interval_days, next_run_date, last_run_date, auto_post, enabled, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
    ).bind(rid, user.id, r.name, r.kind, r.merchant, r.amount_cents, r.currency, r.account_id, r.category_id, r.schedule_type,
      r.day_of_month, r.day_of_week, r.interval_days, r.next_run_date, r.auto_post, r.enabled, r.notes, now, now).run();
    const row = await db.prepare('SELECT * FROM recurring_rules WHERE id = ? AND user_id = ?').bind(rid, user.id).first();
    return json({ rule: view(row) }, 201);
  }
  if (id) {
    const row = await db.prepare('SELECT * FROM recurring_rules WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return errorResponse(404, 'Rule not found');
    if (m === 'GET') return json({ rule: view(row) });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await readJson(request);
      const r = validateRule(mergeRule(row, b, user), user, true);
      await checkRefs(env, user.id, r.account_id, r.category_id);
      await db.prepare(
        `UPDATE recurring_rules SET name=?, kind=?, merchant=?, amount_cents=?, currency=?, account_id=?, category_id=?, schedule_type=?,
           day_of_month=?, day_of_week=?, interval_days=?, next_run_date=?, auto_post=?, enabled=?, notes=?, updated_at=?
         WHERE id=? AND user_id=?`
      ).bind(r.name, r.kind, r.merchant, r.amount_cents, r.currency, r.account_id, r.category_id, r.schedule_type,
        r.day_of_month, r.day_of_week, r.interval_days, r.next_run_date, r.auto_post, r.enabled, r.notes, nowIso(), id, user.id).run();
      return json({ rule: view(await db.prepare('SELECT * FROM recurring_rules WHERE id = ? AND user_id = ?').bind(id, user.id).first()) });
    }
    if (m === 'DELETE') {
      await db.prepare('DELETE FROM recurring_rules WHERE id = ? AND user_id = ?').bind(id, user.id).run();
      return json({ ok: true });
    }
  }
  return errorResponse(405, 'Method not allowed');
}

// ---------- Processor ----------

async function refExists(env, table, userId, id) {
  if (!id) return null;
  const r = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, userId).first();
  return r ? id : null;
}

/**
 * Post every due rule (catching up missed days). Idempotent via key `recurring:<rule_id>:<run_date>`.
 * "Today" is max(user-local date, UTC date) so a 06:00 UTC cron also catches rules for the user's local day.
 */
export async function processDueRecurringRules(env, { userId = null, ruleId = null } = {}) {
  const stats = { rules: 0, created: 0, duplicates: 0, errors: 0 };
  const horizon = addDays(utcToday(), 1);
  let sql = 'SELECT * FROM recurring_rules WHERE enabled = 1 AND next_run_date <= ?';
  const args = [horizon];
  if (userId) { sql += ' AND user_id = ?'; args.push(userId); }
  if (ruleId) { sql += ' AND id = ?'; args.push(ruleId); }
  const { results: rules } = await env.DB.prepare(`${sql} ORDER BY next_run_date LIMIT 1000`).bind(...args).all();

  const users = new Map();
  for (const rule of rules) {
    try {
      if (!users.has(rule.user_id)) {
        users.set(rule.user_id, await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(rule.user_id).first());
      }
      const user = users.get(rule.user_id);
      if (!user) continue;
      const currencySettings = await loadCurrencySettings(env, user);
      let fx = { rate: 1, source: 'fallback', rate_date: null, stale: false };
      if (rule.currency !== user.default_currency &&
          (currencySettings.auto_fx_enabled || currencySettings.manual_rates[`${rule.currency}:${user.default_currency}`] || currencySettings.manual_rates[`${user.default_currency}:${rule.currency}`])) {
        fx = await getRate(env, user, rule.currency, user.default_currency);
      }
      const today = [todayInTz(user.timezone), utcToday()].sort().pop();
      const accountId = await refExists(env, 'accounts', user.id, rule.account_id);
      const categoryId = await refExists(env, 'categories', user.id, rule.category_id);
      let next = rule.next_run_date;
      let last = rule.last_run_date;
      let guard = 0;
      stats.rules++;
      while (next <= today && guard++ < MAX_CATCHUP_RUNS) {
        const res = await createTransaction(env, user, {
          kind: rule.kind,
          merchant: rule.merchant,
          description: rule.name,
          amount_cents: rule.amount_cents,
          currency: rule.currency,
          exchange_rate: fx.rate,
          fx_source: fx.source === 'fallback' || fx.source === 'same' ? null : (fx.source === 'manual' ? 'manual' : 'auto'),
          exchange_rate_date: fx.rate_date,
          exchange_rate_provider: fx.source === 'fallback' || fx.source === 'same' ? null : fx.source,
          account_id: accountId,
          category_id: categoryId,
          occurred_at: `${next}T09:00:00`,
          source: 'recurring',
          idempotency_key: `recurring:${rule.id}:${next}`,
          status: rule.auto_post ? 'confirmed' : 'pending',
          tags: ['recurring'],
        });
        if (res.duplicate) stats.duplicates++;
        else stats.created++;
        last = next;
        next = computeNext(rule, next);
      }
      await env.DB.prepare('UPDATE recurring_rules SET last_run_date = ?, next_run_date = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(last, next, nowIso(), rule.id, rule.user_id).run();
    } catch (e) {
      stats.errors++;
      console.log(JSON.stringify({ level: 'error', msg: 'recurring rule failed', rule: rule.id, err: String(e && e.message) }));
    }
  }
  return stats;
}

export async function handleRecurringRoutes(ctx) {
  const m = /^\/api\/recurring(?:\/([^/]+))?$/.exec(ctx.url.pathname);
  if (!m) return null;
  if (m[1] === 'run') {
    if (ctx.request.method !== 'POST') return errorResponse(405, 'Method not allowed');
    const body = await readJson(ctx.request);
    const stats = await processDueRecurringRules(ctx.env, { userId: ctx.user.id, ruleId: str(body.rule_id, 64) });
    return json({ ok: true, ...stats });
  }
  return recurringCrud(ctx, m[1]);
}
