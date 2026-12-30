// Offline queue for the PWA (zero deps; ESM for browser + Node tests). Stores only ingest/transaction payloads.
// Never stores credentials: tokens/secrets are not part of queued bodies and secret-looking keys are stripped.
export const QUEUE_KEY = 'jotledger_offline_queue_v1';
export const MAX_QUEUE = 50;
const ENDPOINTS = ['/api/ingest', '/api/transactions'];
const SECRET_KEY = /token|secret|password|passphrase|passcode|authorization|api_?key/i;

let store = null;
let currentUserId = null;
const mem = new Map();
const memory = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
/** Tests may inject a storage; otherwise localStorage, falling back to memory (e.g. private mode). */
export function setQueueStorage(s) { store = s; }
/** Scope offline queue entries by authenticated user ID to prevent cross-user leakage on shared devices. */
export function setQueueUser(userId) { currentUserId = userId ? String(userId) : null; }
function storageKey() { return currentUserId ? `${QUEUE_KEY}:${currentUserId}` : QUEUE_KEY; }
function storage() {
  if (store) return store;
  try { if (globalThis.localStorage) return globalThis.localStorage; } catch { /* blocked */ }
  return memory;
}
function read() {
  try {
    const v = JSON.parse(storage().getItem(storageKey()) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function write(list) { storage().setItem(storageKey(), JSON.stringify(list)); }
const uuid = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
function clean(val) {
  if (Array.isArray(val)) return val.map(clean);
  if (!val || typeof val !== 'object') return val;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (!SECRET_KEY.test(k)) out[k] = clean(v);
  }
  return out;
}

export function listOfflineQueue() { return read(); }

export function enqueueOfflineItem({ endpoint, body, label, idempotency_key } = {}) {
  if (!ENDPOINTS.includes(endpoint)) throw new Error('endpoint not allowed offline');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body required');
  const key = idempotency_key || body.idempotency_key || `offline:${uuid()}`;
  const list = read();
  const dup = list.find((i) => i.idempotency_key === key);
  if (dup) return { item: dup, duplicate: true };
  if (list.length >= MAX_QUEUE) throw new Error(`离线队列已满（最多 ${MAX_QUEUE} 条），请先联网同步`);
  const item = { id: uuid(), endpoint, body: { ...clean(body), idempotency_key: key }, label: String(label || '').slice(0, 80), idempotency_key: key, queued_at: new Date().toISOString() };
  list.push(item);
  write(list);
  return { item, duplicate: false };
}

export function removeOfflineItem(id) { write(read().filter((i) => i.id !== id)); }
export function clearOfflineQueue() { write([]); }

let flushing = false;
/**
 * Replay sequentially. sendFn(item) resolves on success (optionally { duplicate: true }) or throws an error with
 * `.status` (0/undefined = network). 4xx (except 401/408/429) are permanent: dropped and counted as failed.
 * Network errors, 5xx, 401, 408, 429 are transient: the item stays queued and the flush stops.
 */
export async function flushOfflineQueue(sendFn) {
  const out = { sent: 0, skipped: 0, failed: 0, remaining: 0 };
  if (flushing) { out.remaining = read().length; return out; }
  flushing = true;
  try {
    for (const item of read()) {
      try {
        const r = await sendFn(item);
        removeOfflineItem(item.id);
        if (r && r.duplicate) out.skipped++; else out.sent++;
      } catch (e) {
        const s = Number(e && e.status);
        if (s >= 400 && s < 500 && ![401, 408, 429].includes(s)) { removeOfflineItem(item.id); out.failed++; continue; }
        break;
      }
    }
  } finally { flushing = false; }
  out.remaining = read().length;
  return out;
}

if (typeof globalThis !== 'undefined') globalThis.OfflineQueue = { QUEUE_KEY, MAX_QUEUE, setQueueUser, enqueueOfflineItem, listOfflineQueue, removeOfflineItem, clearOfflineQueue, flushOfflineQueue };
