// FinTrack account service (Supabase Edge Function "account").
// Handles everything that needs server-side secrets: sign-up, PIN login with lockout,
// PIN change and email recovery. No third-party imports — Deno + WebCrypto + fetch only.
//
// Required secret:  ESCROW_KEY  (base64 of 32 random bytes; set in Edge Functions -> Secrets)
// Optional secrets: SB_SECRET_KEY (if SUPABASE_SERVICE_ROLE_KEY is not provided automatically)
//                   ALLOWED_ORIGINS (comma list; default https://shubhamp10.github.io)
//                   REGISTRATION_OPEN ("false" to stop new sign-ups)
// Deploy with "Verify JWT" OFF: login and sign-up are called before the user has a session.

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ESCROW_B64 = Deno.env.get("ESCROW_KEY") ?? "";
const ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "https://shubhamp10.github.io").split(",").map((s) => s.trim());
const REGISTRATION_OPEN = (Deno.env.get("REGISTRATION_OPEN") ?? "true") !== "false";

const USERNAME_RE = /^[a-z][a-z0-9_.]{2,19}$/;
const PIN_RE = /^\d{6}$/;
const CODE_RE = /^\d{6,10}$/;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;

class ApiError extends Error {
  constructor(public status: number, public code: string, public extra: Record<string, unknown> = {}) { super(code); }
}

// ---------------------------------------------------------------- crypto helpers
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

let escrowKey: CryptoKey | null = null;
async function getEscrowKey() {
  if (!escrowKey) {
    const raw = unb64(ESCROW_B64);
    if (raw.length !== 32) throw new Error("ESCROW_KEY must be 32 bytes, base64");
    escrowKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  return escrowKey;
}
async function seal(bytes: Uint8Array) {
  const iv = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getEscrowKey(), bytes));
  return `${b64(iv)}.${b64(ct)}`;
}
async function open(s: string) {
  const [iv, ct] = s.split(".");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await getEscrowKey(), unb64(ct)));
}

// ---------------------------------------------------------------- Supabase helpers
const svcHeaders = () => ({
  apikey: SERVICE,
  "Content-Type": "application/json",
  ...(SERVICE.startsWith("eyJ") ? { Authorization: `Bearer ${SERVICE}` } : {}),
});

async function req(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SB_URL}${path}`, { ...init, headers: { ...svcHeaders(), ...(init.headers ?? {}) } });
  const text = await res.text();
  let data: any = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  return { ok: res.ok, status: res.status, data };
}

async function rpc(name: string, args: Record<string, unknown>) {
  const r = await req(`/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${name} failed: ${r.status} ${JSON.stringify(r.data)?.slice(0, 200)}`);
  return r.data;
}

async function passwordGrant(email: string, secret: string) {
  const r = await req("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password: secret }) });
  if (!r.ok) throw new Error(`token grant failed: ${r.status}`);
  return r.data;
}

const sessionOut = (s: any) => ({
  access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, user: { id: s.user?.id },
});

async function emailOf(uid: string) {
  const r = await req(`/auth/v1/admin/users/${uid}`);
  if (!r.ok || !r.data?.email) throw new Error(`admin get user failed: ${r.status}`);
  return r.data.email as string;
}

async function userFromJwt(token: string) {
  const r = await req("/auth/v1/user", { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok || !r.data?.id) throw new ApiError(401, "session");
  return r.data.id as string;
}

// Signs in as the user with the server-held auth secret and returns session + data key.
async function issue(uid: string, authEnc: string, escrowEnc: string) {
  const secret = new TextDecoder().decode(await open(authEnc));
  const dk = await open(escrowEnc);
  const session = await passwordGrant(await emailOf(uid), secret);
  return { session: sessionOut(session), dk: b64(dk) };
}

// ---------------------------------------------------------------- input checks
const str = (v: unknown) => (typeof v === "string" ? v : "");
function username(v: unknown) {
  const u = str(v).trim().toLowerCase();
  if (!USERNAME_RE.test(u)) throw new ApiError(400, "bad_username");
  return u;
}
function pin(v: unknown) {
  const p = str(v);
  if (!PIN_RE.test(p)) throw new ApiError(400, "bad_pin");
  return p;
}
function email(v: unknown) {
  const e = str(v).trim().toLowerCase();
  if (e.length > 254 || !EMAIL_RE.test(e)) throw new ApiError(400, "bad_email");
  return e;
}

// ---------------------------------------------------------------- actions
async function register(b: any) {
  if (!REGISTRATION_OPEN) throw new ApiError(403, "closed");
  const u = username(b.username), p = pin(b.pin), e = email(b.email);
  if (await rpc("fn_username_taken", { p_username: u })) throw new ApiError(409, "taken");
  const secret = b64(rand(32));
  const dk = rand(32);
  const created = await req("/auth/v1/admin/users", {
    method: "POST",
    body: JSON.stringify({ email: e, password: secret, email_confirm: true }),
  });
  if (!created.ok) {
    const code = String(created.data?.error_code ?? created.data?.code ?? "");
    if (created.status === 422 || code === "email_exists" || code === "user_already_exists") throw new ApiError(409, "email_taken");
    throw new Error(`create user failed: ${created.status}`);
  }
  const uid = created.data.id as string;
  try {
    await rpc("fn_create_profile", { p_user: uid, p_username: u, p_pin: p, p_auth: await seal(new TextEncoder().encode(secret)), p_escrow: await seal(dk) });
  } catch (err) {
    await req(`/auth/v1/admin/users/${uid}`, { method: "DELETE" }); // undo half-made account
    if (String(err).includes("23505")) throw new ApiError(409, "taken");
    throw err;
  }
  const session = await passwordGrant(e, secret);
  return { session: sessionOut(session), dk: b64(dk), username: u };
}

async function login(b: any) {
  const u = username(b.username), p = pin(b.pin);
  const rows = await rpc("fn_check_pin", { p_username: u, p_pin: p });
  const r = rows?.[0];
  if (r?.status === "locked") throw new ApiError(429, "locked", { wait: r.wait_seconds });
  if (r?.status !== "ok") throw new ApiError(401, "invalid");
  return { ...(await issue(r.user_id, r.auth_secret_enc, r.escrow_enc)), username: u };
}

async function changePin(b: any, token: string) {
  const uid = await userFromJwt(token);
  const p = pin(b.pin), np = pin(b.new_pin);
  const prof = (await rpc("fn_profile_by_user", { p_user: uid }))?.[0];
  if (!prof) throw new ApiError(404, "no_profile");
  const rows = await rpc("fn_check_pin", { p_username: prof.username, p_pin: p });
  const r = rows?.[0];
  if (r?.status === "locked") throw new ApiError(429, "locked", { wait: r.wait_seconds });
  if (r?.status !== "ok" || r.user_id !== uid) throw new ApiError(401, "invalid");
  await rpc("fn_set_pin", { p_user: uid, p_pin: np });
  return { ok: true };
}

async function recoverStart(b: any) {
  const u = username(b.username), e = email(b.email);
  const status = await rpc("fn_recovery_start", { p_username: u, p_email: e });
  if (status === "ok") {
    const r = await req("/auth/v1/recover", { method: "POST", body: JSON.stringify({ email: e }) });
    if (!r.ok) console.error("recover email failed", r.status);
  }
  // Same answer whether or not the details matched, so this can't be used to probe accounts.
  return { ok: true };
}

async function recoverFinish(b: any) {
  const u = username(b.username), e = email(b.email), np = pin(b.new_pin);
  const code = str(b.code).trim();
  if (!CODE_RE.test(code)) throw new ApiError(400, "bad_code");
  if ((await rpc("fn_recovery_failures", { p_username: u })) >= 5) throw new ApiError(429, "too_many_codes");
  const v = await req("/auth/v1/verify", { method: "POST", body: JSON.stringify({ type: "recovery", email: e, token: code }) });
  if (!v.ok || !v.data?.user?.id) {
    await rpc("fn_recovery_fail", { p_username: u });
    throw new ApiError(401, "bad_code");
  }
  const uid = v.data.user.id as string;
  const prof = (await rpc("fn_profile_by_user", { p_user: uid }))?.[0];
  if (!prof || prof.username !== u) throw new ApiError(401, "bad_code");
  await rpc("fn_set_pin", { p_user: uid, p_pin: np });
  return { ...(await issue(uid, prof.auth_secret_enc, prof.escrow_enc)), username: u };
}

// ---------------------------------------------------------------- HTTP
function cors(origin: string | null) {
  const allow = origin && ORIGINS.includes(origin) ? origin : ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

Deno.serve(async (request) => {
  const headers = { ...cors(request.headers.get("Origin")), "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (request.method !== "POST") return reply(405, { error: "method" });
  if (!SB_URL || !SERVICE || !ESCROW_B64) {
    console.error("missing configuration: SUPABASE_URL / service key / ESCROW_KEY");
    return reply(500, { error: "server_config" });
  }
  try {
    const text = await request.text();
    if (text.length > 4096) throw new ApiError(413, "too_large");
    const b = JSON.parse(text || "{}");
    const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    switch (b.action) {
      case "register": return reply(200, await register(b));
      case "login": return reply(200, await login(b));
      case "change_pin": return reply(200, await changePin(b, token));
      case "recover_start": return reply(200, await recoverStart(b));
      case "recover_finish": return reply(200, await recoverFinish(b));
      default: throw new ApiError(400, "bad_action");
    }
  } catch (err) {
    if (err instanceof ApiError) return reply(err.status, { error: err.code, ...err.extra });
    if (err instanceof SyntaxError) return reply(400, { error: "bad_json" });
    console.error("account function error:", String(err).slice(0, 300)); // never logs PINs or secrets
    return reply(500, { error: "server" });
  }
});
