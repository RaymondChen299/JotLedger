// Authentication: single | access | entra (OIDC Authorization Code + PKCE), plus per-user API tokens.
import {
  json, errorResponse, readJson, uuid, nowIso, sha256Hex, randomHex, ensureUser, str,
  b64urlEncode, b64urlDecodeToBytes, b64urlDecodeToString, HttpError,
} from './utils.js';

const SESSION_COOKIE = 'jgz_session';
const OAUTH_COOKIE = 'jgz_oauth';
const SESSION_TTL_S = 7 * 24 * 3600;
const OAUTH_TTL_S = 600;

export function authMode(env) {
  const m = (env.AUTH_MODE || 'single').toLowerCase();
  return ['single', 'access', 'entra'].includes(m) ? m : 'single';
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

async function signValue(env, obj) {
  const body = b64urlEncode(JSON.stringify(obj));
  const key = await hmacKey(requireSecret(env), ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${b64urlEncode(sig)}`;
}

async function verifyValue(env, token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  try {
    const key = await hmacKey(requireSecret(env), ['verify']);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecodeToBytes(sig), new TextEncoder().encode(body));
    if (!ok) return null;
    const obj = JSON.parse(b64urlDecodeToString(body));
    if (obj.exp && obj.exp < Math.floor(Date.now() / 1000)) return null;
    return obj;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

// ---------- Cloudflare Access (optional JWT verification) ----------

let jwksCache = { at: 0, keys: null, domain: '' };

async function verifyAccessJwt(env, request) {
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!jwt) return null;
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) return null;
  const header = JSON.parse(b64urlDecodeToString(h));
  const payload = JSON.parse(b64urlDecodeToString(p));
  const domain = env.ACCESS_TEAM_DOMAIN;
  if (!jwksCache.keys || jwksCache.domain !== domain || Date.now() - jwksCache.at > 3600_000) {
    const res = await fetch(`https://${domain}/cdn-cgi/access/certs`);
    if (!res.ok) return null;
    jwksCache = { at: Date.now(), keys: (await res.json()).keys || [], domain };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecodeToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.exp && payload.exp < Date.now() / 1000) return null;
  return payload.email || null;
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
    let email = null;
    if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
      try {
        email = await verifyAccessJwt(env, request);
      } catch {
        email = null;
      }
    } else {
      email = request.headers.get('Cf-Access-Authenticated-User-Email');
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
  return !origin || origin === url.origin;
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

async function entraLogin(request, env, url) {
  const cfg = entraConfig(env, url);
  const state = randomHex(16);
  const nonce = randomHex(16);
  const verifier = randomHex(32);
  const challenge = b64urlEncode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const cookie = await signValue(env, { state, nonce, verifier, exp: Math.floor(Date.now() / 1000) + OAUTH_TTL_S });
  const auth = new URL(cfg.authorizeUrl);
  auth.search = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: cfg.redirectUri,
    response_mode: 'query',
    scope: 'openid profile email',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  const res = new Response(null, { status: 302, headers: { Location: auth.toString(), 'Cache-Control': 'no-store' } });
  res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, cookie, url, OAUTH_TTL_S));
  return res;
}

async function entraCallback(request, env, url) {
  const cfg = entraConfig(env, url);
  const oauth = await verifyValue(env, parseCookies(request)[OAUTH_COOKIE]);
  const q = url.searchParams;
  if (q.get('error')) return errorResponse(400, `Entra error: ${q.get('error')}`, { description: q.get('error_description') });
  if (!oauth || !q.get('state') || q.get('state') !== oauth.state || !q.get('code')) {
    return errorResponse(400, 'Invalid or expired login state; please retry /api/auth/login');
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
  if (!tokenRes.ok) return errorResponse(502, 'Entra token exchange failed');
  const tok = await tokenRes.json();
  if (!tok.id_token) return errorResponse(502, 'Entra returned no id_token');
  // The id_token is received directly from the token endpoint over TLS (OIDC Core 3.1.3.7),
  // so we validate claims rather than the signature.
  let claims;
  try {
    claims = JSON.parse(b64urlDecodeToString(tok.id_token.split('.')[1]));
  } catch {
    return errorResponse(502, 'Malformed id_token');
  }
  const now = Math.floor(Date.now() / 1000);
  const genericTenant = ['common', 'organizations', 'consumers'].includes(cfg.tenant);
  if (claims.aud !== cfg.clientId || claims.nonce !== oauth.nonce || (claims.exp && claims.exp < now)) {
    return errorResponse(401, 'id_token validation failed');
  }
  if (!genericTenant && claims.tid !== cfg.tenant) return errorResponse(403, 'Tenant mismatch');
  const oid = claims.oid || claims.sub;
  if (!oid) return errorResponse(401, 'id_token missing subject');
  const userId = genericTenant ? `entra_${claims.tid}_${oid}` : `entra_${oid}`;
  const email = (claims.email || claims.preferred_username || '').toLowerCase() || null;
  await ensureUser(env, { id: userId, email, displayName: claims.name || email, provider: 'entra' });
  const session = await signValue(env, { uid: userId, exp: now + SESSION_TTL_S });
  const res = new Response(null, { status: 302, headers: { Location: '/', 'Cache-Control': 'no-store' } });
  res.headers.append('Set-Cookie', cookieString(SESSION_COOKIE, session, url, SESSION_TTL_S));
  res.headers.append('Set-Cookie', cookieString(OAUTH_COOKIE, '', url, 0));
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
    return json({
      auth_mode: mode,
      authenticated: !!a,
      via: a ? a.via : null,
      user: a ? publicUser(a.user) : null,
      login_url: mode === 'entra' ? '/api/auth/login' : null,
      logout_url: mode === 'entra' ? '/api/auth/logout' : null,
    });
  }
  if (mode !== 'entra') return errorResponse(404, `Not available when AUTH_MODE=${mode}`);

  if (path === '/api/auth/login' && request.method === 'GET') return entraLogin(request, env, url);
  if (path === '/api/auth/callback' && request.method === 'GET') return entraCallback(request, env, url);
  if (path === '/api/auth/logout') {
    if (request.method === 'POST' && !checkOrigin(request, url)) return errorResponse(403, 'Cross-origin request blocked');
    const clear = cookieString(SESSION_COOKIE, '', url, 0);
    const res = request.method === 'GET'
      ? new Response(null, { status: 302, headers: { Location: '/', 'Cache-Control': 'no-store' } })
      : json({ ok: true });
    res.headers.append('Set-Cookie', clear);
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
    const r = await env.DB.prepare(
      'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).bind(nowIso(), id, user.id).run();
    if (!r.meta.changes) return errorResponse(404, 'Token not found');
    return json({ ok: true });
  }
  return errorResponse(405, 'Method not allowed');
}
