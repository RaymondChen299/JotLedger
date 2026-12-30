// Per-user AI settings + two backup pathways:
//   1) Database backup (ledger data, NO secrets)       GET /api/export/database · POST /api/import/database
//   2) Personal vault (profile + AI settings + secrets, optional PBKDF2+AES-GCM encryption)
//                                                      POST /api/export/personal-vault · POST /api/import/personal-vault
// All of these reject Bearer API tokens (Shortcut tokens must never read/modify keys or export data).
import { json, errorResponse, HttpError, readJson, nowIso, str, isCurrencyCode, uuid } from '../utils.js';
import { ALLOWED_RECEIPT_MIME, normalizeMime } from '../storage.js';
import { sealApiKey, openApiKey, maskApiKey, decryptVault, settingsSecret, VAULT_FORMAT, MAX_WORKER_PBKDF2_ITERATIONS } from '../crypto.js';
import {
  loadAiSettings, effectiveSettings, resolveActiveKey, getAiUsage, testGeminiConnection, aiDailyMax,
  DEFAULT_FALLBACK_MODEL, serverAllowedModels, isServerAllowedModel,
} from '../ai.js';
import { DEFAULT_SYMBOL_MAP, loadCurrencySettings, getRate, refreshFxRates } from '../fx.js';
import { seedUserDefaults } from '../utils.js';
import { applyBody, baseInput, createTransaction } from './transactions.js';
import { stepUpConfig, requireStepUp } from '../stepup.js';
import { bumpSessionVersion } from '../auth.js';

const DB_FORMAT = 'jotledger-db-v1';
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_IMPORT_ROWS = 100_000;
const BATCH_SIZE = 50;
const MAX_SPREADSHEET_BATCH = 50;
const AI_TEST_COOLDOWN_MS = 15_000;
const FX_REFRESH_COOLDOWN_MS = 60_000;
const cooldownMap = new Map();

function checkUserCooldown(bucket, userId, cooldownMs) {
  const now = Date.now();
  const key = `${bucket}:${userId}`;
  const until = cooldownMap.get(key) || 0;
  if (until > now) return Math.max(1, Math.ceil((until - now) / 1000));
  if (cooldownMap.size > 1000) {
    for (const [k, exp] of cooldownMap) if (exp <= now) cooldownMap.delete(k);
  }
  cooldownMap.set(key, now + cooldownMs);
  return 0;
}

function isValidImportedReceipt(r, userId) {
  if (!STORAGE_TYPES.includes(r.storage_type)) return false;
  const key = r.storage_key;
  if (typeof key !== 'string' || !key || key.length > 2048 || /[\x00-\x1f\x7f]/.test(key)) return false;
  if (r.mime_type !== undefined && r.mime_type !== null && r.mime_type !== '') {
    if (typeof r.mime_type !== 'string' || !ALLOWED_RECEIPT_MIME.includes(normalizeMime(r.mime_type))) return false;
  }
  if (r.storage_type === 'r2') {
    if (!key.startsWith(`${userId}/`) || key.startsWith('/') || key.includes('..') || key.includes('\\')) return false;
    return true;
  }
  if (r.storage_type === 'external_url') return /^https?:\/\//i.test(key);
  if (r.storage_type === 'webdav') return /^(https?|webdavs?|dav):\/\//i.test(key);
  if (r.storage_type === 'nas_sftp') return !/^(javascript|data|vbscript|file):/i.test(key) && !key.includes('..');
  return true;
}
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const KEY_RE = /^[\x21-\x7e]{16,256}$/;
const ACTIONS = ['stop', 'fallback_model'];
const PERIODS = ['daily', 'weekly', 'monthly'];
const MODEL_PRESETS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-4-hydrogen'];

// Ledger tables: whitelist of columns + conflict target. `user_id` is always forced to the caller.
const LEDGER_TABLES = [
  { name: 'accounts', pk: ['id'], cols: ['id', 'user_id', 'name', 'type', 'currency', 'institution', 'last4', 'balance_cents', 'credit_limit_cents', 'billing_day', 'is_default', 'archived', 'created_at', 'updated_at', 'card_brand', 'is_multicurrency', 'low_balance_alert_cents', 'payment_due_day', 'autopay_enabled', 'autopay_mode', 'autopay_fixed_cents', 'autopay_source_account_id', 'last_autopay_month', 'interest_enabled', 'annual_interest_rate', 'interest_compounding', 'interest_payout_day', 'last_interest_month'], order: 'created_at' },
  { name: 'category_groups', pk: ['id'], cols: ['id', 'user_id', 'name', 'name_en', 'kind', 'sort_order', 'created_at'], order: 'sort_order' },
  { name: 'categories', pk: ['id'], cols: ['id', 'user_id', 'name', 'name_en', 'kind', 'icon', 'color', 'parent_id', 'sort_order', 'created_at', 'group_id', 'tip_expected'], order: 'sort_order' },
  { name: 'account_identifiers', pk: ['id'], cols: ['id', 'user_id', 'account_id', 'kind', 'brand', 'last4', 'label', 'created_at'], order: 'created_at' },
  { name: 'reward_accounts', pk: ['id'], cols: ['id', 'user_id', 'name', 'reward_type', 'unit_name', 'initial_units', 'notes', 'archived', 'created_at', 'updated_at'], order: 'created_at' },
  { name: 'card_reward_settings', pk: ['user_id', 'account_id'], cols: ['user_id', 'account_id', 'reward_type', 'cashback_bps', 'points_per_currency', 'reward_account_id', 'settlement_frequency', 'settlement_threshold_cents', 'cash_destination', 'destination_account_id', 'updated_at'], order: 'updated_at' },
  { name: 'transactions', pk: ['id'], cols: ['id', 'user_id', 'kind', 'merchant', 'description', 'amount_cents', 'currency', 'exchange_rate', 'base_amount_cents', 'subtotal_cents', 'tax_cents', 'tax_label', 'tip_cents', 'discount_cents', 'account_id', 'category_id', 'payment_method', 'occurred_at', 'source', 'idempotency_key', 'tags_json', 'raw_input', 'ai_confidence', 'status', 'created_at', 'updated_at', 'to_account_id', 'to_amount_cents', 'to_currency', 'fx_source', 'exchange_rate_date', 'exchange_rate_provider', 'reimbursable', 'reimbursement_status', 'reimbursement_source', 'reimbursement_run_id', 'reimbursement_external_ref', 'reimbursement_confirmation_source', 'reimbursement_confirmed_at', 'reimbursement_confirmed_by', 'reimbursement_note'], order: 'occurred_at' },
  { name: 'transaction_items', pk: ['id'], cols: ['id', 'transaction_id', 'user_id', 'name', 'quantity', 'unit_price_cents', 'total_cents', 'category_hint'], order: 'id' },
  { name: 'receipts', pk: ['id'], cols: ['id', 'transaction_id', 'user_id', 'storage_type', 'storage_key', 'mime_type', 'size_bytes', 'original_filename', 'ocr_json', 'created_at'], order: 'created_at' },
  { name: 'recurring_rules', pk: ['id'], cols: ['id', 'user_id', 'name', 'kind', 'merchant', 'amount_cents', 'currency', 'account_id', 'category_id', 'schedule_type', 'day_of_month', 'day_of_week', 'interval_days', 'next_run_date', 'last_run_date', 'auto_post', 'enabled', 'notes', 'created_at', 'updated_at'], order: 'created_at' },
  { name: 'budgets', pk: ['id'], cols: ['id', 'user_id', 'category_id', 'period', 'limit_cents', 'currency', 'created_at', 'updated_at'], order: 'created_at' },
  { name: 'account_balances', pk: ['account_id', 'currency'], cols: ['account_id', 'user_id', 'currency', 'balance_cents', 'updated_at'], order: 'account_id' },
  { name: 'user_currency_settings', pk: ['user_id'], cols: ['user_id', 'default_currency', 'symbol_map_json', 'manual_rates_json', 'auto_fx_enabled', 'updated_at'], order: 'user_id' },
  { name: 'ai_usage_periods', pk: ['period_key', 'user_id'], cols: ['period_key', 'user_id', 'primary_used', 'fallback_used', 'last_model', 'updated_at'], order: 'updated_at' },
  { name: 'ai_usage_daily', pk: ['date_utc', 'user_id'], cols: ['date_utc', 'user_id', 'used_requests', 'updated_at'], order: 'date_utc' },
  { name: 'reward_events', pk: ['id'], cols: ['id', 'user_id', 'reward_account_id', 'card_account_id', 'transaction_id', 'reward_type', 'event_type', 'status', 'units', 'amount_cents', 'unit_name', 'note', 'idempotency_key', 'occurred_at', 'created_at'], order: 'occurred_at' },
];
const STORAGE_TYPES = ['r2', 'webdav', 'nas_sftp', 'ios_photo_id', 'external_url'];
const NON_IMPORTABLE_USAGE_TABLES = new Set(['ai_usage_periods', 'ai_usage_daily']);
const IMPORT_DEFAULTS = {
  accounts: { balance_cents: 0, is_default: 0, archived: 0, is_multicurrency: 0, autopay_enabled: 0, autopay_mode: 'full', interest_enabled: 0, interest_compounding: 'monthly' },
  categories: { group_id: null, tip_expected: 0 },
  reward_accounts: { initial_units: 0, archived: 0 },
  card_reward_settings: { reward_type: 'none', settlement_frequency: 'statement', cash_destination: 'statement_credit' },
  reward_events: { status: 'posted' },
  transactions: { to_account_id: null, to_amount_cents: null, to_currency: null, fx_source: null, exchange_rate_date: null, exchange_rate_provider: null, reimbursable: 0 },
};

const PROFILE_COLS = 'id, email, display_name, auth_provider, default_currency, timezone, created_at, updated_at';

// ---------- AI settings ----------

function validTz(tz) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function intIn(v, min, max, name) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be an integer ${min}..${max}`);
  return n;
}

function modelField(v, name) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !MODEL_RE.test(v.trim())) throw new HttpError(400, `${name} is not a valid model name`);
  return v.trim();
}

/** Raw (un-resolved) settings with defaults for a user without a row. */
function rawSettings(env, row) {
  if (row) return { ...row };
  return {
    user_id: null, gemini_api_key_enc: null, gemini_api_key_hint: null, primary_model: null, fallback_model: DEFAULT_FALLBACK_MODEL,
    quota_limit: aiDailyMax(env), fallback_quota_limit: 50, quota_action: 'stop', quota_reset_period: 'daily',
    quota_reset_hour: 0, quota_reset_day: 1, quota_reset_tz: env.DEFAULT_TIMEZONE || 'America/Edmonton',
  };
}

/** Validate + merge `input` over the current row, then upsert. Used by PUT and vault import. */
async function applyAiSettings(env, userId, input) {
  const cur = rawSettings(env, await loadAiSettings(env, userId));
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);

  if (input.clear_api_key === true) {
    cur.gemini_api_key_enc = null;
    cur.gemini_api_key_hint = null;
  }
  if (typeof input.gemini_api_key === 'string' && input.gemini_api_key.trim()) {
    const key = input.gemini_api_key.trim();
    if (!KEY_RE.test(key)) throw new HttpError(400, 'gemini_api_key format looks invalid');
    cur.gemini_api_key_enc = await sealApiKey(env, key, userId);
    cur.gemini_api_key_hint = maskApiKey(key);
  }
  const hasUserKey = !!cur.gemini_api_key_enc;

  if (has('primary_model')) {
    const m = modelField(input.primary_model, 'primary_model');
    if (!hasUserKey && m && !isServerAllowedModel(env, m)) {
      throw new HttpError(400, `Model "${m}" is not permitted with the shared server key. Allowed models: ${serverAllowedModels(env).join(', ')}`);
    }
    cur.primary_model = m;
  }
  if (has('fallback_model')) {
    const m = modelField(input.fallback_model, 'fallback_model');
    if (!hasUserKey && m && !isServerAllowedModel(env, m)) {
      throw new HttpError(400, `Fallback model "${m}" is not permitted with the shared server key. Allowed models: ${serverAllowedModels(env).join(', ')}`);
    }
    cur.fallback_model = m;
  }
  if (has('quota_limit')) cur.quota_limit = intIn(input.quota_limit, 0, 1_000_000, 'quota_limit');
  if (has('fallback_quota_limit')) cur.fallback_quota_limit = intIn(input.fallback_quota_limit, 0, 1_000_000, 'fallback_quota_limit');
  if (has('quota_action')) {
    if (!ACTIONS.includes(input.quota_action)) throw new HttpError(400, `quota_action must be one of ${ACTIONS.join('|')}`);
    cur.quota_action = input.quota_action;
  }
  if (has('quota_reset_period')) {
    if (!PERIODS.includes(input.quota_reset_period)) throw new HttpError(400, `quota_reset_period must be one of ${PERIODS.join('|')}`);
    cur.quota_reset_period = input.quota_reset_period;
  }
  if (has('quota_reset_hour')) cur.quota_reset_hour = intIn(input.quota_reset_hour, 0, 23, 'quota_reset_hour');
  if (has('quota_reset_day')) cur.quota_reset_day = intIn(input.quota_reset_day, 1, 28, 'quota_reset_day');
  if (has('quota_reset_tz')) {
    if (typeof input.quota_reset_tz !== 'string' || !validTz(input.quota_reset_tz)) throw new HttpError(400, 'quota_reset_tz is not a valid IANA timezone');
    cur.quota_reset_tz = input.quota_reset_tz;
  }
  if (cur.quota_reset_period === 'weekly' && (cur.quota_reset_day < 1 || cur.quota_reset_day > 7)) {
    throw new HttpError(400, 'quota_reset_day must be 1..7 (ISO weekday) for weekly');
  }
  if (!hasUserKey) {
    const serverMax = aiDailyMax(env);
    cur.quota_limit = Math.min(cur.quota_limit, serverMax);
    cur.fallback_quota_limit = Math.min(cur.fallback_quota_limit, serverMax);
    if (cur.primary_model && !isServerAllowedModel(env, cur.primary_model)) cur.primary_model = null;
    if (cur.fallback_model && !isServerAllowedModel(env, cur.fallback_model)) {
      cur.fallback_model = isServerAllowedModel(env, DEFAULT_FALLBACK_MODEL) ? DEFAULT_FALLBACK_MODEL : null;
    }
  }

  await env.DB.prepare(
    `INSERT INTO user_ai_settings (user_id, gemini_api_key_enc, gemini_api_key_hint, primary_model, fallback_model, quota_limit,
       fallback_quota_limit, quota_action, quota_reset_period, quota_reset_hour, quota_reset_day, quota_reset_tz, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET gemini_api_key_enc = excluded.gemini_api_key_enc, gemini_api_key_hint = excluded.gemini_api_key_hint,
       primary_model = excluded.primary_model, fallback_model = excluded.fallback_model, quota_limit = excluded.quota_limit,
       fallback_quota_limit = excluded.fallback_quota_limit, quota_action = excluded.quota_action,
       quota_reset_period = excluded.quota_reset_period, quota_reset_hour = excluded.quota_reset_hour,
       quota_reset_day = excluded.quota_reset_day, quota_reset_tz = excluded.quota_reset_tz, updated_at = excluded.updated_at`
  ).bind(userId, cur.gemini_api_key_enc, cur.gemini_api_key_hint, cur.primary_model, cur.fallback_model, cur.quota_limit,
    cur.fallback_quota_limit, cur.quota_action, cur.quota_reset_period, cur.quota_reset_hour, cur.quota_reset_day,
    cur.quota_reset_tz, nowIso()).run();
}

async function settingsView(env, user) {
  const row = await loadAiSettings(env, user.id);
  const { source } = await resolveActiveKey(env, row);
  const eff = effectiveSettings(env, row, { keySource: source });
  return {
    settings: {
      ...eff,
      primary_model_raw: row ? row.primary_model : null,
      has_user_key: !!(row && row.gemini_api_key_enc),
      key_hint: row && row.gemini_api_key_enc ? row.gemini_api_key_hint : null,
      key_encrypted: !!(row && row.gemini_api_key_enc && row.gemini_api_key_enc.startsWith('enc:')),
      server_key_configured: !!env.GEMINI_API_KEY,
      key_source: source,
      server_daily_max: aiDailyMax(env),
      server_allowed_models: serverAllowedModels(env),
      encryption_available: !!settingsSecret(env),
      updated_at: row ? row.updated_at : null,
      model_presets: MODEL_PRESETS,
    },
    usage: await getAiUsage(env, user.id),
  };
}

// ---------- Ledger export / import ----------

async function exportLedger(env, userId) {
  const stmts = LEDGER_TABLES.map((t) =>
    env.DB.prepare(`SELECT ${t.cols.join(', ')} FROM ${t.name} WHERE user_id = ? ORDER BY ${t.order}`).bind(userId));
  const results = await env.DB.batch(stmts);
  const out = {};
  LEDGER_TABLES.forEach((t, i) => { out[t.name] = results[i].results; });
  return out;
}

function upsertSql(t) {
  const upd = t.cols.filter((c) => !t.pk.includes(c)).map((c) => `${c} = excluded.${c}`).join(', ');
  // Only update rows that already belong to the same user; foreign rows with a colliding id are left untouched.
  return `INSERT INTO ${t.name} (${t.cols.join(', ')}) VALUES (${t.cols.map(() => '?').join(', ')})
    ON CONFLICT (${t.pk.join(', ')}) DO UPDATE SET ${upd} WHERE ${t.name}.user_id = excluded.user_id`;
}

async function importLedger(env, user, ledger, accountMap = {}) {
  if (!ledger || typeof ledger !== 'object') throw new HttpError(400, 'Missing ledger data');
  ledger = await applyAccountMapping(env, user, ledger, accountMap);
  ledger = await remapForeignIds(env, user, ledger);
  let total = 0;
  for (const t of LEDGER_TABLES) {
    if (ledger[t.name] !== undefined && !Array.isArray(ledger[t.name])) throw new HttpError(400, `${t.name} must be an array`);
    total += (ledger[t.name] || []).length;
  }
  if (total > MAX_IMPORT_ROWS) throw new HttpError(413, `Too many rows (max ${MAX_IMPORT_ROWS})`);

  const stmts = [];
  const tableOf = [];
  const skipped = { transactions: 0, receipts: 0 };
  const idempotencyIds = new Map();
  const incoming = (ledger.transactions || []).filter((r) => r && typeof r.idempotency_key === 'string' && r.idempotency_key);
  const reimbRefIds = new Map();
  const reimbIncoming = (ledger.transactions || []).filter((r) => r && typeof r.reimbursement_external_ref === 'string' && r.reimbursement_external_ref);
  for (let i = 0; i < reimbIncoming.length; i += 50) {
    const refs = [...new Set(reimbIncoming.slice(i, i + 50).map((r) => r.reimbursement_external_ref))];
    const { results } = await env.DB.prepare(
      `SELECT reimbursement_external_ref AS ref, id FROM transactions WHERE user_id = ? AND reimbursement_external_ref IN (${refs.map(() => '?').join(',')})`
    ).bind(user.id, ...refs).all();
    for (const row of results) reimbRefIds.set(row.ref, row.id);
  }
  for (let i = 0; i < incoming.length; i += 50) {
    const keys = [...new Set(incoming.slice(i, i + 50).map((r) => r.idempotency_key))];
    if (!keys.length) continue;
    const { results } = await env.DB.prepare(
      `SELECT idempotency_key, id FROM transactions WHERE user_id = ? AND idempotency_key IN (${keys.map(() => '?').join(',')})`
    ).bind(user.id, ...keys).all();
    for (const row of results) idempotencyIds.set(row.idempotency_key, row.id);
  }
  for (const t of LEDGER_TABLES) {
    if (NON_IMPORTABLE_USAGE_TABLES.has(t.name)) continue; // Never allow backups to overwrite or reset server-key AI usage
    const sql = upsertSql(t);
    for (const r of ledger[t.name] || []) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new HttpError(400, `${t.name}: invalid row`);
      if (t.name === 'receipts' && !isValidImportedReceipt(r, user.id)) {
        skipped.receipts++;
        continue; // Invalid MIME, unsafe URI/path, or foreign R2 key
      }
      if (t.name === 'transactions' && r.idempotency_key) {
        const priorId = idempotencyIds.get(r.idempotency_key);
        if (priorId && priorId !== r.id) { skipped.transactions++; continue; }
        idempotencyIds.set(r.idempotency_key, r.id);
      }
      if (t.name === 'transactions' && typeof r.reimbursement_external_ref === 'string' && r.reimbursement_external_ref) {
        const priorId = reimbRefIds.get(r.reimbursement_external_ref);
        if (priorId && priorId !== r.id) { skipped.transactions++; continue; }
        reimbRefIds.set(r.reimbursement_external_ref, r.id);
      }
      const vals = t.cols.map((c) => {
        if (c === 'user_id') return user.id;
        const v = r[c];
        if (v === undefined || v === null) return IMPORT_DEFAULTS[t.name]?.[c] ?? null;
        if (typeof v === 'object') throw new HttpError(400, `${t.name}.${c}: nested values are not allowed`);
        return typeof v === 'boolean' ? (v ? 1 : 0) : v;
      });
      for (const k of t.pk) {
        const v = vals[t.cols.indexOf(k)];
        if (typeof v !== 'string' || !v || v.length > 200) throw new HttpError(400, `${t.name}: invalid ${k}`);
      }
      stmts.push(env.DB.prepare(sql).bind(...vals));
      tableOf.push(t.name);
    }
  }

  const counts = Object.fromEntries(LEDGER_TABLES.map((t) => [t.name, 0]));
  try {
    for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
      const res = await env.DB.batch(stmts.slice(i, i + BATCH_SIZE));
      res.forEach((r, j) => { counts[tableOf[i + j]] += r.meta && r.meta.changes ? 1 : 0; });
    }
  } catch (e) {
    console.log(JSON.stringify({ level: 'warn', msg: 'import failed', err: String(e && e.message).slice(0, 200) }));
    throw new HttpError(400, 'Import failed: data violates schema constraints (rows imported before the failure are kept; re-importing is safe)');
  }
  return { ...counts, skipped };
}

async function applyAccountMapping(env, user, source, accountMap = {}) {
  const ledger = JSON.parse(JSON.stringify(source));
  if (!accountMap || typeof accountMap !== 'object' || Array.isArray(accountMap)) throw new HttpError(400, 'account_map must be an object');
  const rows = ledger.accounts || [];
  const idMap = new Map();
  const targets = new Set();
  for (const row of rows) {
    if (!row?.id) continue;
    const selected = Object.hasOwn(accountMap, row.id) ? accountMap[row.id] : undefined;
    if (!selected) continue;
    if (selected === 'create') {
      const collision = await env.DB.prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ?').bind(row.id, user.id).first();
      if (collision) { const createdId = uuid(); idMap.set(row.id, createdId); row.id = createdId; }
      continue;
    }
    if (typeof selected !== 'string' || selected.length > 200) throw new HttpError(400, 'account_map contains an invalid target');
    const target = await env.DB.prepare('SELECT id, type, currency, is_multicurrency, balance_cents FROM accounts WHERE id = ? AND user_id = ?').bind(selected, user.id).first();
    if (!target) throw new HttpError(400, 'account_map target is not owned by this user');
    if (target.type !== row.type || (target.currency !== row.currency && !target.is_multicurrency)) throw new HttpError(409, `Mapped account must match source type and currency: ${row.name}`);
    if (targets.has(target.id)) throw new HttpError(409, 'Two imported accounts cannot map to the same account');
    targets.add(target.id);
    if (target.id !== row.id && (ledger.transactions || []).length) {
      const used = await env.DB.prepare('SELECT 1 FROM transactions WHERE user_id = ? AND (account_id = ? OR to_account_id = ?) LIMIT 1').bind(user.id, target.id, target.id).first();
      if (used) throw new HttpError(409, `Mapped account ${row.name} already has transactions; choose create to preserve balances`);
    }
    idMap.set(row.id, target.id);
    row.id = target.id;
    if (!(ledger.transactions || []).length) row.balance_cents = target.balance_cents;
  }
  const rewrite = (records, fields) => {
    for (const record of records || []) for (const field of fields) if (idMap.has(record[field])) record[field] = idMap.get(record[field]);
  };
  for (const table of ['accounts', 'transactions', 'recurring_rules', 'card_reward_settings', 'account_identifiers']) {
    rewrite(ledger[table], ['account_id', 'to_account_id', 'autopay_source_account_id', 'destination_account_id']);
  }
  rewrite(ledger.account_identifiers, ['account_id']);
  rewrite(ledger.account_balances, ['account_id']);
  rewrite(ledger.reward_events, ['card_account_id']);
  return ledger;
}

async function validateAccountMapping(env, user, rows, accountMap, hasTransactions) {
  if (!accountMap || typeof accountMap !== 'object' || Array.isArray(accountMap)) throw new HttpError(400, 'account_map must be an object');
  const used = new Set();
  for (const row of rows || []) {
    const selected = row?.id && Object.hasOwn(accountMap, row.id) ? accountMap[row.id] : undefined;
    if (!selected || selected === 'create') continue;
    if (typeof selected !== 'string') throw new HttpError(400, 'account_map contains an invalid target');
    const target = await env.DB.prepare('SELECT id, type, currency, is_multicurrency FROM accounts WHERE id = ? AND user_id = ?').bind(selected, user.id).first();
    if (!target) throw new HttpError(400, 'account_map target is not owned by this user');
    if (target.type !== row.type || (target.currency !== row.currency && !target.is_multicurrency)) throw new HttpError(409, `Mapped account must match source type and currency: ${row.name}`);
    if (used.has(target.id)) throw new HttpError(409, 'Two imported accounts cannot map to the same account');
    used.add(target.id);
    if (target.id !== row.id && hasTransactions) {
      const history = await env.DB.prepare('SELECT 1 FROM transactions WHERE user_id = ? AND (account_id = ? OR to_account_id = ?) LIMIT 1').bind(user.id, target.id, target.id).first();
      if (history) throw new HttpError(409, `Mapped account ${row.name} already has transactions; choose create to preserve balances`);
    }
  }
}

async function remapForeignIds(env, user, source) {
  const ledger = JSON.parse(JSON.stringify(source));
  const mapTable = async (table) => {
    const map = new Map();
    const ids = [...new Set((ledger[table] || []).map((row) => row?.id).filter((id) => typeof id === 'string' && id))];
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const chunk = ids.slice(i, i + BATCH_SIZE);
      const { results } = await env.DB.prepare(`SELECT id, user_id FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      for (const collision of results) if (collision.user_id !== user.id) map.set(collision.id, uuid());
    }
    return map;
  };
  const accountIds = await mapTable('accounts');
  const groupIds = await mapTable('category_groups');
  const categoryIds = await mapTable('categories');
  const rewardIds = await mapTable('reward_accounts');
  const renameId = (rows, field, map) => { for (const row of rows || []) if (map.has(row[field])) row[field] = map.get(row[field]); };
  renameId(ledger.accounts, 'id', accountIds);
  renameId(ledger.category_groups, 'id', groupIds);
  renameId(ledger.categories, 'id', categoryIds);
  renameId(ledger.categories, 'group_id', groupIds);
  renameId(ledger.categories, 'parent_id', categoryIds);
  renameId(ledger.reward_accounts, 'id', rewardIds);
  for (const field of ['account_id', 'to_account_id', 'autopay_source_account_id', 'destination_account_id']) {
    for (const table of ['transactions', 'recurring_rules', 'accounts', 'budgets', 'card_reward_settings', 'account_identifiers']) renameId(ledger[table], field, accountIds);
  }
  renameId(ledger.card_reward_settings, 'reward_account_id', rewardIds);
  renameId(ledger.reward_events, 'reward_account_id', rewardIds);
  renameId(ledger.reward_events, 'card_account_id', accountIds);
  renameId(ledger.transactions, 'category_id', categoryIds);
  renameId(ledger.recurring_rules, 'category_id', categoryIds);
  renameId(ledger.budgets, 'category_id', categoryIds);
  renameId(ledger.account_balances, 'account_id', accountIds);
  return ledger;
}

async function personalProfileLedger(env, user, data, accountMap = {}) {
  const accountProfiles = Array.isArray(data.account_profiles) ? data.account_profiles : [];
  const accounts = [];
  const balances = [];
  for (const profile of accountProfiles) {
    if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string') continue;
    const mapped = Object.hasOwn(accountMap, profile.id) ? accountMap[profile.id] : undefined;
    const mappedId = mapped && mapped !== 'create' ? mapped : profile.id;
    const existing = await env.DB.prepare('SELECT balance_cents FROM accounts WHERE id = ? AND user_id = ?').bind(mappedId, user.id).first();
    const balance = mapped === 'create' ? 0 : (existing?.balance_cents ?? 0);
    accounts.push({ ...profile, balance_cents: balance, user_id: user.id, created_at: profile.created_at || nowIso(), updated_at: nowIso() });
    if (profile.is_multicurrency) balances.push({ account_id: profile.id, user_id: user.id, currency: profile.currency, balance_cents: balance, updated_at: nowIso() });
  }
  return importLedger(env, user, {
    accounts,
    account_balances: balances,
    account_identifiers: Array.isArray(data.account_identifiers) ? data.account_identifiers : [],
    reward_accounts: Array.isArray(data.reward_accounts) ? data.reward_accounts : [],
    card_reward_settings: Array.isArray(data.card_reward_settings) ? data.card_reward_settings : [],
    category_groups: Array.isArray(data.category_groups) ? data.category_groups : [],
    categories: Array.isArray(data.categories) ? data.categories : [],
  }, accountMap);
}

async function importSpreadsheetBatch(env, user, rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_SPREADSHEET_BATCH) {
    throw new HttpError(400, `transactions must contain 1-${MAX_SPREADSHEET_BATCH} rows`);
  }
  const result = { imported: 0, duplicates: 0, errors: [] };
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const rowNumber = Number.isInteger(row?.row_number) ? row.row_number : index + 1;
    try {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new HttpError(400, 'invalid transaction row');
      const input = applyBody(baseInput(user), row, user);
      input.merchant = input.merchant || str(row.category_label, 120) || (input.kind === 'income' ? '导入收入' : input.kind === 'transfer' ? '账户转账' : '导入支出');
      input.description = input.description || null;
      input.source = 'import';
      input.idempotency_key = str(row.idempotency_key, 200);
      if (!input.idempotency_key) throw new HttpError(400, 'missing import idempotency key');
      if (input.currency !== user.default_currency && (row.exchange_rate === undefined || row.exchange_rate === null || row.exchange_rate === '')) {
        const fx = await getRate(env, user, input.currency, user.default_currency);
        if (fx.source === 'fallback') throw new HttpError(400, `无法取得 ${input.currency}→${user.default_currency} 汇率，请补充汇率后重试`);
        input.exchange_rate = fx.rate;
        input.fx_source = fx.source === 'manual' ? 'manual' : 'auto';
        input.exchange_rate_date = fx.rate_date;
        input.exchange_rate_provider = fx.source;
      }
      const created = await createTransaction(env, user, input);
      if (created.duplicate) result.duplicates++;
      else result.imported++;
    } catch (error) {
      result.errors.push({ row_number: rowNumber, error: error instanceof HttpError ? error.message : '该行未能导入' });
    }
  }
  return result;
}

async function restoreProfile(env, user, p) {
  if (!p || typeof p !== 'object') return false;
  const name = str(p.display_name, 120);
  const cur = typeof p.default_currency === 'string' && isCurrencyCode(p.default_currency.toUpperCase()) ? p.default_currency.toUpperCase() : null;
  const tz = typeof p.timezone === 'string' && validTz(p.timezone) ? p.timezone : null;
  if (cur && cur !== user.default_currency) {
    const tx = await env.DB.prepare('SELECT 1 FROM transactions WHERE user_id = ? LIMIT 1').bind(user.id).first();
    if (tx) throw new HttpError(409, 'default_currency cannot change after transactions exist; historical base amounts use the current currency');
  }
  await env.DB.prepare(
    'UPDATE users SET display_name = COALESCE(?, display_name), default_currency = COALESCE(?, default_currency), timezone = COALESCE(?, timezone), updated_at = ? WHERE id = ?'
  ).bind(name || null, cur, tz, nowIso(), user.id).run();
  return true;
}

const fileHeaders = (name) => ({ 'Content-Disposition': `attachment; filename="${name}"` });
const today = () => new Date().toISOString().slice(0, 10);

async function currencySettingsRoute(ctx) {
  const { request, env, user } = ctx;
  const method = request.method;
  if (method === 'GET') return json({ settings: await loadCurrencySettings(env, user), symbol_presets: DEFAULT_SYMBOL_MAP });
  if (method !== 'PUT') return errorResponse(405, 'Use GET or PUT');
  const body = await readJson(request);
  const current = await loadCurrencySettings(env, user);
  const currency = body.default_currency === undefined ? user.default_currency : String(body.default_currency).toUpperCase();
  if (!isCurrencyCode(currency)) throw new HttpError(400, 'default_currency must be a 3-letter ISO code');
  if (currency !== user.default_currency) {
    const used = await env.DB.prepare('SELECT 1 FROM transactions WHERE user_id = ? LIMIT 1').bind(user.id).first();
    if (used) throw new HttpError(409, 'default_currency cannot change after transactions exist; historical base amounts use the current currency');
  }
  let symbolMap = current.symbol_map;
  if (body.symbol_map !== undefined) {
    if (!body.symbol_map || typeof body.symbol_map !== 'object' || Array.isArray(body.symbol_map)) throw new HttpError(400, 'symbol_map must be an object');
    symbolMap = {};
    for (const [symbol, code] of Object.entries(body.symbol_map)) {
      if (!symbol || symbol.length > 6 || (code !== null && (typeof code !== 'string' || !isCurrencyCode(code.toUpperCase())))) {
        throw new HttpError(400, 'symbol_map keys must be 1-6 characters and values must be ISO currency codes');
      }
      if (code === null && symbol !== '$') throw new HttpError(400, 'only the $ symbol may follow the default currency');
      symbolMap[symbol] = code === null ? null : code.toUpperCase();
    }
    if (symbolMap.$ === undefined) symbolMap.$ = current.symbol_map.$ === user.default_currency ? null : current.symbol_map.$;
  }
  let manualRates = current.manual_rates;
  if (body.manual_rates !== undefined) {
    if (!body.manual_rates || typeof body.manual_rates !== 'object' || Array.isArray(body.manual_rates)) throw new HttpError(400, 'manual_rates must be an object');
    manualRates = {};
    for (const [pair, value] of Object.entries(body.manual_rates)) {
      const rate = Number(value);
      if (!/^[A-Z]{3}:[A-Z]{3}$/.test(pair) || !Number.isFinite(rate) || rate <= 0) throw new HttpError(400, 'manual_rates keys must be FROM:TO and values must be positive numbers');
      manualRates[pair] = rate;
    }
  }
  let autoFx = current.auto_fx_enabled ? 1 : 0;
  if (body.auto_fx_enabled !== undefined) {
    if (typeof body.auto_fx_enabled !== 'boolean') throw new HttpError(400, 'auto_fx_enabled must be boolean');
    autoFx = body.auto_fx_enabled ? 1 : 0;
  }
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET default_currency = ?, updated_at = ? WHERE id = ?').bind(currency, now, user.id),
    env.DB.prepare(
      `INSERT INTO user_currency_settings (user_id, default_currency, symbol_map_json, manual_rates_json, auto_fx_enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET default_currency = excluded.default_currency, symbol_map_json = excluded.symbol_map_json,
         manual_rates_json = excluded.manual_rates_json, auto_fx_enabled = excluded.auto_fx_enabled, updated_at = excluded.updated_at`
    ).bind(user.id, currency, JSON.stringify(symbolMap), JSON.stringify(manualRates), autoFx, now),
  ]);
  const refreshedUser = { ...user, default_currency: currency };
  return json({ settings: await loadCurrencySettings(env, refreshedUser), symbol_presets: DEFAULT_SYMBOL_MAP });
}

async function fxRatesRoute(ctx) {
  const { env, user, url } = ctx;
  const base = String(url.searchParams.get('base') || user.default_currency).toUpperCase();
  if (!isCurrencyCode(base)) throw new HttpError(400, 'base must be a 3-letter ISO code');
  const symbols = [...new Set(String(url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))];
  if (symbols.length > 50 || symbols.some((s) => !isCurrencyCode(s))) throw new HttpError(400, 'symbols must contain up to 50 ISO currency codes');
  const entries = [];
  for (const currency of symbols) entries.push([currency, await getRate(env, user, base, currency)]);
  return json({ base, rates: Object.fromEntries(entries) });
}

// ---------- Account data wipe ----------

const WIPE_TABLES = ['receipts', 'reward_events', 'transaction_items', 'transactions', 'recurring_rules', 'budgets', 'account_balances',
  'account_identifiers', 'card_reward_settings', 'accounts', 'categories', 'category_groups', 'reward_accounts', 'user_currency_settings'];
// Preserve ai_usage_periods and ai_usage_daily on wipe so wiping cannot reset shared server-key AI quotas.
const WIPE_AI_TABLES = ['user_ai_settings'];

async function wipeUserData(env, user, includeAi, reseed) {
  const { results: r2 } = await env.DB.prepare("SELECT storage_type, storage_key FROM receipts WHERE user_id = ? AND storage_type = 'r2'").bind(user.id).all();
  const tables = includeAi ? [...WIPE_TABLES, ...WIPE_AI_TABLES] : WIPE_TABLES;
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(user.id)));
  let r2Deleted = 0;
  try {
    const keys = r2.map((r) => r.storage_key).filter((k) => typeof k === 'string' && k.startsWith(`${user.id}/`));
    if (env.RECEIPTS_BUCKET && keys.length) {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        await env.RECEIPTS_BUCKET.delete(chunk); // best effort; D1 rows are already gone
        r2Deleted += chunk.length;
      }
    }
  } catch { /* best effort */ }
  if (reseed) await seedUserDefaults(env, user.id, user.default_currency);
  await bumpSessionVersion(env, user.id);
  return { ok: true, wiped: tables, r2_objects_deleted: r2Deleted, ai_settings_wiped: includeAi, reseeded: reseed };
}

// ---------- Routes ----------

const VAULT_EXPORT_PATHS = new Set(['/api/export/vault', '/api/export/personal-vault']);
const VAULT_IMPORT_PATHS = new Set(['/api/import/vault', '/api/import/personal-vault']);
const VAULT_PATHS = new Set([...VAULT_EXPORT_PATHS, ...VAULT_IMPORT_PATHS]);

export async function handleSettingsRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const path = url.pathname;
  const mine = path === '/api/settings/ai' || path === '/api/settings/ai/test' || path === '/api/settings/currency' ||
    path === '/api/fx/rates' || path === '/api/fx/refresh' || path === '/api/export/database' ||
    path === '/api/import/database' || path === '/api/import/spreadsheet' || path === '/api/settings/wipe' || VAULT_PATHS.has(path);
  if (!mine) return null;
  const m = request.method;

  if (path === '/api/settings/wipe') {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot wipe account data');
    const body = await readJson(request);
    if (stepUpConfig(env).required) await requireStepUp(ctx, body);
    else if (body.confirm !== 'DELETE_MY_DATA') throw new HttpError(400, 'confirm must be "DELETE_MY_DATA"');
    return json(await wipeUserData(env, user, body.include_ai_settings === true, body.reseed_defaults === true));
  }
  if (path === '/api/fx/rates') {
    if (m !== 'GET') return errorResponse(405, 'Use GET');
    return fxRatesRoute(ctx);
  }
  if (path === '/api/settings/currency' || path === '/api/fx/refresh') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot change currency settings or refresh rates');
    if (path === '/api/settings/currency') return currencySettingsRoute(ctx);
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const retryAfter = checkUserCooldown('fx_refresh', user.id, FX_REFRESH_COOLDOWN_MS);
    if (retryAfter) {
      const res = errorResponse(429, `FX refresh rate-limited; retry in ${retryAfter}s`, { retry_after: retryAfter });
      res.headers.set('Retry-After', String(retryAfter));
      return res;
    }
    const body = await readJson(request);
    const base = String(body.base || user.default_currency).toUpperCase();
    try { return json(await refreshFxRates(env, base)); }
    catch { throw new HttpError(503, 'FX provider unavailable'); }
  }
  if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot access settings, keys, or backups');

  if (path === '/api/settings/ai') {
    if (m === 'GET') return json(await settingsView(env, user));
    if (m === 'PUT') {
      const body = await readJson(request);
      if (body.clear_api_key === true || (typeof body.gemini_api_key === 'string' && body.gemini_api_key.trim())) {
        await requireStepUp(ctx, body);
      }
      await applyAiSettings(env, user.id, body);
      return json(await settingsView(env, user));
    }
    return errorResponse(405, 'Method not allowed');
  }
  if (path === '/api/settings/ai/test') {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const retryAfter = checkUserCooldown('ai_test', user.id, AI_TEST_COOLDOWN_MS);
    if (retryAfter) {
      const res = errorResponse(429, `Too many AI connectivity checks; retry in ${retryAfter}s`, { retry_after: retryAfter });
      res.headers.set('Retry-After', String(retryAfter));
      return res;
    }
    return json(await testGeminiConnection(env, user));
  }

  // Pathway 1 — database backup (no secrets)
  if (path === '/api/export/database') {
    if (m !== 'GET') return errorResponse(405, 'Use GET');
    await requireStepUp(ctx, {});
    const profile = await env.DB.prepare(`SELECT ${PROFILE_COLS} FROM users WHERE id = ?`).bind(user.id).first();
    const ledger = await exportLedger(env, user.id);
    const body = { format: DB_FORMAT, exported_at: nowIso(), user: profile, ...ledger };
    return json(body, 200, fileHeaders(`jotledger-db-${today()}.json`));
  }
  if (path === '/api/import/database') {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const body = await readJson(request, MAX_IMPORT_BYTES);
    if (body.format !== DB_FORMAT) throw new HttpError(400, `format must be ${DB_FORMAT}`);
    if (body.preview === true) {
      const { results: existingAccounts } = await env.DB.prepare('SELECT id, name, type, currency, archived, is_multicurrency FROM accounts WHERE user_id = ? ORDER BY archived, name').bind(user.id).all();
      return json({ preview: true, include_ledger: true, accounts: (body.accounts || []).map((a) => ({ id: a.id, name: a.name, type: a.type, currency: a.currency })), existing_accounts: existingAccounts });
    }
    await requireStepUp(ctx, body);
    await validateAccountMapping(env, user, body.accounts || [], body.account_map || {}, !!(body.transactions || []).length);
    await restoreProfile(env, user, body.user);
    return json({ ok: true, imported: await importLedger(env, user, body, body.account_map || {}) });
  }
  if (path === '/api/import/spreadsheet') {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const body = await readJson(request);
    return json(await importSpreadsheetBatch(env, user, body.transactions));
  }

  // Pathway 2 — personal vault (secrets, optional encryption)
  if (VAULT_EXPORT_PATHS.has(path)) {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const body = await readJson(request);
    await requireStepUp(ctx, body);
    // The Worker only ever returns the plaintext vault over TLS; encryption happens in the browser (public/vault-crypto.js).
    if (typeof body.passphrase === 'string' && body.passphrase) {
      throw new HttpError(400, 'Do not send the passphrase to the server: fetch the plaintext vault and encrypt it in the browser');
    }
    const row = await loadAiSettings(env, user.id);
    const eff = effectiveSettings(env, row);
    const profile = await env.DB.prepare(`SELECT ${PROFILE_COLS} FROM users WHERE id = ?`).bind(user.id).first();
    const { results: tokens } = await env.DB.prepare(
      'SELECT name, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at'
    ).bind(user.id).all();
    const data = {
      user: profile,
      ai_settings: {
        gemini_api_key: row && row.gemini_api_key_enc ? await openApiKey(env, row.gemini_api_key_enc, user.id) : null,
        primary_model: row ? row.primary_model : null,
        fallback_model: eff.fallback_model,
        quota_limit: eff.quota_limit,
        fallback_quota_limit: eff.fallback_quota_limit,
        quota_action: eff.quota_action,
        quota_reset_period: eff.quota_reset_period,
        quota_reset_hour: eff.quota_reset_hour,
        quota_reset_day: eff.quota_reset_day,
        quota_reset_tz: eff.quota_reset_tz,
      },
      api_tokens: tokens, // metadata only; token hashes cannot recover plaintext tokens
    };
    const { results: accountRows } = await env.DB.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at').bind(user.id).all();
    data.account_profiles = accountRows.map(({ balance_cents, last_autopay_month, last_interest_month, ...account }) => account);
    const [identifiers, rewardAccounts, cardRewards, groups, categories] = await env.DB.batch([
      env.DB.prepare('SELECT * FROM account_identifiers WHERE user_id = ? ORDER BY created_at').bind(user.id),
      env.DB.prepare('SELECT * FROM reward_accounts WHERE user_id = ? ORDER BY created_at').bind(user.id),
      env.DB.prepare('SELECT * FROM card_reward_settings WHERE user_id = ? ORDER BY updated_at').bind(user.id),
      env.DB.prepare('SELECT * FROM category_groups WHERE user_id = ? ORDER BY sort_order').bind(user.id),
      env.DB.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY sort_order').bind(user.id),
    ]);
    data.account_identifiers = identifiers.results;
    data.reward_accounts = rewardAccounts.results;
    data.card_reward_settings = cardRewards.results;
    data.category_groups = groups.results;
    data.categories = categories.results;
    if (body.include_ledger === true) data.ledger = await exportLedger(env, user.id);
    const payload = { exported_at: nowIso(), data };
    const vault = { format: VAULT_FORMAT, encrypted: false, ...payload };
    return json(vault, 200, fileHeaders(`jotledger-vault-${today()}.json`));
  }
  if (VAULT_IMPORT_PATHS.has(path)) {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    const body = await readJson(request, MAX_IMPORT_BYTES);
    const vault = body.vault;
    if (!vault || typeof vault !== 'object' || vault.format !== VAULT_FORMAT) throw new HttpError(400, `vault.format must be ${VAULT_FORMAT}`);
    let data;
    if (vault.encrypted === true) {
      const pass = typeof body.passphrase === 'string' ? body.passphrase : '';
      const iterations = Number(vault.iterations);
      if (!Number.isInteger(iterations) || iterations > MAX_WORKER_PBKDF2_ITERATIONS || !pass) {
        throw new HttpError(400, `Encrypted vaults must be decrypted in the browser (server PBKDF2 is capped at ${MAX_WORKER_PBKDF2_ITERATIONS} iterations); post the decrypted ${VAULT_FORMAT} JSON instead`);
      }
      try {
        data = (await decryptVault(vault, pass)).data;
      } catch {
        throw new HttpError(400, 'Wrong passphrase or corrupted vault');
      }
    } else {
      data = vault.data;
    }
    if (!data || typeof data !== 'object') throw new HttpError(400, 'Vault has no data');
    if (body.preview === true) {
      const profiles = Array.isArray(data.account_profiles) ? data.account_profiles : (data.ledger?.accounts || []);
      const { results: existingAccounts } = await env.DB.prepare('SELECT id, name, type, currency, archived, is_multicurrency FROM accounts WHERE user_id = ? ORDER BY archived, name').bind(user.id).all();
      return json({ preview: true, include_ledger: !!data.ledger, accounts: profiles.map((a) => ({ id: a.id, name: a.name, type: a.type, currency: a.currency })), existing_accounts: existingAccounts });
    }
    await requireStepUp(ctx, body);
    await validateAccountMapping(env, user, data.ledger?.accounts || data.account_profiles, body.account_map || {}, !!(data.ledger?.transactions || []).length);
    const result = { profile: false, ai_settings: false, ledger: null, accounts: 0, api_tokens_skipped: Array.isArray(data.api_tokens) ? data.api_tokens.length : 0 };
    if (data.ai_settings && typeof data.ai_settings === 'object') {
      const { clear_api_key, ...ai } = data.ai_settings; // a vault never clears the existing key
      await applyAiSettings(env, user.id, ai);
      result.ai_settings = true;
    }
    result.profile = await restoreProfile(env, user, data.user);
    if (data.ledger) result.ledger = await importLedger(env, user, data.ledger, body.account_map || {});
    else if (Array.isArray(data.account_profiles)) {
      const profileCounts = await personalProfileLedger(env, user, data, body.account_map || {});
      result.accounts = profileCounts.accounts || 0;
    }
    return json({ ok: true, restored: result });
  }
  return null;
}
