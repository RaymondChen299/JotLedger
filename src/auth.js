// Authentication: single | access (verified Cloudflare Access JWT) | entra (validated OIDC), plus per-user API tokens.
import {
  json, errorResponse, readJson, uuid, nowIso, sha256Hex, randomHex, ensureUser, str, clampInt,
  b64urlEncode, b64urlDecodeToBytes, b64urlDecodeToString, HttpError,
} from './utils.js';
import { stepUpConfig, getStepUpStatus, signStepUpToken, stepUpCookieHeader, requireStepUp } from './stepup.js';
import { isNotifyConfigured, notifyTokenEvent } from './notify.js';

const SESSION_COOKIE = 'jgz_session';
const OAUTH_COOKIE = 'jgz_oauth';
const SESSION_TTL_S = 7 * 24 * 3600;
const DEFAULT_SESSION_MAX_AGE_DAYS = 30;
const OAUTH_TTL_S = 600;
const JWKS_TTL_MS = 24 * 3600_000;
const DEFAULT_TOKEN_TTL_DAYS = 180;
const MIN_TOKEN_TTL_DAYS = 7;
const MAX_TOKEN_TTL_DAYS = 365;
const DEFAULT_RENEW_WINDOW_DAYS = 60;
const DAY_MS = 86400_000;

function tokenTtlDays(env) {
  return clampInt(env && env.TOKEN_TTL_DAYS, MIN_TOKEN_TTL_DAYS, MAX_TOKEN_TTL_DAYS, DEFAULT_TOKEN_TTL_DAYS);
}

function tokenRenewWindowDays(env) {
  return clampInt(env && env.TOKEN_RENEW_WINDOW_DAYS, 1, 180, DEFAULT_RENEW_WINDOW_DAYS);
}

function computeExpiresAt(fromIso, ttlDays) {
  const baseMs = Date.parse(fromIso);
  return tokenIso(new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + ttlDays * DAY_MS));
}

function tokenIso(date = new Date()) { return date.toISOString().replace(/\.\d{3}Z$/, 'Z'); }

function isTokenExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false;
  const expMs = Date.parse(expiresAt);
  if (Number.isFinite(expMs)) return expMs <= nowMs;
  return String(expiresAt) <= new Date(nowMs).toISOString();
}

function daysRemaining(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  return Math.max(0, Math.ceil((expMs - nowMs) / DAY_MS));
}

function tokenStatus(row, windowDays, nowMs = Date.now()) {
  if (row.revoked_at) return 'revoked';
  if (isTokenExpired(row.expires_at, nowMs)) return 'expired';
  const days = daysRemaining(row.expires_at, nowMs);
  if (days !== null && days <= windowDays) return 'expiring_soon';
  return 'active';
}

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

export function sessionMaxAgeSeconds(env) {
  return clampInt(env && env.SESSION_MAX_AGE_DAYS, 1, 365, DEFAULT_SESSION_MAX_AGE_DAYS) * 86400;
}

export function hasSessionCookie(request) {
  return !!parseCookies(request)[SESSION_COOKIE];
}

export function clearSessionCookieHeader(url) {
  return cookieString(SESSION_COOKIE, '', url, 0);
}

export async function bumpSessionVersion(env, userId) {
  if (!userId) return;
  await env.DB.prepare(
    'UPDATE users SET session_version = COALESCE(session_version, 1) + 1, updated_at = ? WHERE id = ?'
  ).bind(nowIso(), userId).run();
}

async function verifyValue(env, token, domain = 'session', nowSec = Math.floor(Date.now() / 1000)) {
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
    if (obj.exp && obj.exp < nowSec) return null;
    return obj;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

export async function signSessionCookieValue(env, { uid, sv = 1, origIat, now = Math.floor(Date.now() / 1000) }) {
  const start = Number.isFinite(origIat) ? Math.floor(origIat) : now;
  const maxExp = start + sessionMaxAgeSeconds(env);
  const exp = Math.min(now + SESSION_TTL_S, maxExp);
  if (exp <= now) return null;
  return signValue(env, { uid, sv: Number(sv) || 1, orig_iat: start, exp }, 'session');
}

export async function verifySessionCookieValue(env, token, now = Math.floor(Date.now() / 1000)) {
  const sess = await verifyValue(env, token, 'session', now);
  if (!sess || !sess.uid) return null;
  const maxAge = sessionMaxAgeSeconds(env);
  const origIat = Number.isFinite(sess.orig_iat)
    ? sess.orig_iat
    : (Number.isFinite(sess.exp) ? Math.min(now, sess.exp - SESSION_TTL_S) : now);
  if (origIat > now + 60 || now - origIat > maxAge) return null;
  return { uid: sess.uid, sv: sess.sv ?? null, orig_iat: origIat, exp: sess.exp };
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
    `SELECT u.*, t.id AS token_id, t.name AS token_name, t.scopes AS token_scopes,
            t.expires_at AS token_expires_at, t.created_at AS token_created_at,
            t.last_used_at AS token_last_used
     FROM api_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.revoked_at IS NULL`
  ).bind(hash).first();
  if (!row || isTokenExpired(row.token_expires_at)) return null;
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  if (!row.token_last_used || row.token_last_used < hourAgo) {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND user_id = ?').bind(nowIso(), row.token_id, row.id).run();
  }
  const {
    token_id, token_name, token_scopes, token_expires_at, token_created_at, token_last_used,
    ...user
  } = row;
  return {
    user,
    token: {
      id: token_id,
      name: token_name,
      scopes: token_scopes || 'automation',
      expires_at: token_expires_at || null,
      created_at: token_created_at,
    },
  };
}

/** Returns { user, via, token? } or null when unauthenticated. */
export async function authenticate(request, env) {
  const mode = authMode(env);
  const bearer = await userFromBearer(env, request);
  if (bearer === null) return null; // bearer presented but invalid or expired
  if (bearer) return { user: bearer.user, via: 'token', token: bearer.token };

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

  // entra: signed session cookie with absolute lifetime (orig_iat) and server-side revocation (session_version)
  const sess = await verifySessionCookieValue(env, parseCookies(request)[SESSION_COOKIE]);
  if (!sess || !sess.uid) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(sess.uid).first();
  if (!user) return null;
  const userSv = Number(user.session_version ?? 1);
  if (sess.sv !== null && sess.sv !== undefined) {
    if (Number(sess.sv) !== userSv) return null;
  } else if (userSv !== 1) {
    return null;
  }
  return { user, via: 'session', session: { orig_iat: sess.orig_iat, sv: userSv } };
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
  const user = await ensureUser(env, { id: userId, email, displayName: claims.name || email, provider: 'entra' });
  const userSv = Number(user?.session_version ?? 1);
  const session = await signSessionCookieValue(env, { uid: userId, sv: userSv, origIat: now, now });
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
      const now = Math.floor(Date.now() / 1000);
      const origIat = a.session?.orig_iat ?? now;
      const userSv = Number(a.user.session_version ?? 1);
      const maxExp = origIat + sessionMaxAgeSeconds(env);
      const remainingMaxAge = Math.max(0, Math.min(SESSION_TTL_S, maxExp - now));
      const session = await signSessionCookieValue(env, { uid: a.user.id, sv: userSv, origIat, now });
      if (session && remainingMaxAge > 0) {
        res.headers.append('Set-Cookie', cookieString(SESSION_COOKIE, session, url, remainingMaxAge));
      }
    } else if (!a && mode === 'entra' && hasSessionCookie(request)) {
      res.headers.append('Set-Cookie', clearSessionCookieHeader(url));
    }
    return res;
  }
  if (path === '/api/auth/logout') {
    if (request.method !== 'POST') {
      const res = errorResponse(405, 'Method not allowed: use POST');
      res.headers.set('Allow', 'POST');
      return res;
    }
    if (/^Bearer\s/i.test(request.headers.get('Authorization') || '')) {
      return errorResponse(403, 'API tokens cannot call logout');
    }
    if (!checkOrigin(request, url)) return errorResponse(403, 'Cross-origin request blocked');
    const a = await authenticate(request, env).catch(() => null);
    if (a && a.user && a.via !== 'token') {
      await bumpSessionVersion(env, a.user.id);
    }
    const res = json({ ok: true });
    res.headers.append('Set-Cookie', clearSessionCookieHeader(url));
    res.headers.append('Set-Cookie', stepUpCookieHeader('', url, 0));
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
  return errorResponse(404, 'Not found');
}

// ---------- API tokens for iOS Shortcuts & automation ----------

async function issueReplacementToken(env, user, oldToken, ttlDays) {
  const now = tokenIso();
  const expiresAt = computeExpiresAt(now, ttlDays);
  const newToken = `jgz_${randomHex(24)}`;
  const newId = uuid();
  const newHash = await sha256Hex(newToken);
  const scopes = oldToken.scopes || 'automation';
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      'UPDATE api_tokens SET revoked_at = ?1 WHERE id = ?2 AND user_id = ?3 AND revoked_at IS NULL'
    ).bind(now, oldToken.id, user.id),
    env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, scopes, expires_at, rotated_from_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
       WHERE EXISTS (SELECT 1 FROM api_tokens WHERE id = ?7 AND user_id = ?2 AND revoked_at = ?9)
         AND NOT EXISTS (SELECT 1 FROM api_tokens WHERE rotated_from_id = ?7)`
    ).bind(newId, user.id, oldToken.name, newHash, scopes, expiresAt, oldToken.id, now, now),
  ]);
  if (!batchRes[0]?.meta || batchRes[0].meta.changes !== 1 || batchRes[1]?.meta?.changes !== 1) {
    return null;
  }
  return {
    id: newId,
    name: oldToken.name,
    token: newToken,
    scopes,
    created_at: now,
    expires_at: expiresAt,
    days_remaining: daysRemaining(expiresAt),
    replaced_token_id: oldToken.id,
  };
}

/** Handles /api/tokens[/current|/renew|/:id|/:id/rotate]. ctx = { request, env, url, user, via, token, ectx } */
export async function handleTokenRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const path = url.pathname;
  if (path !== '/api/tokens' && !path.startsWith('/api/tokens/')) return null;

  const windowDays = tokenRenewWindowDays(env);

  if (path === '/api/tokens/current') {
    if (request.method !== 'GET') return errorResponse(405, 'Use GET');
    if (ctx.via !== 'token' || !ctx.token) return errorResponse(403, 'Bearer API token required');
    const days = daysRemaining(ctx.token.expires_at);
    return json({
      id: ctx.token.id,
      name: ctx.token.name,
      scopes: ctx.token.scopes || 'automation',
      created_at: ctx.token.created_at,
      expires_at: ctx.token.expires_at,
      days_remaining: days,
      renewable: days !== null && days <= windowDays,
      renew_window_days: windowDays,
    });
  }

  if (path === '/api/tokens/renew') {
    if (request.method !== 'POST') return errorResponse(405, 'Use POST');
    if (ctx.via !== 'token' || !ctx.token) return errorResponse(403, 'Bearer API token required');
    const days = daysRemaining(ctx.token.expires_at);
    if (days === null || days > windowDays) {
      return errorResponse(400, `Token expires in ${days ?? 'unknown'} days; self-renewal is only allowed within ${windowDays} days of expiry`, {
        days_remaining: days,
        renew_window_days: windowDays,
        renewable: false,
      });
    }
    const ttlDays = tokenTtlDays(env);
    const issued = await issueReplacementToken(env, user, ctx.token, ttlDays);
    if (!issued) return errorResponse(409, 'Token has already been renewed or revoked');
    ctx.ectx?.waitUntil(notifyTokenEvent(env, {
      event: 'renewed',
      user,
      tokenName: issued.name,
      tokenId: issued.id,
      expiresAt: issued.expires_at,
      daysRemaining: issued.days_remaining,
      extra: { replacedTokenId: issued.replaced_token_id },
    }));
    return json(issued);
  }

  const rotateMatch = /^\/api\/tokens\/([^/]+)\/rotate$/.exec(path);
  if (rotateMatch) {
    if (request.method !== 'POST') return errorResponse(405, 'Use POST');
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot rotate tokens via this endpoint');
    const body = await readJson(request);
    await requireStepUp(ctx, body);
    const existing = await env.DB.prepare(
      'SELECT id, name, scopes, revoked_at, expires_at FROM api_tokens WHERE id = ? AND user_id = ?'
    ).bind(rotateMatch[1], user.id).first();
    if (!existing || existing.revoked_at) return errorResponse(404, 'Token not found or already revoked');
    const ttlDays = body.ttl_days !== undefined && body.ttl_days !== null && body.ttl_days !== ''
      ? clampInt(body.ttl_days, MIN_TOKEN_TTL_DAYS, MAX_TOKEN_TTL_DAYS, tokenTtlDays(env))
      : tokenTtlDays(env);
    const issued = await issueReplacementToken(env, user, existing, ttlDays);
    if (!issued) return errorResponse(409, 'Token was already rotated or revoked');
    ctx.ectx?.waitUntil(notifyTokenEvent(env, {
      event: 'rotated',
      user,
      tokenName: issued.name,
      tokenId: issued.id,
      expiresAt: issued.expires_at,
      daysRemaining: issued.days_remaining,
      extra: { replacedTokenId: issued.replaced_token_id },
    }));
    return json(issued);
  }

  const m = /^\/api\/tokens(?:\/([^/]+))?$/.exec(path);
  if (!m) return null;
  const id = m[1];

  if (!id && request.method === 'GET') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot list tokens');
    const { results } = await env.DB.prepare(
      `SELECT id, name, scopes, last_used_at, revoked_at, created_at, expires_at,
              last_reminded_at, reminder_stage, rotated_from_id
       FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
    ).bind(user.id).all();
    const nowMs = Date.now();
    const tokens = results.map((row) => ({
      ...row,
      days_remaining: row.revoked_at ? 0 : daysRemaining(row.expires_at, nowMs),
      status: tokenStatus(row, windowDays, nowMs),
    }));
    return json({ tokens, renew_window_days: windowDays, default_ttl_days: tokenTtlDays(env) });
  }
  if (!id && request.method === 'POST') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot create other tokens');
    const body = await readJson(request);
    await requireStepUp(ctx, body);
    const name = str(body.name, 60) || 'iOS Shortcut';
    const ttlDays = body.ttl_days !== undefined && body.ttl_days !== null && body.ttl_days !== ''
      ? clampInt(body.ttl_days, MIN_TOKEN_TTL_DAYS, MAX_TOKEN_TTL_DAYS, tokenTtlDays(env))
      : tokenTtlDays(env);
    const token = `jgz_${randomHex(24)}`;
    const tid = uuid();
    const now = tokenIso();
    const expiresAt = computeExpiresAt(now, ttlDays);
    const scopes = 'automation';
    await env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, scopes, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(tid, user.id, name, await sha256Hex(token), scopes, expiresAt, now).run();
    const days = daysRemaining(expiresAt);
    ctx.ectx?.waitUntil(notifyTokenEvent(env, {
      event: 'created',
      user,
      tokenName: name,
      tokenId: tid,
      expiresAt,
      daysRemaining: days,
    }));
    // The plaintext token is returned exactly once.
    return json({ id: tid, name, token, scopes, created_at: now, expires_at: expiresAt, days_remaining: days }, 201);
  }
  if (id && request.method === 'DELETE') {
    if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot revoke tokens');
    const row = await env.DB.prepare(
      'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL RETURNING id, name, expires_at'
    ).bind(nowIso(), id, user.id).first();
    if (!row) return errorResponse(404, 'Token not found');
    ctx.ectx?.waitUntil(notifyTokenEvent(env, {
      event: 'revoked',
      user,
      tokenName: row.name,
      tokenId: row.id,
      expiresAt: row.expires_at,
    }));
    return json({ ok: true });
  }
  return errorResponse(405, 'Method not allowed');
}

/**
 * Daily Cron handler: sends monotonic expiry reminders at <=60d (stage 1), <=30d (stage 2), and <=7d (stage 3).
 */
export async function processTokenExpiryReminders(env) {
  if (!isNotifyConfigured(env)) return { checked: 0, reminded: 0, skipped: 0, failed: 0 };
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.user_id, t.name, t.expires_at, t.reminder_stage, t.last_reminded_at,
            u.email, u.display_name
     FROM api_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.revoked_at IS NULL AND t.expires_at IS NOT NULL`
  ).all();

  const nowMs = Date.now();
  let checked = 0;
  let reminded = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of results) {
    checked++;
    const lastRemindedMs = row.last_reminded_at ? Date.parse(row.last_reminded_at) : NaN;
    if (Number.isFinite(lastRemindedMs) && nowMs - lastRemindedMs < 12 * 3600_000) { skipped++; continue; }
    if (isTokenExpired(row.expires_at, nowMs)) continue;
    const days = daysRemaining(row.expires_at, nowMs);
    if (days === null || days <= 0 || days > 60) continue;

    const targetStage = days <= 7 ? 3 : days <= 30 ? 2 : 1;
    const currentStage = Number(row.reminder_stage || 0);
    if (targetStage <= currentStage) continue;

    const res = await notifyTokenEvent(env, {
      event: 'expiring',
      user: { id: row.user_id, email: row.email, display_name: row.display_name },
      tokenName: row.name,
      tokenId: row.id,
      expiresAt: row.expires_at,
      daysRemaining: days,
      extra: { stage: targetStage },
    });

    if (res.ok) {
      await env.DB.prepare(
        'UPDATE api_tokens SET reminder_stage = ?, last_reminded_at = ? WHERE id = ? AND user_id = ?'
      ).bind(targetStage, nowIso(), row.id, row.user_id).run();
      reminded++;
    } else if (res.skipped) {
      skipped++;
    } else {
      await env.DB.prepare(
        'UPDATE api_tokens SET last_reminded_at = ? WHERE id = ? AND user_id = ?'
      ).bind(tokenIso(new Date(nowMs)), row.id, row.user_id).run();
      failed++;
    }
  }

  return { checked, reminded, skipped, failed };
}
