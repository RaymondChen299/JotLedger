// Web Crypto helpers: at-rest secret encryption, passphrase-protected vault, API key masking.
import { bytesToBase64, base64ToBytes } from './utils.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const VAULT_FORMAT = 'jotledger-vault-v1';
export const VAULT_ITERATIONS = 310000;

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

/** PBKDF2-SHA256 (310k) -> AES-256-GCM envelope. */
export async function encryptVault(obj, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passphraseKey(passphrase, salt, VAULT_ITERATIONS);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return {
    format: VAULT_FORMAT, encrypted: true, kdf: 'PBKDF2-SHA256', iterations: VAULT_ITERATIONS,
    salt_b64: bytesToBase64(salt), iv_b64: bytesToBase64(iv), ciphertext_b64: bytesToBase64(new Uint8Array(ct)),
  };
}

/** Throws on wrong passphrase / tampered data. */
export async function decryptVault(envelope, passphrase) {
  if (!envelope || envelope.format !== VAULT_FORMAT || envelope.encrypted !== true) throw new Error('Not an encrypted vault');
  const iterations = Number(envelope.iterations);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 2000000) throw new Error('Bad iterations');
  const key = await passphraseKey(passphrase, base64ToBytes(envelope.salt_b64), iterations);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(envelope.iv_b64) }, key, base64ToBytes(envelope.ciphertext_b64));
  return JSON.parse(dec.decode(pt));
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
