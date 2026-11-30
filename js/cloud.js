// Minimal Supabase client (Auth + PostgREST) using fetch — no SDK.
// Only ciphertext vaults and derived login secrets ever leave the device.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const URL_OK = /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(SUPABASE_URL) ||
  (SUPABASE_URL !== '' && SUPABASE_URL === globalThis.location?.origin); // same-origin dev mock
export const enabled = URL_OK && typeof SUPABASE_KEY === 'string' && SUPABASE_KEY.length >= 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class CloudError extends Error {
  constructor(kind, status = 0) {
    super(kind);
    this.kind = kind; // offline | auth | exists | rate | disabled | confirm | session | conflict | server | locked
    this.status = status;
  }
}

async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
  if (!enabled) throw new CloudError('disabled');
  if (navigator.onLine === false) throw new CloudError('offline');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await fetch(SUPABASE_URL + path, {
      method,
      signal: ctrl.signal,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new CloudError('offline');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) {
    const code = String(data?.error_code || data?.error || data?.code || '');
    if (res.status === 429 || code.startsWith('over_')) throw new CloudError('rate', res.status);
    if (code === 'user_already_exists' || code === 'email_exists') throw new CloudError('exists', res.status);
    if (code === 'invalid_credentials' || code === 'invalid_grant') throw new CloudError('auth', res.status);
    if (code === 'signup_disabled') throw new CloudError('disabled', res.status);
    if (code === 'email_not_confirmed') throw new CloudError('confirm', res.status);
    if (res.status === 409) throw new CloudError('conflict', res.status);
    if (res.status === 401 || res.status === 403) throw new CloudError('session', res.status);
    throw new CloudError('server', res.status);
  }
  return data;
}

function toSession(d) {
  if (!d?.access_token || !d?.refresh_token || !UUID.test(d?.user?.id || '')) {
    // Sign-up without a session means "Confirm email" is still switched on in Supabase.
    throw new CloudError(d?.id || d?.user ? 'confirm' : 'server');
  }
  const ttl = Number.isFinite(d.expires_in) ? d.expires_in : 3600;
  return { access: d.access_token, refresh: d.refresh_token, exp: Date.now() + ttl * 1000, uid: d.user.id };
}

const assertUid = (uid) => { if (!UUID.test(uid)) throw new CloudError('server'); return uid; };

export const signUp = async (email, secret) => toSession(await call('/auth/v1/signup', { method: 'POST', body: { email, password: secret } }));
export const signIn = async (email, secret) => toSession(await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: secret } }));

export async function refresh(refreshToken) {
  try {
    return toSession(await call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: refreshToken } }));
  } catch (e) {
    if (e.kind === 'auth' || (e.kind === 'server' && e.status === 400)) throw new CloudError('session', e.status);
    throw e;
  }
}

export const signOut = (token) => call('/auth/v1/logout', { method: 'POST', token }).catch(() => {});
export const setPassword = (token, secret) => call('/auth/v1/user', { method: 'PUT', token, body: { password: secret } });

export async function getVault(token, uid) {
  const rows = await call(`/rest/v1/vaults?select=vault,version&user_id=eq.${assertUid(uid)}`, { token });
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function insertVault(token, uid, vault) {
  const rows = await call('/rest/v1/vaults', {
    method: 'POST', token, body: { user_id: assertUid(uid), vault, version: 1 }, headers: { Prefer: 'return=representation' },
  });
  return rows[0];
}

// Optimistic concurrency: only updates if the server still has `version`. Returns null on conflict.
export async function updateVault(token, uid, vault, version, force = false) {
  if (!Number.isInteger(version) || version < 1) throw new CloudError('server');
  const filter = force ? '' : `&version=eq.${version}`;
  const rows = await call(`/rest/v1/vaults?user_id=eq.${assertUid(uid)}${filter}`, {
    method: 'PATCH', token, headers: { Prefer: 'return=representation' },
    body: { vault, version: version + 1, updated_at: new Date().toISOString() },
  });
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export const deleteAccount = (token) => call('/rest/v1/rpc/delete_my_account', { method: 'POST', token, body: {} });
