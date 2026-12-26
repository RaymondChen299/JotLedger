// Stateless Streamable-HTTP MCP endpoint: POST /api/mcp (JSON-RPC 2.0, application/json responses).
// Tools reuse the existing route handlers through an internal, whitelisted dispatch, so balances, idempotency,
// user_id isolation and Gemini-skip logic stay in one place. Settings, tokens and vault routes are NOT reachable.
import { errorResponse, HttpError, str } from '../utils.js';
import { handleIngestRoutes } from './ingest.js';
import { handleTransactionRoutes } from './transactions.js';
import { handleAccountRoutes } from './accounts.js';
import { handleRewardRoutes } from './rewards.js';

const DEFAULT_PROTOCOL = '2025-03-26';
const TOOL_ROUTES = [handleIngestRoutes, handleTransactionRoutes, handleAccountRoutes, handleRewardRoutes];

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const AMOUNT = (d) => ({ description: d, oneOf: [{ type: 'string' }, { type: 'number' }] });

const TOOLS = [
  {
    name: 'get_monthly_summary',
    description: 'Monthly income/expense totals, tax, tip, category and account breakdown, and budget progress (confirmed expense/income only; transfers listed separately).',
    inputSchema: { type: 'object', properties: { month: S('Month as YYYY-MM; defaults to the current month', { pattern: '^\\d{4}-\\d{2}$' }) }, additionalProperties: false },
  },
  {
    name: 'list_transactions',
    description: 'List transactions newest first. raw_input is never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        month: S('YYYY-MM', { pattern: '^\\d{4}-\\d{2}$' }), from: S('YYYY-MM-DD, inclusive'), to: S('YYYY-MM-DD, inclusive'),
        q: S('Search merchant / description / tags'),
        kind: S('Transaction kind', { enum: ['expense', 'income', 'transfer', 'reward_credit'] }),
        status: S('Review status', { enum: ['confirmed', 'pending'] }),
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30, description: 'Max rows (1-100, default 30)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_accounts_and_categories',
    description: 'Accounts (balances, card brand, last4 aliases, multi-currency balances), category groups/tree, and reward accounts. Call this first to get valid account_id / category_id values.',
    inputSchema: { type: 'object', properties: { include_archived: { type: 'boolean', default: false } }, additionalProperties: false },
  },
  {
    name: 'ingest_transaction',
    description: 'Parse (and optionally save) a transaction from free text and/or structured fields. auto_save defaults to false: you get a draft preview and nothing is written. Set auto_save=true to save. When merchant and amount are given, the AI model is not called.',
    inputSchema: {
      type: 'object',
      properties: {
        text: S('Free-form description, e.g. "lunch 18.50 at Cafe"'), merchant: S('Merchant name'), amount: AMOUNT('Total paid, decimal'),
        currency: S('3-letter ISO currency'), kind: S('expense or income', { enum: ['expense', 'income'] }),
        subtotal: AMOUNT('Pre-tax subtotal'), tax: AMOUNT('Tax'), tax_label: S('e.g. GST 5%'), tip: AMOUNT('Tip'), discount: AMOUNT('Discount'),
        card: S('Card hint, e.g. "Visa 1234"'), account_id: S('Account id from list_accounts_and_categories'),
        category_id: S('Category id from list_accounts_and_categories'),
        occurred_at: S('ISO date/time, local wall time if no zone'), description: S('Note'),
        tags: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }], description: 'Tags' },
        line_items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, quantity: { type: 'number' }, unit_price: AMOUNT('Unit price'), total: AMOUNT('Line total'), category_hint: { type: 'string' } }, required: ['name'] } },
        idempotency_key: S('Stable key; replays return the original record'),
        auto_save: { type: 'boolean', default: false, description: 'true = write to the ledger; false/omitted = draft only' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_transfer',
    description: 'Atomically transfer between two accounts (both balances updated together). For cross-currency transfers provide to_amount and to_currency.',
    inputSchema: {
      type: 'object',
      properties: {
        account_id: S('Source account id'), to_account_id: S('Destination account id'), amount: AMOUNT('Amount leaving the source account'),
        currency: S('Source currency'), to_amount: AMOUNT('Amount arriving, for cross-currency'), to_currency: S('Destination currency'),
        occurred_at: S('ISO date/time'), description: S('Note'), idempotency_key: S('Stable key for safe retries'),
      },
      required: ['account_id', 'to_account_id', 'amount'],
      additionalProperties: false,
    },
  },
];

const INGEST_KEYS = ['text', 'merchant', 'amount', 'currency', 'kind', 'subtotal', 'tax', 'tax_label', 'tip', 'discount', 'card', 'account_id', 'category_id', 'occurred_at', 'description', 'tags', 'line_items', 'idempotency_key'];
const TRANSFER_KEYS = ['account_id', 'to_account_id', 'amount', 'currency', 'to_amount', 'to_currency', 'occurred_at', 'description', 'idempotency_key'];

function pick(args, keys) {
  const out = {};
  for (const k of keys) if (args[k] !== undefined && args[k] !== null) out[k] = args[k];
  return out;
}

/** Strip raw_input recursively (it may contain private text) before returning data to an agent. */
function scrub(v) {
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'raw_input') o[k] = scrub(x);
    return o;
  }
  return v;
}

async function internal(ctx, method, path, body) {
  const url = new URL(path, ctx.url.origin);
  const request = new Request(url, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sub = { ...ctx, request, url };
  for (const route of TOOL_ROUTES) {
    const res = await route(sub);
    if (!res) continue;
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) throw new HttpError(res.status, (data && data.error) || `Request failed (${res.status})`);
    return data;
  }
  throw new HttpError(404, 'Not found');
}

const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString();

async function runTool(ctx, name, args) {
  switch (name) {
    case 'get_monthly_summary':
      return internal(ctx, 'GET', `/api/summary?${qs({ month: args.month })}`);
    case 'list_transactions': {
      let limit = args.limit === undefined ? 30 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'limit must be an integer 1-100');
      const data = await internal(ctx, 'GET', `/api/transactions?${qs({ month: args.month, from: args.from, to: args.to, q: args.q, kind: args.kind, status: args.status, limit })}`);
      return { transactions: data.transactions, total: data.total, limit: data.limit, offset: data.offset };
    }
    case 'list_accounts_and_categories': {
      const includeArchived = args.include_archived === true;
      const [accounts, categories, groups, rewards, identifiers] = await Promise.all([
        internal(ctx, 'GET', `/api/accounts${includeArchived ? '?include_archived=1' : ''}`),
        internal(ctx, 'GET', '/api/categories'),
        internal(ctx, 'GET', '/api/category-groups'),
        internal(ctx, 'GET', '/api/reward-accounts'),
        ctx.env.DB.prepare('SELECT account_id, kind, brand, last4, label FROM account_identifiers WHERE user_id = ?').bind(ctx.user.id).all(),
      ]);
      const ids = new Map();
      for (const i of identifiers.results) { if (!ids.has(i.account_id)) ids.set(i.account_id, []); ids.get(i.account_id).push({ kind: i.kind, brand: i.brand, last4: i.last4, label: i.label }); }
      const cats = categories.categories;
      const tree = groups.groups.map((g) => ({
        ...g,
        categories: cats.filter((c) => c.group_id === g.id && !c.parent_id).map((c) => ({ ...c, children: cats.filter((x) => x.parent_id === c.id) })),
      }));
      return {
        default_currency: ctx.user.default_currency,
        accounts: accounts.accounts.map((a) => ({
          id: a.id, name: a.name, type: a.type, currency: a.currency, balance_cents: a.balance_cents, institution: a.institution ?? null,
          card_brand: a.card_brand ?? null, identifiers: ids.get(a.id) || [], is_default: !!a.is_default, archived: !!a.archived,
          is_multicurrency: !!a.is_multicurrency, balances: a.balances || undefined, credit_limit_cents: a.credit_limit_cents ?? null,
        })),
        category_groups: tree,
        categories: cats,
        reward_accounts: rewards.accounts || rewards.reward_accounts || [],
      };
    }
    case 'ingest_transaction': {
      const body = pick(args, INGEST_KEYS);
      if (!body.text && body.amount === undefined && body.subtotal === undefined) throw new HttpError(400, 'Provide text, or at least an amount');
      body.source = 'mcp';
      body.auto_save = args.auto_save === true; // draft-only unless explicitly true
      const data = await internal(ctx, 'POST', '/api/ingest', body);
      return { saved: body.auto_save && !data.draft, ...data };
    }
    case 'create_transfer': {
      for (const k of ['account_id', 'to_account_id', 'amount']) if (args[k] === undefined || args[k] === null || args[k] === '') throw new HttpError(400, `${k} is required`);
      const body = { ...pick(args, TRANSFER_KEYS), kind: 'transfer', source: 'mcp' };
      if (!body.currency) {
        const from = await ctx.env.DB.prepare('SELECT currency FROM accounts WHERE id = ? AND user_id = ?').bind(String(args.account_id), ctx.user.id).first();
        if (!from) throw new HttpError(400, 'account_id not found');
        body.currency = from.currency;
      }
      return internal(ctx, 'POST', '/api/transactions', body);
    }
    default:
      throw new HttpError(404, `Unknown tool: ${name}`);
  }
}

const rpcResult = (id, result) => Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Cache-Control': 'no-store' } });
const rpcError = (id, code, message) => Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, { headers: { 'Cache-Control': 'no-store' } });

export async function handleMcpRoutes(ctx) {
  const { request, url } = ctx;
  if (url.pathname !== '/api/mcp') return null;
  if (request.method !== 'POST') {
    const res = errorResponse(405, 'Method not allowed: use POST');
    res.headers.set('Allow', 'POST');
    return res;
  }
  let msg;
  try {
    const text = await request.text();
    if (text.length > 256 * 1024) return rpcError(null, -32600, 'Request too large');
    msg = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id, -32600, 'Invalid Request');
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (isNotification || method.startsWith('notifications/')) return new Response(null, { status: 202 });

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
        serverInfo: { name: 'jotledger', version: '1.0.0' },
        capabilities: { tools: {} },
      });
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Unknown tool: ${name}`);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const out = scrub(await runTool(ctx, name, args));
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false });
      } catch (e) {
        const text = e instanceof HttpError ? e.message : 'Internal error';
        if (!(e instanceof HttpError)) console.log(JSON.stringify({ level: 'error', msg: 'mcp tool failed', tool: name, err: String(e && e.message) }));
        return rpcResult(id, { content: [{ type: 'text', text: str(text, 500) || 'Error' }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
