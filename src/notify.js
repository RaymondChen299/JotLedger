// Optional Notifybot webhook client (pure Web Crypto HMAC-SHA256, zero dependencies).
// Protocol: POST <NOTIFYBOT_URL>/notify with X-Timestamp, X-Signature (HMAC-SHA256(secret, `${ts}.${rawBody}`)),
// and optional CF-Access-Client-Id / CF-Access-Client-Secret headers. Never throws to callers.

const DEFAULT_CHANNELS = ['tg', 'wx'];
const NOTIFY_TIMEOUT_MS = 5000;

export function isNotifyConfigured(env) {
  return !!(resolveEndpoint(env && env.NOTIFYBOT_URL)
    && String((env && env.NOTIFYBOT_WEBHOOK_SECRET) || '').trim());
}

function parseChannels(raw) {
  if (!raw) return DEFAULT_CHANNELS;
  const list = String(raw).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_CHANNELS;
}

function resolveEndpoint(baseUrl) {
  const cleaned = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) return null;
  return cleaned.endsWith('/notify') ? cleaned : `${cleaned}/notify`;
}

export async function signNotifyPayload(secret, timestamp, rawBody) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${rawBody}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Send a signed notification to Notifybot. Never throws; returns { ok, skipped, status?, reason? }.
 */
export async function sendNotify(env, { title, content, channels } = {}) {
  const endpoint = resolveEndpoint(env && env.NOTIFYBOT_URL);
  const secret = String((env && env.NOTIFYBOT_WEBHOOK_SECRET) || '').trim();
  if (!endpoint || !secret) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }

  const finalChannels = Array.isArray(channels) && channels.length
    ? channels
    : parseChannels(env && env.NOTIFYBOT_CHANNELS);
  const rawBody = JSON.stringify({
    title: String(title || 'JotLedger'),
    content: String(content || ''),
    channels: finalChannels,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);
  try {
    const signature = await signNotifyPayload(secret, timestamp, rawBody);
    const headers = {
      'Content-Type': 'application/json',
      'X-Timestamp': timestamp,
      'X-Signature': signature,
    };
    const cfId = String((env && env.NOTIFYBOT_CF_ACCESS_CLIENT_ID) || '').trim();
    const cfSecret = String((env && env.NOTIFYBOT_CF_ACCESS_CLIENT_SECRET) || '').trim();
    if (cfId && cfSecret) {
      headers['CF-Access-Client-Id'] = cfId;
      headers['CF-Access-Client-Secret'] = cfSecret;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
      redirect: 'error',
    });
    return { ok: res.ok, skipped: false, status: res.status };
  } catch (e) {
    const reason = e && e.name === 'AbortError' ? 'timeout' : 'network_error';
    console.log(JSON.stringify({ level: 'warn', msg: 'notifybot_failed', reason }));
    return { ok: false, skipped: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

function shortId(id) {
  return id ? String(id).slice(0, 8) : '-';
}

function fmtDate(iso) {
  return iso ? String(iso).slice(0, 10) : '-';
}

function userLabel(user) {
  if (!user) return 'unknown';
  return user.email || user.display_name || user.id || 'unknown';
}

/**
 * Send a structured API token lifecycle notification. Never includes plaintext tokens or secrets.
 * Supported events: created | rotated | renewed | revoked | expiring.
 */
export async function notifyTokenEvent(env, { event, user, tokenName, tokenId, expiresAt, daysRemaining, extra = {} } = {}) {
  const who = userLabel(user);
  const name = String(tokenName || 'API Token').slice(0, 60);
  const idPrefix = shortId(tokenId);
  const expDate = fmtDate(expiresAt);
  const lines = [
    `账号：${who}`,
    `Token：${name} (${idPrefix})`,
  ];

  let title = '[JotLedger] API Token 事件通知';
  switch (event) {
    case 'created':
      title = '[JotLedger] 新建 API Token';
      lines.push(`有效期至：${expDate}${Number.isFinite(daysRemaining) ? `（约 ${daysRemaining} 天）` : ''}`);
      lines.push('如非本人操作，请立即前往 JotLedger 设置页注销该 Token。');
      break;
    case 'rotated':
      title = '[JotLedger] API Token 已轮换';
      if (extra.replacedTokenId) lines.push(`已停用旧 Token：${shortId(extra.replacedTokenId)}`);
      lines.push(`新有效期至：${expDate}${Number.isFinite(daysRemaining) ? `（约 ${daysRemaining} 天）` : ''}`);
      lines.push('请及时更新快捷指令或自动化工具中的 Token 配置。');
      break;
    case 'renewed':
      title = '[JotLedger] API Token 已通过快捷指令续期';
      if (extra.replacedTokenId) lines.push(`已停用旧 Token：${shortId(extra.replacedTokenId)}`);
      lines.push(`新有效期至：${expDate}${Number.isFinite(daysRemaining) ? `（约 ${daysRemaining} 天）` : ''}`);
      break;
    case 'revoked':
      title = '[JotLedger] API Token 已停用注销';
      lines.push('该 Token 已立即失效，不再允许访问 JotLedger API。');
      break;
    case 'expiring': {
      const urgent = Number.isFinite(daysRemaining) && daysRemaining <= 7;
      title = urgent
        ? `[JotLedger] 紧急：API Token 将在 ${daysRemaining} 天内到期`
        : `[JotLedger] API Token 即将到期（剩余 ${daysRemaining} 天）`;
      lines.push(`到期日期：${expDate}`);
      lines.push('请在 iOS 快捷指令菜单中运行「续期 API Token」，或在网页设置页手动轮换。');
      break;
    }
    default:
      lines.push(`事件：${String(event || 'unknown')}`);
      if (expiresAt) lines.push(`到期日期：${expDate}`);
      break;
  }

  return sendNotify(env, { title, content: lines.join('\n') });
}
