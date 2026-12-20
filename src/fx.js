import { nowIso, isCurrencyCode } from './utils.js';

const FX_URL = 'https://api.frankfurter.dev/v2/rates';
const FX_SOURCE = 'frankfurter_v2';
const CACHE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SYMBOL_MAP = Object.freeze({
  '$': null,
  'C$': 'CAD',
  'CA$': 'CAD',
  'US$': 'USD',
  'A$': 'AUD',
  'AU$': 'AUD',
  'HK$': 'HKD',
  '¥': 'CNY',
  '￥': 'CNY',
  'CN¥': 'CNY',
  'JP¥': 'JPY',
  '£': 'GBP',
  '€': 'EUR',
});

function safeObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function normalizeSymbolMap(value, defaultCurrency) {
  const out = { ...DEFAULT_SYMBOL_MAP };
  for (const [key, cur] of Object.entries(safeObject(value))) {
    if (!key || key.length > 6 || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (cur === null && key === '$') out[key] = null;
    else if (typeof cur === 'string' && isCurrencyCode(cur.toUpperCase())) out[key] = cur.toUpperCase();
  }
  if (out.$ == null) out.$ = defaultCurrency;
  return out;
}

function normalizeManualRates(value) {
  const out = {};
  for (const [pair, rate] of Object.entries(safeObject(value))) {
    const n = Number(rate);
    if (/^[A-Z]{3}:[A-Z]{3}$/.test(pair) && Number.isFinite(n) && n > 0) out[pair] = n;
  }
  return out;
}

export async function loadCurrencySettings(env, user) {
  const row = await env.DB.prepare('SELECT * FROM user_currency_settings WHERE user_id = ?').bind(user.id).first();
  const base = row?.default_currency || user.default_currency;
  return {
    default_currency: base,
    symbol_map: normalizeSymbolMap(row ? parseJson(row.symbol_map_json, {}) : {}, base),
    manual_rates: normalizeManualRates(row ? parseJson(row.manual_rates_json, {}) : {}),
    auto_fx_enabled: row ? !!row.auto_fx_enabled : true,
    updated_at: row?.updated_at || null,
  };
}

export function resolveSymbolCurrency(symbol, symbolMap, defaultCurrency) {
  const pairs = Object.entries(symbolMap || DEFAULT_SYMBOL_MAP).sort((a, b) => b[0].length - a[0].length);
  for (const [marker, code] of pairs) {
    if (symbol === marker || symbol.startsWith(marker)) return code || defaultCurrency;
  }
  return null;
}

function validPair(base, quote) {
  return isCurrencyCode(base) && isCurrencyCode(quote) && base !== quote;
}

async function cachedRate(env, base, quote, { freshOnly = false } = {}) {
  const args = [base, quote];
  let sql = 'SELECT rate, rate_date, source, fetched_at FROM fx_rates WHERE base_currency = ? AND quote_currency = ?';
  if (freshOnly) {
    sql += ' AND fetched_at >= ?';
    args.push(new Date(Date.now() - CACHE_MS).toISOString());
  }
  return env.DB.prepare(sql).bind(...args).first();
}

async function fetchBaseRates(base) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = new URL(FX_URL);
    url.searchParams.set('base', base);
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`FX HTTP ${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid FX response');
    const normalized = rows.map((row) => ({
      base: String(row.base || base).toUpperCase(),
      quote: String(row.quote || '').toUpperCase(),
      rate: Number(row.rate),
      rate_date: String(row.date || ''),
    })).filter((row) => row.base === base && validPair(row.base, row.quote) && Number.isFinite(row.rate) && row.rate > 0 && /^\d{4}-\d{2}-\d{2}$/.test(row.rate_date));
    if (!normalized.length) throw new Error('FX response has no usable rates');
    return normalized;
  } finally {
    clearTimeout(timer);
  }
}

async function storeRates(env, rows) {
  const fetchedAt = nowIso();
  for (let i = 0; i < rows.length; i += 50) {
    const chunk = rows.slice(i, i + 50).map((row) => env.DB.prepare(
      `INSERT INTO fx_rates (base_currency, quote_currency, rate, rate_date, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (base_currency, quote_currency) DO UPDATE SET rate = excluded.rate, rate_date = excluded.rate_date,
         source = excluded.source, fetched_at = excluded.fetched_at`
    ).bind(row.base, row.quote, row.rate, row.rate_date, FX_SOURCE, fetchedAt));
    await env.DB.batch(chunk);
  }
}

function manualRate(settings, from, to) {
  const direct = settings.manual_rates[`${from}:${to}`];
  if (Number.isFinite(direct) && direct > 0) return direct;
  const reverse = settings.manual_rates[`${to}:${from}`];
  return Number.isFinite(reverse) && reverse > 0 ? 1 / reverse : null;
}

async function findCached(env, from, to, freshOnly) {
  const direct = await cachedRate(env, from, to, { freshOnly });
  if (direct) return { rate: direct.rate, source: direct.source, rate_date: direct.rate_date, stale: false };
  const reverse = await cachedRate(env, to, from, { freshOnly });
  if (reverse) return { rate: 1 / reverse.rate, source: reverse.source, rate_date: reverse.rate_date, stale: false };
  return null;
}

export async function getRate(env, user, fromInput, toInput, { forceRefresh = false } = {}) {
  const from = String(fromInput || '').toUpperCase();
  const to = String(toInput || '').toUpperCase();
  if (!isCurrencyCode(from) || !isCurrencyCode(to)) throw new Error('FX currency must be a 3-letter ISO code');
  if (from === to) return { rate: 1, source: 'same', rate_date: new Date().toISOString().slice(0, 10), stale: false };
  const settings = user ? await loadCurrencySettings(env, user) : { manual_rates: {} };
  const manual = manualRate(settings, from, to);
  if (manual !== null) return { rate: manual, source: 'manual', rate_date: null, stale: false };
  if (!forceRefresh) {
    const fresh = await findCached(env, from, to, true);
    if (fresh) return fresh;
  }
  try {
    const rows = await fetchBaseRates(from);
    await storeRates(env, rows);
  } catch {
    const stale = await findCached(env, from, to, false);
    if (stale) return { ...stale, stale: true };
    return { rate: 1, source: 'fallback', rate_date: null, stale: true };
  }
  const fresh = await findCached(env, from, to, false);
  return fresh || { rate: 1, source: 'fallback', rate_date: null, stale: true };
}

export async function refreshFxRates(env, baseInput) {
  const base = String(baseInput || '').toUpperCase();
  if (!isCurrencyCode(base)) throw new Error('base must be a 3-letter ISO code');
  const rows = await fetchBaseRates(base);
  await storeRates(env, rows);
  return { base, count: rows.length, rate_date: rows.reduce((d, r) => !d || r.rate_date > d ? r.rate_date : d, null), source: FX_SOURCE };
}
