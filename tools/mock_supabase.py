"""In-memory stand-in for the parts of Supabase FinTrack uses (DEV/TEST ONLY).

Implements Auth (signup, password + refresh-token grants, logout, password change)
and the `vaults` table with the same row-level rules as supabase/schema.sql.
Used by `python tools/serve.py --mock`; never deploy this.
"""
import json
import secrets
import threading
import time
import uuid
from urllib.parse import parse_qs, urlparse

MOCK_KEY = "dev-mock-publishable-key-not-a-secret"
ACCESS_TTL = 3600

_lock = threading.Lock()
_users = {}      # email -> {"id", "password"}
_access = {}     # token -> (uid, expires_at)
_refresh = {}    # token -> uid
_vaults = {}     # uid -> {"vault", "version", "updated_at"}


def _session(uid, email):
    access, refresh = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    _access[access] = (uid, time.time() + ACCESS_TTL)
    _refresh[refresh] = uid
    return 200, {"access_token": access, "token_type": "bearer", "expires_in": ACCESS_TTL,
                 "refresh_token": refresh, "user": {"id": uid, "email": email}}


def _err(status, code):
    return status, {"code": status, "error_code": code, "msg": code}


def _uid_from(headers):
    auth = headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    entry = _access.get(auth[7:])
    if not entry or entry[1] < time.time():
        return None
    return entry[0]


def _eq(qs, name):
    v = qs.get(name, [None])[0]
    return v[3:] if v and v.startswith("eq.") else None


# ---- mock of supabase/functions/account (same rules: PIN lockout, recovery codes) ----
_profiles = {}   # username -> {"uid", "pin", "email", "dk", "failed", "locked_until", "code", "code_fails", "last_rec"}
_outbox = {}     # email -> last recovery code ("sent" email, readable via /__mock/outbox)

import base64
import re

_USER_RE = re.compile(r"^[a-z][a-z0-9_.]{2,19}$")
_PIN_RE = re.compile(r"^\d{6}$")


def _fn_err(status, code, **extra):
    return status, {"error": code, **extra}


def _issue(p, username):
    status, s = _session(p["uid"], p["email"])
    return 200, {"session": {k: s[k] for k in ("access_token", "refresh_token", "expires_in", "user")}, "dk": p["dk"], "username": username}


def _account(data, headers):
    action = data.get("action")
    u = str(data.get("username", "")).strip().lower()
    if action in ("register", "login", "recover_start", "recover_finish") and not _USER_RE.match(u):
        return _fn_err(400, "bad_username")
    if action == "register":
        pin, email = str(data.get("pin", "")), str(data.get("email", "")).strip().lower()
        if not _PIN_RE.match(pin):
            return _fn_err(400, "bad_pin")
        if u in _profiles:
            return _fn_err(409, "taken")
        if email in _users:
            return _fn_err(409, "email_taken")
        uid = str(uuid.uuid4())
        _users[email] = {"id": uid, "password": secrets.token_urlsafe(24)}
        _profiles[u] = {"uid": uid, "pin": pin, "email": email, "dk": base64.b64encode(secrets.token_bytes(32)).decode(),
                        "failed": 0, "locked_until": 0, "code": None, "code_fails": 0, "last_rec": 0}
        return _issue(_profiles[u], u)
    if action == "login":
        p = _profiles.get(u)
        if not p:
            return _fn_err(401, "invalid")
        if p["locked_until"] > time.time():
            return _fn_err(429, "locked", wait=int(p["locked_until"] - time.time()) + 1)
        if secrets.compare_digest(p["pin"], str(data.get("pin", ""))):
            p["failed"], p["locked_until"] = 0, 0
            return _issue(p, u)
        p["failed"] += 1
        if p["failed"] >= 5:
            p["locked_until"] = time.time() + min(86400, 300 * 2 ** (p["failed"] - 5))
        return _fn_err(401, "invalid")
    if action == "change_pin":
        uid = _uid_from(headers)
        p = next((p for p in _profiles.values() if p["uid"] == uid), None)
        if not uid or not p:
            return _fn_err(401, "session")
        if not secrets.compare_digest(p["pin"], str(data.get("pin", ""))):
            return _fn_err(401, "invalid")
        if not _PIN_RE.match(str(data.get("new_pin", ""))):
            return _fn_err(400, "bad_pin")
        p["pin"], p["failed"], p["locked_until"] = data["new_pin"], 0, 0
        return 200, {"ok": True}
    if action == "recover_start":
        p = _profiles.get(u)
        email = str(data.get("email", "")).strip().lower()
        if p and p["email"] == email and time.time() - p["last_rec"] > 60:
            p["code"], p["code_fails"], p["last_rec"] = f"{secrets.randbelow(10**6):06d}", 0, time.time()
            _outbox[email] = p["code"]
        return 200, {"ok": True}
    if action == "recover_finish":
        p = _profiles.get(u)
        if not p or p["email"] != str(data.get("email", "")).strip().lower():
            return _fn_err(401, "bad_code")
        if p["code_fails"] >= 5:
            return _fn_err(429, "too_many_codes")
        if not p["code"] or not secrets.compare_digest(p["code"], str(data.get("code", ""))):
            p["code_fails"] += 1
            return _fn_err(401, "bad_code")
        if not _PIN_RE.match(str(data.get("new_pin", ""))):
            return _fn_err(400, "bad_pin")
        p["pin"], p["code"], p["failed"], p["locked_until"] = data["new_pin"], None, 0, 0
        return _issue(p, u)
    return _fn_err(400, "bad_action")


def handle(method, raw_path, headers, body):
    """Returns (status, payload) or None if the path is not a mock route."""
    url = urlparse(raw_path)
    path, qs = url.path, parse_qs(url.query)
    if path == "/__mock/outbox" and method == "GET":
        return 200, dict(_outbox)          # test helper: the "emails" the mock has sent
    if path == "/functions/v1/account" and method == "POST":
        if headers.get("apikey") != MOCK_KEY:
            return _err(401, "no_api_key")
        try:
            data = json.loads(body) if body else {}
        except ValueError:
            return _fn_err(400, "bad_json")
        with _lock:
            return _account(data, headers)
    if not (path.startswith("/auth/v1/") or path.startswith("/rest/v1/")):
        return None
    if headers.get("apikey") != MOCK_KEY:
        return _err(401, "no_api_key")
    try:
        data = json.loads(body) if body else {}
    except ValueError:
        return _err(400, "bad_json")

    with _lock:
        if path == "/auth/v1/signup" and method == "POST":
            email, pw = str(data.get("email", "")).lower(), str(data.get("password", ""))
            if not email or len(pw) < 6:
                return _err(422, "weak_password")
            if email in _users:
                return _err(422, "user_already_exists")
            uid = str(uuid.uuid4())
            _users[email] = {"id": uid, "password": pw}
            return _session(uid, email)

        if path == "/auth/v1/token" and method == "POST":
            grant = qs.get("grant_type", [""])[0]
            if grant == "password":
                u = _users.get(str(data.get("email", "")).lower())
                if not u or not secrets.compare_digest(u["password"], str(data.get("password", ""))):
                    return _err(400, "invalid_credentials")
                return _session(u["id"], str(data["email"]).lower())
            if grant == "refresh_token":
                uid = _refresh.pop(str(data.get("refresh_token", "")), None)
                if not uid:
                    return _err(400, "refresh_token_not_found")
                email = next((e for e, u in _users.items() if u["id"] == uid), "")
                return _session(uid, email)
            return _err(400, "unsupported_grant_type")

        uid = _uid_from(headers)

        if path == "/auth/v1/logout" and method == "POST":
            return 204, None

        if path == "/auth/v1/user" and method == "PUT":
            if not uid:
                return _err(401, "bad_jwt")
            for u in _users.values():
                if u["id"] == uid:
                    u["password"] = str(data.get("password", ""))
            return 200, {"id": uid}

        if path == "/rest/v1/rpc/delete_my_account" and method == "POST":
            if not uid:
                return _err(401, "bad_jwt")
            for e in [e for e, u in _users.items() if u["id"] == uid]:
                del _users[e]
            for name in [n for n, p in _profiles.items() if p["uid"] == uid]:
                del _profiles[name]
            _vaults.pop(uid, None)
            return 204, None

        if path == "/rest/v1/vaults":
            if not uid:
                return _err(401, "bad_jwt")
            if method == "GET":
                want = _eq(qs, "user_id")
                row = _vaults.get(uid) if want == uid else None   # RLS: own row only
                return 200, ([{"vault": row["vault"], "version": row["version"]}] if row else [])
            if method == "POST":
                if data.get("user_id") != uid:
                    return _err(403, "42501")
                if uid in _vaults:
                    return _err(409, "23505")
                v = data.get("vault") or {}
                if v.get("app") != "fintrack" or "ct" not in v or "iv" not in v:
                    return _err(400, "23514")
                _vaults[uid] = {"vault": v, "version": int(data.get("version", 1))}
                return 201, [{"user_id": uid, **_vaults[uid]}]
            if method == "PATCH":
                want, ver = _eq(qs, "user_id"), _eq(qs, "version")
                row = _vaults.get(uid)
                if want != uid or not row or (ver is not None and int(ver) != row["version"]):
                    return 200, []
                row["vault"] = data.get("vault", row["vault"])
                row["version"] = int(data.get("version", row["version"] + 1))
                return 200, [{"user_id": uid, **row}]
        return _err(404, "not_found")


def debug_state():
    """Test helper: lets a test bump a vault version to simulate another device."""
    return _vaults
