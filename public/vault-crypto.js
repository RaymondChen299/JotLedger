// Browser/Node Web Crypto vault helpers (zero dependencies).
// Envelope format is identical to the historical Worker-side one:
//   { format: 'jotledger-vault-v1', encrypted: true, kdf: 'PBKDF2-SHA256', iterations, salt_b64, iv_b64, ciphertext_b64 }
// The plaintext inside is JSON.stringify({ exported_at, data }). Passphrases never leave the browser.
export const VAULT_FORMAT = 'jotledger-vault-v1';
export const VAULT_ITERATIONS = 310000;
const MAX_CLIENT_ITERATIONS = 2000000;

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromB64(s) {
  const bin = atob(String(s));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function deriveKey(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypt a vault payload object ({ exported_at, data }) into the encrypted envelope. */
export async function encryptVaultClient(vaultObj, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, VAULT_ITERATIONS);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(vaultObj)));
  return {
    format: VAULT_FORMAT, encrypted: true, kdf: 'PBKDF2-SHA256', iterations: VAULT_ITERATIONS,
    salt_b64: toB64(salt), iv_b64: toB64(iv), ciphertext_b64: toB64(new Uint8Array(ct)),
  };
}

/** Decrypt an envelope. Throws Error('Wrong passphrase or corrupted vault') on failure. */
export async function decryptVaultClient(envelope, passphrase) {
  if (!envelope || envelope.format !== VAULT_FORMAT || envelope.encrypted !== true) throw new Error('Not an encrypted vault');
  const iterations = Number(envelope.iterations);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > MAX_CLIENT_ITERATIONS) throw new Error('Unsupported iteration count');
  try {
    const key = await deriveKey(passphrase, fromB64(envelope.salt_b64), iterations);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(envelope.iv_b64) }, key, fromB64(envelope.ciphertext_b64));
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error('Wrong passphrase or corrupted vault');
  }
}

if (typeof globalThis !== 'undefined') globalThis.JotVault = { encryptVaultClient, decryptVaultClient, VAULT_ITERATIONS, VAULT_FORMAT };
