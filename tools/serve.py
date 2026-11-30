"""Local dev server for FinTrack (standard library only).

Windows often maps .js to text/plain, which browsers refuse to run as a module,
so MIME types are set explicitly. Also sends the security headers a production
host should send. Binds to localhost only.

Usage:
  python tools/serve.py [port]           # serve the app as-is
  python tools/serve.py [port] --mock    # also fake the Supabase API in memory (testing only)
"""
import http.server
import json
import socketserver
import sys
from functools import partial
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mock_supabase  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
PORT = int(ARGS[0]) if ARGS else 8765
MOCK = "--mock" in sys.argv
MAX_BODY = 10 * 1024 * 1024

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
    "connect-src 'self' https://*.supabase.co; manifest-src 'self'; worker-src 'self'; object-src 'none'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".html": "text/html",
        ".json": "application/json",
        ".webmanifest": "application/manifest+json",
        ".svg": "image/svg+xml",
        ".png": "image/png",
    }

    def end_headers(self):
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def list_directory(self, path):  # no directory listings
        self.send_error(404)
        return None

    def _send(self, status, payload, ctype="application/json"):
        body = b"" if payload is None else (payload if isinstance(payload, bytes) else json.dumps(payload).encode())
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _mock(self, method):
        if not MOCK:
            return False
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self._send(413, {"error_code": "too_large"})
            return True
        body = self.rfile.read(length) if length else b""
        result = mock_supabase.handle(method, self.path, self.headers, body)
        if result is None:
            return False
        self._send(*result)
        return True

    def do_GET(self):
        if MOCK and self.path.split("?")[0] == "/js/config.js":
            # Point the app at this same origin, where the mock API lives.
            js = (f"export const SUPABASE_URL = location.origin;\n"
                  f"export const SUPABASE_KEY = '{mock_supabase.MOCK_KEY}';\n").encode()
            self._send(200, js, "text/javascript")
            return
        if not self._mock("GET"):
            super().do_GET()

    def do_POST(self):
        if not self._mock("POST"):
            self.send_error(405)

    def do_PATCH(self):
        if not self._mock("PATCH"):
            self.send_error(405)

    def do_PUT(self):
        if not self._mock("PUT"):
            self.send_error(405)


if __name__ == "__main__":
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    socketserver.ThreadingTCPServer.daemon_threads = True
    with socketserver.ThreadingTCPServer(("127.0.0.1", PORT), partial(Handler, directory=str(ROOT))) as httpd:
        print(f"FinTrack on http://localhost:{PORT}" + ("  [mock Supabase ON - testing only]" if MOCK else ""))
        httpd.serve_forever()
