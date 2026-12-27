// Authentication: single | access (verified Cloudflare Access JWT) | entra (validated OIDC), plus per-user API tokens.
import {
  json, errorResponse, readJson, uuid, nowIso, sha256Hex, randomHex, ensureUser, str,
  b64urlEncode, b64urlDecodeToBytes, b64urlDecodeToString, HttpError,
} from './utils.js';
import { stepUpConfig, getStepUpStatus, signStepUpToken, stepUpCookieHeader } from './stepup.js';

const SESSION_COOKIE = 'jgz_session';
const OAUTH_COOKIE = 'jgz_oauth';
const SESSION_TTL_S = 7 * 24 * 3600;
const OAUTH_TTL_S = 600;
const JWKS_TTL_MS = 24 * 3600_000;

export function authMode(env) {
  const m = String(env.AUTH_MODE || 'access').trim().toLowerCase();
  if (!['single', 'access', 'entra'].includes(m)) throw new HttpError(500, 'AUTH_MODE must be single, access, or entra');
  return m;
}

// ---------- cookies & HMAC ----------

function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookieString(name, value, url, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function requireSecret(env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16) {
    throw new HttpError(500, 'SESSION_SECRET is missing or too short (min 16 chars)');
  }
  return env.SESSION_SECRET;
}

async function hmacKey(secret, usage) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

async function signValue(env, obj, domain = 'session') {
  const body = b64urlEncode(JSON.stringify({ ...obj, typ: domain }));
  const key = await hmacKey(requireSecret(env), ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${domain}.${body}`));
  return `${body}.${b64urlEncode(sig)}`;
}

async function verifyValue(env, token, domain = 'session') {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;
  try {
    const key = await hmacKey(requireSecret(env), ['verify']);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecodeToBytes(sig), new TextEncoder().encode(`${domain}.${body}`));
    if (!ok) return null;
    const obj = JSON.parse(b64urlDecodeToString(body));
    if (!obj || obj.typ !== domain) return null;
    if (obj.exp && obj.exp < Math.floor(Date.now() / 1000)) return null;
    return obj;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

// ---------- Cloudflare Access (required JWT verification in access mode) ----------

let jwksCache = { at: 0, keys: null, domain: '' };

async function verifyAccessJwt(env, request) {
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!jwt) return null;
  const [h, p, s, extra] = jwt.split('.');
  if (!h || !p || !s || extra !== undefined) return null;
  const header = JSON.parse(b64urlDecodeToString(h));
  const payload = JSON.parse(b64urlDecodeToString(p));
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  const domain = String(env.ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (!domain) return null;
  const getKeys = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`https://${domain}/cdn-cgi/access/certs`, { signal: controller.signal });
      if (!res.ok) throw new HttpError(503, 'Cloudflare Access verification is temporarily unavailable');
      const data = await res.json();
      return Array.isArray(data.keys) ? data.keys : [];
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'Cloudflare Access verification is temporarily unavailable');
    } finally {
      clearTimeout(timer);
    }
  };
  if (!jwksCache.keys || jwksCache.domain !== domain || Date.now() - jwksCache.at > 3600_000) {
    jwksCache = { at: Date.now(), keys: await getKeys(), domain };
  }
  let jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    jwksCache = { at: Date.now(), keys: await getKeys(), domain };
    jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecodeToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  const now = Date.now() / 1000;
  if (payload.iss !== `https://${domain}` || !Number.isFinite(payload.exp) || payload.exp < now ||
      (Number.isFinite(payload.nbf) && payload.nbf > now + 60)) return null;
  return typeof payload.email === 'string' && payload.email.includes('@') ? payload.email : null;
}

let entraJwksCache = { at: 0, tenant: '', keys: [] };

async function entraKeys(tenant, force = false) {
  if (!force && entraJwksCache.tenant === tenant && Date.now() - entraJwksCache.at < JWKS_TTL_MS) {
    return entraJwksCache.keys;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/discovery/v2.0/keys`, { signal: controller.signal });
    if (!res.ok) return [];
    const data = await res.json();
    const keys = Array.isArray(data.keys) ? data.keys : [];
    entraJwksCache = { at: Date.now(), tenant, keys };
    return keys;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyEntraSignature(idToken, tenant) {
  try {
    const [h, p, s, extra] = idToken.split('.');
    if (!h || !p || !s || extra !== undefined) return false;
    const header = JSON.parse(b64urlDecodeToString(h));
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return false;
    let keys = await entraKeys(tenant);
    let jwk = keys.find((candidate) => candidate.kid === header.kid);
    if (!jwk) {
      keys = await entraKeys(tenant, true);
      jwk = keys.find((candidate) => candidate.kid === header.kid);
    }
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecodeToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    return false;
  }
}

// ---------- authenticate ----------

async function userFromBearer(env, request) {
  const h = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) return undefined; // no bearer presented
  const hash = await sha256Hex(m[1]);
  const row = await env.DB.prepare(
    `SELECT u.*, t.id AS token_id, t.last_used_at AS token_last_used FROM api_tokens t
     JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.revoked_at IS NULL`
  ).bind(hash).first();
  if (!row) return null;
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  if (!row.token_last_used || row.token_last_used < hourAgo) {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(nowIso(), row.token_id).run();
  }
  const { token_id, token_last_used, ...user } = row;
  return user;
}

/** Returns { user, via } or null when unauthenticated. */
export async function authenticate(request, env) {
  const mode = authMode(env);
  const bearerUser = await userFromBearer(env, request);
  if (bearerUser === null) return null; // bearer presented but invalid
  if (bearerUser) return { user: bearerUser, via: 'token' };

  if (mode === 'single') {
    const id = (env.SINGLE_USER_ID || 'owner').trim() || 'owner';
    const user = await ensureUser(env, { id, email: env.SINGLE_USER_EMAIL || null, displayName: id, provider: 'single' });
    return { user, via: 'single' };
  }

  if (mode === 'access') {
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) throw new HttpError(500, 'Cloudflare Access requires ACCESS_TEAM_DOMAIN and ACCESS_AUD');
    let email = null;
    try { email = await verifyAccessJwt(env, request); } catch (e) {
      if (e instanceof HttpError && e.status === 503) throw e;
      email = null;
    }
    if (!email) return null;
    email = email.trim().toLowerCase();
    const id = `acc_${(await sha256Hex(email)).slice(0, 24)}`;
    const user = await ensureUser(env, { id, email, displayName: email.split('@')[0], provider: 'access' });
    return { user, via: 'access' };
  }

  // entra: signed session cookie
  const sess = await verifyValue(env, parseCookies(request)[SESSION_COOKIE]);
  if (!sess || !sess.uid) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(sess.uid).first();
  return user ? { user, via: 'session' } : null;
}

/** Reject cross-origin state-changing requests that rely on ambient credentials (cookies / Access). */
export function checkOrigin(request, url) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;
  if (/^Bearer\s/i.test(request.headers.get('Authorization') || '')) return true;
  const origin = request.headers.get('Origin');
  if (origin) return origin === url.origin;
  return request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

// ---------- Entra OIDC ----------

function entraConfig(env, url) {
  const tenant = env.ENTRA_TENANT_ID;
  if (!tenant || !env.ENTRA_CLIENT_ID || !env.ENTRA_CLIENT_SECRET) {
    throw new HttpError(500, 'Entra is not configured (ENTRA_TENANT_ID / ENTRA_CLIENT_ID / ENTRA_CLIENT_SECRET)');
  }
  const base = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}`;
  return {
    tenant,
    clientId: env.ENTRA_CLIENT_ID,
    secret: env.ENTRA_CLIENT_SECRET,
    redirectUri: env.ENTRA_REDIRECT_URI || `${url.origin}/api/auth/callback`,
    authorizeUrl: `${base}/oauth2/v2.0/authorize`,
    tokenUrl: `${base}/oauth2/v2.0/token`,
  };
}

function safeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const base = 'https://jotledger.invalid';
    const target = new URL(value, base);
    if (target.origin !== base) return '/';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

const MFA_AMR_VALUES = new Set(['mfa', 'ngcmfa', 'hwk', 'fido', 'otp', 'sms', 'rsa', 'tel']);

function callbackFail(url, oauth, code) {
  if (oauth?.purpose === 'stepup') {
    const base = safeReturnPath(oauth.returnTo || '/#/settings');
    const target = new URL(base, 'https://jotledger.invalid');
    target.searchParams.set('stepup_error', code);
    const res = new Response(null, { status: 302, headers: { Location: `${target.pathname}${target.search}${target.hash}`, 'Cache-Control': 'no-store' } });
    res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, '', url, 0));
    return res;
  }
  const status = code === 'tenant_mismatch' ? 403 : code === 'token_validation_failed' || code === 'missing_subject' ? 401
    : code === 'token_exchange_failed' || code === 'missing_id_token' || code === 'malformed_id_token' ? 502 : 400;
  const res = errorResponse(status, `Entra login failed (${code}); please retry /api/auth/login`);
  res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, '', url, 0));
  return res;
}

async function entraLogin(request, env, url, { stepUp = false, user = null } = {}) {
  const cfg = entraConfig(env, url);
  const state = randomHex(16);
  const nonce = randomHex(16);
  const verifier = randomHex(32);
  const challenge = b64urlEncode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const returnTo = safeReturnPath(url.searchParams.get('return_to'));
  const cookiePayload = { state, nonce, verifier, returnTo, exp: Math.floor(Date.now() / 1000) + OAUTH_TTL_S };
  if (stepUp && user) { cookiePayload.purpose = 'stepup'; cookiePayload.uid = user.id; }
  const cookie = await signValue(env, cookiePayload, 'oauth');
  const params = {
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: cfg.redirectUri,
    response_mode: 'query',
    scope: 'openid profile email',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  if (stepUp) {
    params.prompt = 'login';
    params.max_age = '0';
    if (user && user.email) params.login_hint = user.email;
  }
  const auth = new URL(cfg.authorizeUrl);
  auth.search = new URLSearchParams(params).toString();
  const res = new Response(null, { status: 302, headers: { Location: auth.toString(), 'Cache-Control': 'no-store' } });
  res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, cookie, url, OAUTH_TTL_S));
  return res;
}

async function entraCallback(request, env, url) {
  const cfg = entraConfig(env, url);
  const oauth = await verifyValue(env, parseCookies(request)[OAUTH_COOKIE], 'oauth');
  const q = url.searchParams;
  if (q.get('error')) return callbackFail(url, oauth, 'entra_cancelled');
  if (!oauth || !q.get('state') || q.get('state') !== oauth.state || !q.get('code')) {
    return callbackFail(url, oauth, 'invalid_state');
  }
  const tokenRes = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.secret,
      grant_type: 'authorization_code',
      code: q.get('code'),
      redirect_uri: cfg.redirectUri,
      code_verifier: oauth.verifier,
      scope: 'openid profile email',
    }),
  });
  if (!tokenRes.ok) return callbackFail(url, oauth, 'token_exchange_failed');
  const tok = await tokenRes.json();
  if (!tok.id_token) return callbackFail(url, oauth, 'missing_id_token');
  // Validate the ID token signature against Microsoft's rotating public signing keys.
  let claims;
  try {
    claims = JSON.parse(b64urlDecodeToString(tok.id_token.split('.')[1]));
  } catch {
    return callbackFail(url, oauth, 'malformed_id_token');
  }
  const now = Math.floor(Date.now() / 1000);
  const genericTenant = ['common', 'organizations', 'consumers'].includes(cfg.tenant);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const tenantId = String(claims.tid || '').toLowerCase();
  const expectedIssuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenantId) ||
      !(await verifyEntraSignature(tok.id_token, tenantId)) || !audiences.includes(cfg.clientId) || claims.nonce !== oauth.nonce ||
      String(claims.iss || '').toLowerCase() !== expectedIssuer || !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
      !Number.isFinite(claims.exp) || claims.exp < now ||
      (Number.isFinite(claims.nbf) && claims.nbf > now + 60)) {
    return callbackFail(url, oauth, 'token_validation_failed');
  }
  if (!genericTenant && tenantId !== cfg.tenant.toLowerCase()) return callbackFail(url, oauth, 'tenant_mismatch');
  const oid = claims.oid || claims.sub;
  if (!oid) return callbackFail(url, oauth, 'missing_subject');
  const userId = genericTenant ? `entra_${claims.tid}_${oid}` : `entra_${oid}`;
  let stepUpToken = null;
  let stepUpTtl = 0;
  if (oauth.purpose === 'stepup') {
    const su = stepUpConfig(env);
    if (!su.entraMfaEnabled) return callbackFail(url, oauth, 'entra_stepup_disabled');
    if (!oauth.uid || userId !== oauth.uid) return callbackFail(url, oauth, 'identity_mismatch');
    if (!Number.isFinite(claims.auth_time) || claims.auth_time > now + 60 || now - claims.auth_time > 300) {
      return callbackFail(url, oauth, 'stale_auth_time');
    }
    const amr = Array.isArray(claims.amr) ? claims.amr.map((x) => String(x).toLowerCase()) : [];
    const hasMfa = amr.some((x) => MFA_AMR_VALUES.has(x));
    if (su.entraRequireMfaClaim && !hasMfa) return callbackFail(url, oauth, 'mfa_claim_missing');
    stepUpTtl = su.ttlSeconds;
    stepUpToken = await signStepUpToken(env, { uid: userId, method: 'entra_mfa', mfa: hasMfa, iat: now, exp: now + stepUpTtl });
    if (!stepUpToken) return callbackFail(url, oauth, 'stepup_secret_missing');
  }
  const email = (claims.email || claims.preferred_username || '').toLowerCase() || null;
  await ensureUser(env, { id: userId, email, displayName: claims.name || email, provider: 'entra' });
  const session = await signValue(env, { uid: userId, exp: now + SESSION_TTL_S }, 'session');
  const res = new Response(null, { status: 302, headers: { Location: safeReturnPath(oauth.returnTo), 'Cache-Control': 'no-store' } });
  res.headers.append('Set-Cookie', cookieString(SESSION_COOKIE, session, url, SESSION_TTL_S));
  res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, '', url, 0));
  if (stepUpToken) res.headers.append('Set-Cookie', stepUpCookieHeader(stepUpToken, url, stepUpTtl));
  return res;
}

function publicUser(u) {
  return {
    id: u.id, email: u.email, display_name: u.display_name, auth_provider: u.auth_provider,
    default_currency: u.default_currency, timezone: u.timezone,
  };
}

/** Handles /api/auth/*. Returns Response or null. */
export async function handleAuthRoutes(request, env, url) {
  const path = url.pathname;
  if (!path.startsWith('/api/auth/')) return null;
  const mode = authMode(env);

  if (path === '/api/auth/me' && request.method === 'GET') {
    const a = await authenticate(request, env);
    const res = json({
      auth_mode: mode,
      authenticated: !!a,
      via: a ? a.via : null,
      user: a ? publicUser(a.user) : null,
      login_url: mode === 'entra' ? '/api/auth/login' : null,
      logout_url: mode === 'entra' ? '/api/auth/logout' : null,
      stepup: a ? await getStepUpStatus(request, env, a.user) : null,
    });
    if (a?.via === 'session') {
      const session = await signValue(env, { uid: a.user.id, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S });
      res.headers.append('Set-Cookie', cookieString(SESSION_COOKIE, session, url, SESSION_TTL_S));
    }
    return res;
  }
  if (path === '/api/auth/stepup/verify') return null; // handled after authenticate() in handleStepUpRoutes
  if (mode !== 'entra') return errorResponse(404, `Not available when AUTH_MODE=${mode}`);

  if (path === '/api/auth/login' && request.method === 'GET') return entraLogin(request, env, url);
  if (path === '/api/auth/stepup/entra' && request.method === 'GET') {
    if (!stepUpConfig(env).entraMfaEnabled) return errorResponse(403, 'Entra step-up MFA is disabled by administrator');
    const a = await authenticate(request, env);
    if (!a || a.via !== 'session') return errorResponse(401, 'Active Entra session required');
    return entraLogin(request, env, url, { stepUp: true, user: a.user });
  }
  if (path === '/api/auth/callback' && request.method === 'GET') return entraCallback(request, env, url);
  if (path === '/api/auth/logout') {
    if (request.method === 'POST' && !checkOrigin(request, url)) return errorResponse(403, 'Cross-origin request blocked');
    const clear = cookieString(SESSION_COOKIE, '', url, 0);
    const res = request.method === 'GET'
      ? new Response(null, { status: 302, headers: { Location: '/', 'Cache-Control': 'no-store' } })
      : json({ ok: true });
    res.headers.append('Set-Cookie', clear);
    res.headers.append('Set-Cookie', stepUpCookieHeader('', url, 0));
    return res;
  }
  return errorResponse(404, 'Not found');
}

// ---------- API tokens for iOS Shortcuts ----------

/** Handles /api/tokens[/:id]. ctx = { request, env, url, user, via } */
export async function handleTokenRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const m = /^\/api\/tokens(?:\/([^/]+))?$/.exec(url.pathname);
  if (!m) return null;
  const id = m[1];

  if (!id && request.method === 'GET') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot list tokens');
    const { results } = await env.DB.prepare(
      'SELECT id, name, last_used_at, revoked_at, created_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC'
    ).bind(user.id).all();
    return json({ tokens: results });
  }
  if (!id && request.method === 'POST') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot create other tokens');
    const body = await readJson(request);
    const name = str(body.name, 60) || 'iOS Shortcut';
    const token = `jgz_${randomHex(24)}`;
    const tid = uuid();
    const now = nowIso();
    await env.DB.prepare(
      'INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(tid, user.id, name, await sha256Hex(token), now).run();
    // The plaintext token is returned exactly once.
    return json({ id: tid, name, token, created_at: now }, 201);
  }
  if (id && request.method === 'DELETE') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot revoke tokens');
    const r = await env.DB.prepare(
      'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).bind(nowIso(), id, user.id).run();
    if (!r.meta.changes) return errorResponse(404, 'Token not found');
    return json({ ok: true });
  }
  return errorResponse(405, 'Method not allowed');
}
