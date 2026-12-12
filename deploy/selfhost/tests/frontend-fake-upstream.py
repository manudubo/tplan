#!/usr/bin/env python3
"""Fake backend / Keycloak for frontend-static.test.sh (stdlib only, loopback only).

    frontend-fake-upstream.py NAME PORT_FILE LOG_FILE

Binds a free port on 127.0.0.1, writes it to PORT_FILE and answers every request with a small JSON
document naming itself (header X-Upstream: NAME) and echoing what the proxy forwarded: path, method,
Host, X-Forwarded-Proto/-Host/-Port/-For and Tailscale-User-Login ("tsl", must always be empty behind the proxy). Special cases:

    /api/missing              404 JSON (an upstream 404 must reach the client untouched)
    /internal/signup-gate     200, and the call is appended to LOG_FILE (the sign-up gate was asked)
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NAME, PORT_FILE, LOG_FILE = sys.argv[1], sys.argv[2], sys.argv[3]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _answer(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        status = 404 if self.path.startswith("/api/missing") else 200
        if self.path.startswith("/internal/signup-gate"):
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write("gate %s\n" % self.headers.get("X-Signup-Client", ""))
        body = json.dumps({
            "upstream": NAME,
            "path": self.path,
            "method": self.command,
            "host": self.headers.get("Host", ""),
            "xfp": self.headers.get("X-Forwarded-Proto", ""),
            "xfh": self.headers.get("X-Forwarded-Host", ""),
            "xfport": self.headers.get("X-Forwarded-Port", ""),
            "xff": self.headers.get("X-Forwarded-For", ""),
            "tsl": self.headers.get("Tailscale-User-Login", ""),
        }).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Upstream", NAME)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_GET = do_POST = do_HEAD = do_PUT = do_DELETE = do_OPTIONS = _answer

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(PORT_FILE, "w", encoding="utf-8") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
