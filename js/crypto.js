// Client-side encryption for the data vault.
// AES-256-GCM with a key derived from the user's passcode via PBKDF2-SHA256.
// SECURITY-DEVIATION: Argon2id is preferred by policy, but browsers expose only PBKDF2 natively
// and this app ships with zero third-party dependencies. 600,000 iterations follows OWASP 2023
// guidance for PBKDF2-HMAC-SHA256.

export const ITERATIONS = 600_000;
const MIN_ITER = 100_000;
const MAX_ITER = 5_000_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const newSalt = () => crypto.getRandomValues(new Uint8Array(16));

export async function deriveKey(passcode, salt, iterations = ITERATIONS) {
  if (!Number.isInteger(iterations) || iterations < MIN_ITER || iterations > MAX_ITER) {
    throw new Error('Unsupported key-derivation settings');
  }
  const base = await crypto.subtle.importKey('raw', enc.encode(passcode), 'PBKDF2', false, ['deriveKey']);
  // Non-extractable key: it can be used for encrypt/decrypt but never read back out.
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// ---- Account data key (cloud mode) ----
// Each account has a random 256-bit data key (DK). The vault is encrypted with it.
// On the device the DK is stored wrapped with a key derived from the user's PIN.
export async function importDK(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error('Bad data key');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// Vault envelope v2: encrypted directly with the data key (no KDF fields).
export async function sealDK(key, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(data))));
  return { app: 'fintrack', v: 2, alg: 'A256GCM', iv: toB64(iv), ct: toB64(ct) };
}

export async function wrapDK(pin, raw) {
  const salt = newSalt();
  const key = await deriveKey(pin, salt, ITERATIONS);
  return seal(key, salt, ITERATIONS, { dk: toB64(raw) });
}

// Throws if the PIN is wrong.
export async function unwrapDK(pin, wrapped) {
  const key = await deriveKey(pin, fromB64(wrapped.salt), wrapped.iterations);
  const { dk } = await unseal(key, wrapped);
  return fromB64(dk);
}

export async function seal(key, salt, iterations, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12)); // fresh IV for every save
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(data)))
  );
  return { app: 'fintrack', v: 1, kdf: 'PBKDF2-SHA256', iterations, salt: toB64(salt), iv: toB64(iv), ct: toB64(ct) };
}

// Throws if the key is wrong or the data was tampered with (GCM authentication).
export async function unseal(key, vault) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(vault.iv) }, key, fromB64(vault.ct));
  return JSON.parse(dec.decode(pt));
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isDKVault(v) {
  return !!v && typeof v === 'object' && v.app === 'fintrack' && v.v === 2 && v.alg === 'A256GCM' &&
    typeof v.iv === 'string' && B64.test(v.iv) && v.iv.length <= 32 &&
    typeof v.ct === 'string' && B64.test(v.ct);
}

// Shape check for passcode-encrypted vaults (device-only mode, backups, wrapped keys).
export function isVault(v) {
  return !!v && typeof v === 'object' &&
    v.app === 'fintrack' && v.v === 1 && v.kdf === 'PBKDF2-SHA256' &&
    Number.isInteger(v.iterations) && v.iterations >= MIN_ITER && v.iterations <= MAX_ITER &&
    typeof v.salt === 'string' && B64.test(v.salt) && v.salt.length <= 64 &&
    typeof v.iv === 'string' && B64.test(v.iv) && v.iv.length <= 32 &&
    typeof v.ct === 'string' && B64.test(v.ct);
}
