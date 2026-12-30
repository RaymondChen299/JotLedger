// Step-up authentication (high-risk action MFA / passcode) with admin-configurable toggles.
// Replaces static confirmation phrases (e.g. DELETE_MY_DATA) when enabled by the deployment admin.
import {
  json, errorResponse, readJson, nowIso, HttpError,
  b64urlEncode, b64urlDecodeToBytes, b64urlDecodeToString,
} from './utils.js';
import { hashPasscode, verifyPasscode } from './crypto.js';

export const STEPUP_COOKIE = 'jgz_stepup';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60_000;
const MIN_PASSCODE_LEN = 8;
const MAX_PASSCODE_LEN = 128;

function parseBool(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());
}

function clampTtl(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 300;
  return Math.min(Math.max(Math.round(n), 60), 1800);
}

/** Read admin-configured step-up policy from Worker environment variables. */
export function stepUpConfig(env) {
  const mode = String(env.AUTH_MODE || 'access').trim().toLowerCase();
  const passcodeEnabled = parseBool(env.STEPUP_PASSCODE_ENABLED);
  const entraMfaFlag = parseBool(env.STEPUP_ENTRA_MFA_ENABLED);
  const entraMfaEnabled = entraMfaFlag && mode === 'entra';
  const entraRequireMfaClaim = parseBool(env.STEPUP_ENTRA_REQUIRE_MFA_CLAIM);
  const ttlSeconds = clampTtl(env.STEPUP_TTL_SECONDS);
  const methods = [];
  if (passcodeEnabled) methods.push('passcode');
  if (entraMfaEnabled) methods.push('entra_mfa');
  return {
    passcodeEnabled,
    entraMfaEnabled,
    entraMfaFlag,
    entraRequireMfaClaim,
    ttlSeconds,
    methods,
    required: methods.length > 0,
  };
}

function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function stepUpCookieHeader(value, url, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${STEPUP_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function stepUpSecret(env) {
  const s = env.SESSION_SECRET || env.SETTINGS_ENCRYPTION_KEY || '';
  return s.length >= 16 ? s : null;
}

async function hmacKey(secret, usage) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

export async function signStepUpToken(env, obj) {
  const secret = stepUpSecret(env);
  if (!secret) return null;
  const body = b64urlEncode(JSON.stringify({ ...obj, typ: 'stepup' }));
  const key = await hmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`stepup.${body}`));
  return `${body}.${b64urlEncode(sig)}`;
}

export async function verifyStepUpCookie(request, env, userId) {
  const secret = stepUpSecret(env);
  const token = parseCookies(request)[STEPUP_COOKIE];
  if (!secret || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;
  try {
    const key = await hmacKey(secret, ['verify']);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecodeToBytes(sig), new TextEncoder().encode(`stepup.${body}`));
    if (!ok) return null;
    const obj = JSON.parse(b64urlDecodeToString(body));
    const now = Math.floor(Date.now() / 1000);
    if (!obj || obj.typ !== 'stepup' || obj.uid !== userId || !Number.isFinite(obj.exp) || obj.exp < now) return null;
    const cfg = stepUpConfig(env);
    if (!cfg.methods.includes(obj.method)) return null;
    if (obj.method === 'entra_mfa' && cfg.entraRequireMfaClaim && !obj.mfa) return null;
    return obj;
  } catch {
    return null;
  }
}

async function loadStepUpRow(env, userId) {
  try {
    return await env.DB.prepare('SELECT user_id, passcode_hash, failed_attempts, locked_until, updated_at FROM user_stepup_settings WHERE user_id = ?')
      .bind(userId).first();
  } catch (e) {
    // Graceful fallback if migration 0006 has not been applied yet on a dev DB.
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
}

export async function verifyUserPasscode(env, userId, passcode) {
  const row = await loadStepUpRow(env, userId);
  if (!row || !row.passcode_hash) return { ok: false, configured: false };
  const now = nowIso();
  if (row.locked_until && row.locked_until > now) {
    throw new HttpError(429, '二步验证失败次数过多，请稍后再试', { locked_until: row.locked_until });
  }
  const matched = await verifyPasscode(String(passcode || ''), row.passcode_hash);
  if (!matched) {
    const lockUntilIso = new Date(Date.now() + LOCKOUT_MS).toISOString();
    const updated = await env.DB.prepare(
      `UPDATE user_stepup_settings
       SET locked_until = CASE WHEN failed_attempts + 1 >= ? THEN ? ELSE NULL END,
           failed_attempts = CASE WHEN failed_attempts + 1 >= ? THEN 0 ELSE failed_attempts + 1 END,
           updated_at = ?
       WHERE user_id = ? AND (locked_until IS NULL OR locked_until <= ?)
       RETURNING failed_attempts, locked_until`
    ).bind(MAX_FAILED_ATTEMPTS, lockUntilIso, MAX_FAILED_ATTEMPTS, now, userId, now).first();
    if (!updated) {
      throw new HttpError(429, '二步验证失败次数过多，请稍后再试');
    }
    if (updated.locked_until) {
      throw new HttpError(429, '二步验证失败次数过多，请 5 分钟后再试', { locked_until: updated.locked_until });
    }
    const attempts = Number(updated.failed_attempts);
    return { ok: false, configured: true, remaining_attempts: Math.max(0, MAX_FAILED_ATTEMPTS - attempts) };
  }
  if (row.failed_attempts || row.locked_until) {
    await env.DB.prepare('UPDATE user_stepup_settings SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE user_id = ?')
      .bind(now, userId).run();
  }
  return { ok: true, configured: true };
}

export async function getStepUpStatus(request, env, user) {
  const cfg = stepUpConfig(env);
  const row = user ? await loadStepUpRow(env, user.id) : null;
  const active = user && cfg.required ? await verifyStepUpCookie(request, env, user.id) : null;
  return {
    passcode_enabled: cfg.passcodeEnabled,
    entra_mfa_enabled: cfg.entraMfaEnabled,
    entra_mfa_configured: cfg.entraMfaFlag,
    entra_require_mfa_claim: cfg.entraRequireMfaClaim,
    stepup_required: cfg.required,
    methods: cfg.methods,
    passcode_configured: !!(row && row.passcode_hash),
    stepup_active: !!active,
    stepup_method: active ? active.method : null,
    stepup_expires_at: active ? new Date(active.exp * 1000).toISOString() : null,
    ttl_seconds: cfg.ttlSeconds,
    entra_stepup_url: cfg.entraMfaEnabled ? '/api/auth/stepup/entra' : null,
  };
}

/**
 * Enforces admin-configured step-up authentication on high-risk actions.
 * Accepts either a valid jgz_stepup cookie (passcode or Entra forced MFA) or inline `body.stepup_passcode`.
 */
export async function requireStepUp(ctx, body = {}) {
  const cfg = stepUpConfig(ctx.env);
  if (!cfg.required) return { required: false, verified: false, method: null };
  if (ctx.via === 'token') throw new HttpError(403, 'API tokens cannot perform step-up protected actions');

  const active = await verifyStepUpCookie(ctx.request, ctx.env, ctx.user.id);
  if (active) return { required: true, verified: true, method: active.method };

  const row = await loadStepUpRow(ctx.env, ctx.user.id);
  const passcodeConfigured = !!(row && row.passcode_hash);
  const inlinePasscode = typeof body?.stepup_passcode === 'string' ? body.stepup_passcode : '';

  if (cfg.passcodeEnabled && inlinePasscode) {
    const check = await verifyUserPasscode(ctx.env, ctx.user.id, inlinePasscode);
    if (!check.configured) {
      throw new HttpError(403, '请先在设置页配置高危操作二步验证密码', {
        code: 'STEPUP_REQUIRED', stepup_required: true, methods: cfg.methods, passcode_configured: false,
      });
    }
    if (!check.ok) {
      throw new HttpError(403, '二步验证密码错误', {
        code: 'STEPUP_REQUIRED', stepup_required: true, methods: cfg.methods, passcode_configured: true, remaining_attempts: check.remaining_attempts,
      });
    }
    return { required: true, verified: true, method: 'passcode' };
  }

  const msg = cfg.passcodeEnabled && !passcodeConfigured && !cfg.entraMfaEnabled
    ? '管理员已开启高危操作二步验证，请先在设置页设置二步验证密码'
    : '该高危操作需要完成二步验证';
  throw new HttpError(403, msg, {
    code: 'STEPUP_REQUIRED',
    stepup_required: true,
    methods: cfg.methods,
    passcode_configured: passcodeConfigured,
    entra_stepup_url: cfg.entraMfaEnabled ? '/api/auth/stepup/entra' : null,
  });
}

export async function handleStepUpRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const path = url.pathname;
  if (path !== '/api/settings/stepup' && path !== '/api/settings/stepup/passcode' && path !== '/api/auth/stepup/verify') {
    return null;
  }
  if (ctx.via === 'token') return errorResponse(403, 'API tokens cannot manage or verify step-up authentication');

  const cfg = stepUpConfig(env);
  const m = request.method;

  if (path === '/api/settings/stepup') {
    if (m !== 'GET') return errorResponse(405, 'Use GET');
    return json({ stepup: await getStepUpStatus(request, env, user) });
  }

  if (path === '/api/settings/stepup/passcode') {
    if (!cfg.passcodeEnabled) return errorResponse(403, 'Step-up passcode is disabled by administrator');
    if (m === 'PUT') {
      const body = await readJson(request);
      const passcode = typeof body.passcode === 'string' ? body.passcode : '';
      if (passcode.length < MIN_PASSCODE_LEN || passcode.length > MAX_PASSCODE_LEN) {
        throw new HttpError(400, `passcode must be ${MIN_PASSCODE_LEN}..${MAX_PASSCODE_LEN} characters`);
      }
      const existing = await loadStepUpRow(env, user.id);
      if (existing && existing.passcode_hash) {
        const active = await verifyStepUpCookie(request, env, user.id);
        if (!active) {
          if (typeof body.current_passcode !== 'string' || !body.current_passcode) {
            throw new HttpError(403, '修改密码需要提供当前二步验证密码或先完成二步验证');
          }
          const check = await verifyUserPasscode(env, user.id, body.current_passcode);
          if (!check.ok) throw new HttpError(403, '当前二步验证密码错误', { remaining_attempts: check.remaining_attempts });
        }
      } else if (cfg.entraMfaEnabled) {
        // When Entra MFA is also enabled, require fresh Entra step-up before first-time passcode enrollment
        // so a hijacked session cannot enroll an attacker passcode to bypass Entra MFA.
        const active = await verifyStepUpCookie(request, env, user.id);
        if (!active || active.method !== 'entra_mfa') {
          throw new HttpError(403, '已开启 Entra 强制二步验证，首次设置二步密码前请先完成 Azure Entra 二步验证', {
            stepup_required: true,
            methods: ['entra_mfa'],
            entra_stepup_url: '/api/auth/stepup/entra',
          });
        }
      }
      const hash = await hashPasscode(passcode);
      await env.DB.prepare(
        `INSERT INTO user_stepup_settings (user_id, passcode_hash, failed_attempts, locked_until, updated_at)
         VALUES (?, ?, 0, NULL, ?)
         ON CONFLICT (user_id) DO UPDATE SET passcode_hash = excluded.passcode_hash,
           failed_attempts = 0, locked_until = NULL, updated_at = excluded.updated_at`
      ).bind(user.id, hash, nowIso()).run();
      const status = await getStepUpStatus(request, env, user);
      status.stepup_active = false;
      status.stepup_method = null;
      status.stepup_expires_at = null;
      const res = json({ ok: true, stepup: status });
      res.headers.append('Set-Cookie', stepUpCookieHeader('', url, 0));
      return res;
    }
    if (m === 'DELETE') {
      const body = await readJson(request).catch(() => ({}));
      const existing = await loadStepUpRow(env, user.id);
      if (existing && existing.passcode_hash) {
        const active = await verifyStepUpCookie(request, env, user.id);
        if (!active) {
          if (typeof body.current_passcode !== 'string' || !body.current_passcode) {
            throw new HttpError(403, '清除密码需要提供当前二步验证密码或先完成二步验证');
          }
          const check = await verifyUserPasscode(env, user.id, body.current_passcode);
          if (!check.ok) throw new HttpError(403, '当前二步验证密码错误', { remaining_attempts: check.remaining_attempts });
        }
        await env.DB.prepare('DELETE FROM user_stepup_settings WHERE user_id = ?').bind(user.id).run();
      }
      const res = json({ ok: true, stepup: await getStepUpStatus(request, env, user) });
      res.headers.append('Set-Cookie', stepUpCookieHeader('', url, 0));
      return res;
    }
    return errorResponse(405, 'Use PUT or DELETE');
  }

  if (path === '/api/auth/stepup/verify') {
    if (m !== 'POST') return errorResponse(405, 'Use POST');
    if (!cfg.passcodeEnabled) return errorResponse(403, 'Step-up passcode is disabled by administrator');
    const body = await readJson(request);
    if (typeof body.passcode !== 'string' || !body.passcode) throw new HttpError(400, 'passcode is required');
    const check = await verifyUserPasscode(env, user.id, body.passcode);
    if (!check.configured) throw new HttpError(400, '请先设置二步验证密码');
    if (!check.ok) throw new HttpError(403, '二步验证密码错误', { remaining_attempts: check.remaining_attempts });
    const now = Math.floor(Date.now() / 1000);
    const exp = now + cfg.ttlSeconds;
    const token = await signStepUpToken(env, { uid: user.id, method: 'passcode', mfa: false, iat: now, exp });
    if (!token) {
      throw new HttpError(500, '服务端未配置签名密钥（SESSION_SECRET 或 SETTINGS_ENCRYPTION_KEY），无法签发二步验证会话 Cookie');
    }
    const res = json({ ok: true, method: 'passcode', expires_at: new Date(exp * 1000).toISOString(), cookie_issued: true });
    res.headers.append('Set-Cookie', stepUpCookieHeader(token, url, cfg.ttlSeconds));
    return res;
  }

  return null;
}
