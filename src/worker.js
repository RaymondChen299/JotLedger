// JotLedger (记个账) Worker entry: API router, auth guard, static PWA assets, cron handler.
import { json, errorResponse, HttpError } from './utils.js';
import {
  authenticate, authMode, checkOrigin, handleAuthRoutes, handleTokenRoutes, processTokenExpiryReminders,
  hasSessionCookie, clearSessionCookieHeader,
} from './auth.js';
import { handleReceiptRoutes } from './storage.js';
import { handleIngestRoutes } from './routes/ingest.js';
import { handleTransactionRoutes } from './routes/transactions.js';
import { handleAccountRoutes, processDueCreditAutopay, processDueSavingsInterest } from './routes/accounts.js';
import { handleSettingsRoutes } from './routes/settings.js';
import { handleRecurringRoutes, processDueRecurringRules } from './routes/recurring.js';
import { handleRewardRoutes } from './routes/rewards.js';
import { handleMcpRoutes } from './routes/mcp.js';
import { handleReimbursementRoutes } from './routes/reimbursements.js';
import { handleStepUpRoutes } from './stepup.js';

const ROUTES = [
  handleStepUpRoutes,
  handleTokenRoutes,
  handleSettingsRoutes,
  handleRewardRoutes,
  handleReimbursementRoutes,
  handleMcpRoutes,
  handleIngestRoutes,
  handleTransactionRoutes,
  handleAccountRoutes,
  handleRecurringRoutes,
  handleReceiptRoutes,
];

const TOKEN_GET_ALLOWLIST = new Set([
  '/api/auth/me',
  '/api/tokens/current',
  '/api/ai/usage',
  '/api/summary',
  '/api/transactions',
  '/api/accounts',
  '/api/categories',
  '/api/category-groups',
  '/api/budgets',
  '/api/tags',
  '/api/fx/rates',
  '/api/reward-accounts',
  '/api/reward-events',
]);

const TOKEN_POST_ALLOWLIST = new Set([
  '/api/tokens/renew',
  '/api/ingest',
  '/api/mcp',
  '/api/reimbursements/import',
  '/api/reimbursements/submit',
  '/api/reimbursements/confirm',
]);

/** Centralized default-deny allowlist for Bearer API tokens (Shortcuts, MCP, reimbursements). */
export function isTokenRouteAllowed(method, pathname) {
  const m = String(method || '').toUpperCase();
  if (m === 'POST') return TOKEN_POST_ALLOWLIST.has(pathname);
  if (m === 'GET') {
    if (TOKEN_GET_ALLOWLIST.has(pathname)) return true;
    return /^\/api\/(transactions|accounts)\/[^/]+$/.test(pathname);
  }
  return false;
}

async function handleApi(request, env, url, ectx) {
  if (url.pathname === '/api/health') return json({ ok: true, service: 'jotledger' });

  const authRes = await handleAuthRoutes(request, env, url);
  if (authRes) return authRes;

  const auth = await authenticate(request, env);
  if (!auth) {
    const mode = authMode(env);
    const res = errorResponse(401, 'Unauthorized', { auth_mode: mode, login_url: mode === 'entra' ? '/api/auth/login' : null });
    if (mode === 'entra' && hasSessionCookie(request)) {
      res.headers.append('Set-Cookie', clearSessionCookieHeader(url));
    }
    return res;
  }
  if (!checkOrigin(request, url)) return errorResponse(403, 'Cross-origin request blocked');

  if (auth.via === 'token' && !isTokenRouteAllowed(request.method, url.pathname)) {
    if (url.pathname === '/api/mcp') {
      const res = errorResponse(405, 'Method not allowed: use POST');
      res.headers.set('Allow', 'POST');
      return res;
    }
    return errorResponse(403, 'API tokens are not permitted on this endpoint');
  }

  const ctx = { request, env, url, user: auth.user, via: auth.via, token: auth.token || null, ectx };
  for (const route of ROUTES) {
    const res = await route(ctx);
    if (res) return res;
  }
  return errorResponse(404, 'Not found');
}

export default {
  async fetch(request, env, ectx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await handleApi(request, env, url, ectx);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e.status, e.message, e.extra);
      console.log(JSON.stringify({ level: 'error', msg: 'unhandled', path: url.pathname, err: String(e && e.message), stack: e && e.stack }));
      return errorResponse(500, 'Internal error');
    }
  },

  // Cron Trigger: recurring bills, card autopay, scheduled interest, and token expiry reminders.
  async scheduled(event, env, ectx) {
    ectx.waitUntil(
      Promise.allSettled([
        processDueRecurringRules(env),
        processDueCreditAutopay(env),
        processDueSavingsInterest(env),
        processTokenExpiryReminders(env),
      ]).then((results) => {
        const names = ['recurring', 'autopay', 'interest', 'token_reminders'];
        results.forEach((result, i) => {
          if (result.status === 'fulfilled') console.log(JSON.stringify({ level: 'info', msg: `${names[i]} processed`, cron: event.cron, ...result.value }));
          else console.log(JSON.stringify({ level: 'error', msg: `${names[i]} failed`, err: String(result.reason && result.reason.message) }));
        });
      })
    );
  },
};
