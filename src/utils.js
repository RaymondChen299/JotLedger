// Shared helpers: HTTP responses, ids, money, hashing, dates, user provisioning.
// INVARIANT: money is always integer minor units (cents). Never store floats.

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...headers },
  });
}

export function errorResponse(status, message, extra = {}) {
  return json({ error: message, ...extra }, status);
}

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const MAX_JSON_BYTES = 1024 * 1024;

export async function readJson(request, maxBytes = MAX_JSON_BYTES) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'JSON body too large');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

export function uuid() {
  return crypto.randomUUID();
}

export function nowIso() {
  return new Date().toISOString();
}

// ---------- Money ----------

/** Parse "12.34", "$1,234.5", 12.34 into integer cents (half-up on magnitude). Returns null if invalid/empty. */
export function toCents(value) {
  if (value === null || value === undefined || value === '') return null;
  let s;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    s = value.toFixed(6);
  } else {
    s = String(value).trim();
  }
  s = s.replace(/[,，\s]/g, '').replace(/^[A-Za-z$¥￥€£]+/, '').replace(/[A-Za-z元块]+$/, '');
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (!m[2] && !m[3])) return null;
  const whole = parseInt(m[2] || '0', 10);
  const frac = (m[3] || '').padEnd(3, '0');
  let cents = whole * 100 + parseInt(frac.slice(0, 2), 10);
  if (parseInt(frac[2], 10) >= 5) cents += 1;
  if (!Number.isSafeInteger(cents)) return null;
  return (m[1] === '-' ? -cents : cents) || 0;
}

/** Integer cents -> "12.34" string (no currency symbol). */
export function fromCents(cents) {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) return '';
  const n = Math.round(Number(cents));
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Read an amount from body using `<name>_cents` (integer) or `<name>` (major units). undefined = absent. */
export function pickCents(body, name) {
  if (body[`${name}_cents`] !== undefined) {
    const v = body[`${name}_cents`];
    if (v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n)) throw new HttpError(400, `${name}_cents must be an integer`);
    return n;
  }
  if (body[name] !== undefined) {
    if (body[name] === null || body[name] === '') return null;
    const c = toCents(body[name]);
    if (c === null) throw new HttpError(400, `Invalid amount for ${name}`);
    return c;
  }
  return undefined;
}

export function isCurrencyCode(c) {
  return typeof c === 'string' && /^[A-Z]{3}$/.test(c);
}

// ---------- Hashing / encoding ----------

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecodeToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlDecodeToString(s) {
  return new TextDecoder().decode(b64urlDecodeToBytes(s));
}

// ---------- Dates (occurred_at is user-local wall time: YYYY-MM-DDTHH:MM:SS, no offset) ----------

function safeTz(tz) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

export function localParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz(tz),
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const p = {};
  for (const part of f.formatToParts(date)) p[part.type] = part.value;
  return p;
}

export function todayInTz(tz, date = new Date()) {
  const p = localParts(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

export function utcToday(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function nowLocalIso(tz, date = new Date()) {
  const p = localParts(date, tz);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

const DT_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** Normalize arbitrary date input to user-local `YYYY-MM-DDTHH:MM:SS`. Returns null if unparseable. */
export function normalizeOccurredAt(input, tz) {
  if (input === undefined || input === null || input === '') return nowLocalIso(tz);
  const m = DT_RE.exec(String(input).trim());
  if (!m) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const [, y, mo, d, hh, mm, ss, zone] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null;
  if (zone) {
    const z = zone.toUpperCase() === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
    const dt = new Date(`${y}-${pad(mo)}-${pad(d)}T${pad(hh || 0)}:${mm || '00'}:${pad(ss || 0)}${z}`);
    if (Number.isNaN(dt.getTime())) return null;
    return nowLocalIso(tz, dt);
  }
  if (hh === undefined) return `${y}-${pad(mo)}-${pad(d)}T12:00:00`;
  return `${y}-${pad(mo)}-${pad(d)}T${pad(hh)}:${mm}:${pad(ss || 0)}`;
}

export function isDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

export function daysInMonth(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** [start, endExclusive) date strings for a YYYY-MM month. */
export function monthRange(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) return null;
  const [y, m] = month.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return [`${month}-01`, `${next}-01`];
}

// ---------- Users & seeding ----------

const STARTER_EXPENSE_CATEGORIES = [
  ['餐饮', 'Dining', '🍜', '#ff7a45'],
  ['超市杂货', 'Groceries', '🛒', '#52c41a'],
  ['交通', 'Transport', '🚌', '#1890ff'],
  ['加油', 'Gas', '⛽', '#fa8c16'],
  ['购物', 'Shopping', '🛍️', '#eb2f96'],
  ['房租房贷', 'Housing', '🏠', '#722ed1'],
  ['水电网络', 'Utilities', '💡', '#13c2c2'],
  ['话费通讯', 'Phone', '📱', '#2f54eb'],
  ['订阅服务', 'Subscriptions', '🔁', '#a0d911'],
  ['医疗健康', 'Health', '💊', '#f5222d'],
  ['娱乐', 'Entertainment', '🎬', '#faad14'],
  ['旅行', 'Travel', '✈️', '#36cfc9'],
  ['教育', 'Education', '📚', '#597ef7'],
  ['保险', 'Insurance', '🛡️', '#8c8c8c'],
  ['税费', 'Taxes', '🧾', '#d4380d'],
  ['礼物人情', 'Gifts', '🎁', '#ff85c0'],
  ['其他', 'Other', '📦', '#bfbfbf'],
];
const STARTER_INCOME_CATEGORIES = [
  ['工资', 'Salary', '💼', '#389e0d'],
  ['奖金', 'Bonus', '🎉', '#d48806'],
  ['投资收益', 'Investment', '📈', '#096dd9'],
  ['退款', 'Refund', '↩️', '#08979c'],
  ['其他收入', 'Other income', '💰', '#8c8c8c'],
];

export function userDefaults(env) {
  return {
    currency: /^[A-Z]{3}$/.test(env.DEFAULT_CURRENCY || '') ? env.DEFAULT_CURRENCY : 'CAD',
    timezone: env.DEFAULT_TIMEZONE || 'America/Edmonton',
  };
}

/**
 * Get-or-create a user. On first creation seeds starter categories and a default account.
 * Safe under concurrent first requests (INSERT OR IGNORE + only the winner seeds).
 */
export async function ensureUser(env, { id, email = null, displayName = null, provider = 'single' }) {
  const db = env.DB;
  const existing = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (existing) {
    if (email && existing.email !== email) {
      await db.prepare('UPDATE users SET email = ?, updated_at = ? WHERE id = ?').bind(email, nowIso(), id).run();
      existing.email = email;
    }
    return existing;
  }
  const { currency, timezone } = userDefaults(env);
  const now = nowIso();
  const ins = await db
    .prepare(
      `INSERT OR IGNORE INTO users (id, email, display_name, auth_provider, default_currency, timezone, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, email, displayName, provider, currency, timezone, now, now)
    .run();
  if (ins.meta && ins.meta.changes === 1) await seedUserDefaults(env, id, currency, now);
  return await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

export async function seedUserDefaults(env, userId, currency, now = nowIso()) {
  const stmts = [];
  const expenseGroup = uuid();
  const incomeGroup = uuid();
  stmts.push(
    env.DB.prepare('INSERT INTO category_groups (id, user_id, name, name_en, kind, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .bind(expenseGroup, userId, '日常生活', 'Everyday', 'expense', now),
    env.DB.prepare('INSERT INTO category_groups (id, user_id, name, name_en, kind, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .bind(incomeGroup, userId, '收入', 'Income', 'income', now),
  );
  const catStmt = env.DB.prepare(
    `INSERT INTO categories (id, user_id, name, name_en, kind, icon, color, parent_id, sort_order, created_at, group_id, tip_expected)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  );
  let order = 0;
  for (const [name, en, icon, color] of STARTER_EXPENSE_CATEGORIES) {
    stmts.push(catStmt.bind(uuid(), userId, name, en, 'expense', icon, color, order++, now, expenseGroup, name === '餐饮' ? 1 : 0));
  }
  for (const [name, en, icon, color] of STARTER_INCOME_CATEGORIES) {
    stmts.push(catStmt.bind(uuid(), userId, name, en, 'income', icon, color, order++, now, incomeGroup, 0));
  }
  stmts.push(
    env.DB.prepare(
      `INSERT INTO accounts (id, user_id, name, type, currency, balance_cents, is_default, archived, created_at, updated_at)
       VALUES (?, ?, ?, 'cash', ?, 0, 1, 0, ?, ?)`
    ).bind(uuid(), userId, '默认账户', currency, now, now)
  );
  await env.DB.batch(stmts);
}

// ---------- Misc ----------

export function parseTags(v) {
  if (v === undefined || v === null || v === '') return [];
  let arr = v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('[')) {
      try {
        arr = JSON.parse(t);
      } catch {
        arr = t.split(/[,，#\s]+/);
      }
    } else {
      arr = t.split(/[,，#\s]+/);
    }
  }
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => String(x).trim()).filter(Boolean).map((x) => x.slice(0, 32)))].slice(0, 20);
}

export function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

export function str(v, max = 500) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
