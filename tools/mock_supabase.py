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


def handle(method, raw_path, headers, body):
    """Returns (status, payload) or None if the path is not a mock route."""
    url = urlparse(raw_path)
    path, qs = url.path, parse_qs(url.query)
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
                if v.get("app") != "fintrack" or "ct" not in v:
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
