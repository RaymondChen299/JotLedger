// Web Crypto helpers: at-rest secret encryption, passphrase-protected vault, API key masking.
import { bytesToBase64, base64ToBytes } from './utils.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const VAULT_FORMAT = 'jotledger-vault-v1';
export const VAULT_ITERATIONS = 310000; // produced/consumed by the browser (public/vault-crypto.js)
// Worker-side PBKDF2 is capped far below the browser value: more iterations risk Workers CPU limit (error 1102).
export const MAX_WORKER_PBKDF2_ITERATIONS = 100000;

async function keyFromSecret(secret) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(String(secret)));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** AES-256-GCM with key = SHA-256(secret). Output: enc:v1:<iv_b64>:<ct_b64> */
export async function encryptAtRest(plaintext, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFromSecret(secret), enc.encode(plaintext));
  return `enc:v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

export async function decryptAtRest(encoded, secret) {
  const m = /^enc:v1:([^:]+):([^:]+)$/.exec(String(encoded || ''));
  if (!m) throw new Error('Unsupported ciphertext format');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(m[1]) }, await keyFromSecret(secret), base64ToBytes(m[2]));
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
  return env.SETTINGS_ENCRYPTION_KEY || env.SESSION_SECRET || null;
}

export async function sealApiKey(env, key) {
  const secret = settingsSecret(env);
  return secret ? encryptAtRest(key, secret) : `plain:${key}`;
}

/** Returns plaintext key or null when it cannot be recovered. */
export async function openApiKey(env, stored) {
  if (!stored) return null;
  if (stored.startsWith('plain:')) return stored.slice(6) || null;
  const secret = settingsSecret(env);
  if (!secret) return null;
  try {
    return await decryptAtRest(stored, secret);
  } catch {
    return null;
  }
}
