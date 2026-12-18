// Pluggable receipt storage: binary in R2, or external reference pointers (no upload).
import { json, errorResponse, uuid, nowIso, str } from './utils.js';

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
export const REF_TYPES = ['webdav', 'nas_sftp', 'ios_photo_id', 'external_url'];

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/heic': 'heic', 'image/heif': 'heif', 'application/pdf': 'pdf',
};
export const ALLOWED_RECEIPT_MIME = Object.keys(MIME_EXT);

export function storageMode(env) {
  return (env.RECEIPT_STORAGE_MODE || 'r2').toLowerCase() === 'external' ? 'external' : 'r2';
}

export function canStoreBinary(env) {
  return storageMode(env) === 'r2' && !!env.RECEIPTS_BUCKET;
}

function extFor(mime, filename) {
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(filename || '');
  return m ? m[1].toLowerCase() : 'bin';
}

export function normalizeMime(mime) {
  return (mime || '').split(';')[0].trim().toLowerCase();
}

/**
 * Upload a binary receipt to R2 at <user_id>/<YYYY>/<MM>/<receipt_id>.<ext>.
 * Returns a receipt row (not yet inserted). Throws if storage is unavailable.
 */
export async function putReceiptObject(env, userId, { bytes, mimeType, filename, ocr }) {
  if (!canStoreBinary(env)) throw new Error('R2 receipt storage is not enabled');
  const mime = normalizeMime(mimeType);
  if (!ALLOWED_RECEIPT_MIME.includes(mime)) throw new Error(`Unsupported receipt type: ${mime || 'unknown'}`);
  if (bytes.byteLength > MAX_RECEIPT_BYTES) throw new Error('Receipt file too large (max 10 MB)');
  const id = uuid();
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${userId}/${yyyy}/${mm}/${id}.${extFor(mime, filename)}`;
  await env.RECEIPTS_BUCKET.put(key, bytes, { httpMetadata: { contentType: mime } });
  return {
    id, user_id: userId, storage_type: 'r2', storage_key: key, mime_type: mime,
    size_bytes: bytes.byteLength, original_filename: str(filename, 200),
    ocr_json: ocr ? JSON.stringify(ocr) : null, created_at: nowIso(),
  };
}

/** Build a receipt row for an external pointer. Returns null if the pointer is invalid. */
export function makeReceiptRef(userId, type, value, ocr) {
  const v = str(value, 2048);
  if (!REF_TYPES.includes(type) || !v) return null;
  if (type === 'external_url' && !/^https?:\/\//i.test(v)) return null;
  if (type === 'webdav' && !/^(https?|webdavs?|dav):\/\//i.test(v)) return null;
  if (type === 'nas_sftp' && /^(javascript|data):/i.test(v)) return null;
  return {
    id: uuid(), user_id: userId, storage_type: type, storage_key: v, mime_type: null,
    size_bytes: null, original_filename: null, ocr_json: ocr ? JSON.stringify(ocr) : null, created_at: nowIso(),
  };
}

export function receiptInsertStmt(env, row, transactionId) {
  return env.DB.prepare(
    `INSERT INTO receipts (id, transaction_id, user_id, storage_type, storage_key, mime_type, size_bytes, original_filename, ocr_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    row.id, transactionId, row.user_id, row.storage_type, row.storage_key, row.mime_type,
    row.size_bytes, row.original_filename, row.ocr_json, row.created_at
  );
}

export function receiptView(r) {
  const out = {
    id: r.id, transaction_id: r.transaction_id, storage_type: r.storage_type, mime_type: r.mime_type,
    size_bytes: r.size_bytes, original_filename: r.original_filename, created_at: r.created_at,
  };
  if (r.storage_type === 'r2') out.url = `/api/receipts/${r.id}`;
  else out.ref = r.storage_key;
  return out;
}

export async function deleteReceiptObjects(env, rows) {
  for (const r of rows) {
    if (r.storage_type === 'r2' && env.RECEIPTS_BUCKET) {
      try {
        await env.RECEIPTS_BUCKET.delete(r.storage_key);
      } catch (e) {
        console.log(JSON.stringify({ level: 'warn', msg: 'r2 delete failed', key: r.storage_key }));
      }
    }
  }
}

/** Handles /api/receipts/:id (GET stream/ref, DELETE). ctx = { request, env, url, user } */
export async function handleReceiptRoutes(ctx) {
  const { request, env, url, user } = ctx;
  const m = /^\/api\/receipts\/([^/]+)$/.exec(url.pathname);
  if (!m) return null;
  const row = await env.DB.prepare('SELECT * FROM receipts WHERE id = ? AND user_id = ?').bind(m[1], user.id).first();
  if (!row) return errorResponse(404, 'Receipt not found');

  if (request.method === 'GET') {
    if (row.storage_type !== 'r2') return json(receiptView(row));
    if (!env.RECEIPTS_BUCKET) return errorResponse(503, 'R2 bucket is not bound');
    const obj = await env.RECEIPTS_BUCKET.get(row.storage_key);
    if (!obj) return errorResponse(404, 'Receipt object missing');
    const headers = new Headers({
      'Content-Type': row.mime_type || 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Content-Disposition': 'inline',
    });
    return new Response(obj.body, { headers });
  }
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM receipts WHERE id = ? AND user_id = ?').bind(row.id, user.id).run();
    await deleteReceiptObjects(env, [row]);
    return json({ ok: true });
  }
  return errorResponse(405, 'Method not allowed');
}
