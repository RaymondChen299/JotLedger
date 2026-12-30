// Web Crypto helpers: at-rest secret encryption, passphrase-protected vault, API key masking.
import { bytesToBase64, base64ToBytes, b64urlEncode, b64urlDecodeToBytes, HttpError } from './utils.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const VAULT_FORMAT = 'jotledger-vault-v1';
export const VAULT_ITERATIONS = 310000; // produced/consumed by the browser (public/vault-crypto.js)
// Worker-side PBKDF2 is capped far below the browser value: more iterations risk Workers CPU limit (error 1102).
export const MAX_WORKER_PBKDF2_ITERATIONS = 100000;
const MIN_ENCRYPTION_SECRET_LEN = 16;

async function keyFromSecret(secret) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(String(secret)));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function secretAadForUser(userId) {
  if (!userId) return null;
  return `jotledger:secret:${String(userId)}`;
}

/**
 * AES-256-GCM with key = SHA-256(secret).
 * When `aad` is provided: enc:v2:<iv_b64url>:<ct_b64url> with AES-GCM additionalData bound to `aad`.
 * Legacy (no `aad`): enc:v1:<iv_b64>:<ct_b64>.
 */
export async function encryptAtRest(plaintext, secret, aad = null) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFromSecret(secret);
  if (aad) {
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(aad)) },
      key,
      enc.encode(plaintext)
    );
    return `enc:v2:${b64urlEncode(iv)}:${b64urlEncode(new Uint8Array(ct))}`;
  }
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return `enc:v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

export async function decryptAtRest(encoded, secret, aad = null) {
  const raw = String(encoded || '');
  const m2 = /^enc:v2:([^:]+):([^:]+)$/.exec(raw);
  if (m2) {
    if (!aad) throw new Error('Missing AAD for v2 ciphertext');
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64urlDecodeToBytes(m2[1]), additionalData: enc.encode(String(aad)) },
      await keyFromSecret(secret),
      b64urlDecodeToBytes(m2[2])
    );
    return dec.decode(pt);
  }
  const m1 = /^enc:v1:([^:]+):([^:]+)$/.exec(raw);
  if (!m1) throw new Error('Unsupported ciphertext format');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(m1[1]) },
    await keyFromSecret(secret),
    base64ToBytes(m1[2])
  );
  return dec.decode(pt);
}

async function passphraseKey(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Legacy low-iteration decrypt only. Vaults at 310k iterations must be decrypted in the browser. */
export async function decryptVault(envelope, passphrase) {
  if (!envelope || envelope.format !== VAULT_FORMAT || envelope.encrypted !== true) throw new Error('Not an encrypted vault');
  const iterations = Number(envelope.iterations);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > MAX_WORKER_PBKDF2_ITERATIONS) throw new Error('Bad iterations');
  const key = await passphraseKey(passphrase, base64ToBytes(envelope.salt_b64), iterations);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(envelope.iv_b64) }, key, base64ToBytes(envelope.ciphertext_b64));
  return JSON.parse(dec.decode(pt));
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** PBKDF2-SHA256 passcode hash for Workers (capped at MAX_WORKER_PBKDF2_ITERATIONS). Output: pbkdf2:v1:<iter>:<salt_b64>:<hash_b64> */
export async function hashPasscode(passcode, iterations = MAX_WORKER_PBKDF2_ITERATIONS) {
  const iter = Math.min(Math.max(1000, Math.trunc(Number(iterations)) || MAX_WORKER_PBKDF2_ITERATIONS), MAX_WORKER_PBKDF2_ITERATIONS);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const base = await crypto.subtle.importKey('raw', enc.encode(String(passcode)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, 256);
  return `pbkdf2:v1:${iter}:${bytesToBase64(salt)}:${bytesToBase64(new Uint8Array(bits))}`;
}

export async function verifyPasscode(passcode, stored) {
  const m = /^pbkdf2:v1:(\d+):([^:]+):([^:]+)$/.exec(String(stored || ''));
  if (!m) return false;
  const iter = Number(m[1]);
  if (!Number.isInteger(iter) || iter < 1000 || iter > MAX_WORKER_PBKDF2_ITERATIONS) return false;
  try {
    const salt = base64ToBytes(m[2]);
    const expected = base64ToBytes(m[3]);
    if (salt.length < 16 || expected.length !== 32) return false;
    const base = await crypto.subtle.importKey('raw', enc.encode(String(passcode)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, 256);
    return timingSafeEqualBytes(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

/** AIza...1234 — never log or return the plaintext key. */
export function maskApiKey(key) {
  const k = String(key || '');
  if (k.length < 12) return '***';
  return `${k.slice(0, 4)}...${k.slice(-4)}`;
}

// ---- API key sealing helpers (secret = SETTINGS_ENCRYPTION_KEY || SESSION_SECRET) ----

export function settingsSecret(env) {
  const s = (env && (env.SETTINGS_ENCRYPTION_KEY || env.SESSION_SECRET)) || '';
  return typeof s === 'string' && s.length >= MIN_ENCRYPTION_SECRET_LEN ? s : null;
}

function legacySettingsSecret(env) {
  return (env && (env.SETTINGS_ENCRYPTION_KEY || env.SESSION_SECRET)) || null;
}

export async function sealApiKey(env, key, userId = null) {
  const secret = settingsSecret(env);
  if (!secret) {
    const mode = String((env && env.AUTH_MODE) || 'access').trim().toLowerCase();
    if (mode !== 'single') {
      throw new HttpError(
        500,
        'Server encryption key (SETTINGS_ENCRYPTION_KEY or SESSION_SECRET, min 16 chars) is required in access/entra mode'
      );
    }
    return `plain:${key}`;
  }
  return encryptAtRest(key, secret, secretAadForUser(userId));
}

/** Returns plaintext key or null when it cannot be recovered. */
export async function openApiKey(env, stored, userId = null) {
  if (!stored) return null;
  if (stored.startsWith('plain:')) {
    const mode = String((env && env.AUTH_MODE) || 'access').trim().toLowerCase();
    return mode === 'single' ? (stored.slice(6) || null) : null;
  }
  const secret = stored.startsWith('enc:v2:') ? settingsSecret(env) : legacySettingsSecret(env);
  if (!secret) return null;
  try {
    return await decryptAtRest(stored, secret, secretAadForUser(userId));
  } catch {
    return null;
  }
}
