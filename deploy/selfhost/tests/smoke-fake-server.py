#!/usr/bin/env python3
"""Fake stack for scripts.test.sh (smoke.sh): one local HTTP server that plays the
public API, Keycloak and the GitHub Pages frontend. Never touches the network.

  smoke-fake-server.py PORT_FILE FLAGS_FILE REPO_DIR

Healthy by default. FLAGS_FILE (read on every request) holds one flag per line to
break one thing at a time: missing_page=<page>, wildcard, issuer_mismatch,
admin_open, protected_open, no_csp, csp_inline, no_api_hsts, no_pages_hsts, cors_wildcard,
ready_503, no_spanish, reg_open, no_token_cors, logout_noop, no_nosniff.
Agent token exchange (client tplan-agent-runtime, secret FAKE-AGENT-SECRET): xchg_off, xchg_widen, xchg_narrow
(tplan:write asked is dropped instead of refused), xchg_long, xchg_other_sub.
Transient network failure: transient=N drops (closes without answering) the first N requests to
/api/health/ready, then answers normally; N=99 never answers. GET /__reset clears the counters and
GET /__hits?p=<path> answers how many requests that path got (to prove which ones were retried).
Admin gate (KC_ADMIN_VIA_TAILSCALE=true, A3): kc_gated = a healthy gated proxy (requests that look like the
tailnet-only admin listener, i.e. a Host of a name with a port such as smoke.example.test:9443, get the admin
paths with Tailscale-User-Login: owner@example.test; the public URL and the public local proxy answer 404
whatever the header); faults: spoof_accepted (a forged header works from the "public" side), public_gate
(the public local proxy, i.e. X-Forwarded-Proto without that Host, honours the owner header: the old
pre-A3 behaviour), gate_denies_owner (the owner header is refused on the admin listener),
master_iss_public (the master realm's issuer is still the public URL: its Frontend URL was not set).
admin_open also covers it.

FAKE_SELFHOST=1 plays the kit's own frontend (FRONTEND_MODE=selfhost): the pages are served at the
root of the same origin as /api and /auth, with the proxy's cache and security headers. Extra
flags then: no_immutable, no_frame_ancestors, spa_fallback, sw_cached, missing_extra,
no_extra_cors. FAKE_EXTRA_URLS (space separated, "https://host/path/") are the other frontends
registered in the realm and allowed by CORS (the old Pages site).
Login: user smoke@example.test, password Sup3r-S3cret-PW. Writes its port to PORT_FILE.
"""
import base64, hashlib, html, json, os, re, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT_FILE, FLAGS_FILE, REPO = sys.argv[1:4]
REALM = "japan-trip"
USER, PASSWORD = "smoke@example.test", "Sup3r-S3cret-PW"
KEYCLOAK_TS = os.environ.get("FAKE_KEYCLOAK_TS", os.path.join(REPO, "frontend/src/auth/keycloak.ts"))
MSG = os.path.join(REPO, "keycloak/themes/japan-trip/login/messages")
SELFHOST = os.environ.get("FAKE_SELFHOST") == "1"
EXTRA_URLS = os.environ.get("FAKE_EXTRA_URLS", "").split()
BASE_PATH = "" if SELFHOST else "/tplan"
STATE = {"hits": {}, "dropped": 0, "challenge": "", "state": "", "redirect": "", "codes": {}, "refresh": {}, "revoked": set(), "access": set(), "n": 0}
LOCK = threading.Lock()


def jwt(claims, sig):
    return "%s.%s.%s" % (b64(b'{"alg":"RS256","typ":"JWT"}'), b64(json.dumps(claims).encode()), sig)


def flags():
    try:
        with open(FLAGS_FILE) as f:
            return {l.strip() for l in f if l.strip()}
    except OSError:
        return set()


def prop(lang, key):
    with open(os.path.join(MSG, f"messages_{lang}.properties"), encoding="utf-8") as f:
        for line in f:
            if line.startswith(key + "="):
                return line.split("=", 1)[1].strip()
    return ""


def pages():
    m = re.search(r"LOGIN_REDIRECT_PAGES\s*=\s*\[([^\]]*)\]", open(KEYCLOAK_TS).read())
    return re.findall(r"['\"]([^'\"]+)['\"]", m.group(1))


def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):  # quiet
        pass

    def origin(self):
        return f"http://127.0.0.1:{self.server.server_port}"

    def send(self, code, body="", ctype="application/json", headers=None):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def form_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return {k: v[0] for k, v in parse_qs(self.rfile.read(n).decode()).items()}

    def api_headers(self, f):
        h = {"Content-Security-Policy": "default-src 'none'", "X-Content-Type-Options": "nosniff"}
        if "no_api_hsts" not in f:
            h["Strict-Transport-Security"] = "max-age=31536000"
        o = self.headers.get("Origin")
        if "cors_wildcard" in f:
            h["Access-Control-Allow-Origin"] = "*"
        elif o and (o == self.origin() or (o in {re.match(r"https://[^/]+", u).group(0) for u in EXTRA_URLS} and "no_extra_cors" not in f)):
            h["Access-Control-Allow-Origin"] = o
        return h

    # ---- routing -----------------------------------------------------------------
    def do_OPTIONS(self):
        self.route("OPTIONS")

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def route(self, method):
        f, u = flags(), urlparse(self.path)
        path, q = u.path, {k: v[0] for k, v in parse_qs(u.query).items()}
        if path == "/__reset":
            with LOCK:
                STATE["hits"].clear(); STATE["dropped"] = 0
            return self.send(200, "ok", "text/plain")
        if path == "/__hits":
            with LOCK:
                return self.send(200, str(STATE["hits"].get(q.get("p", ""), 0)), "text/plain")
        with LOCK:
            STATE["hits"][path] = STATE["hits"].get(path, 0) + 1
            limit = max([int(x.split("=", 1)[1]) for x in f if x.startswith("transient=")] or [0])
            drop = path == "/api/health/ready" and STATE["dropped"] < limit
            if drop:
                STATE["dropped"] += 1
        if drop:  # close without an answer: curl reports "empty reply" (exit 52, code 000)
            self.close_connection = True
            return
        if path.startswith("/api/"):
            return self.api(method, path[4:], f)
        if path.startswith("/auth/"):
            return self.kc(method, path[5:], q, f)
        if path.startswith(BASE_PATH + "/"):
            return self.pages(path[len(BASE_PATH) + 1:] or "index.html", f)
        self.send(404, "Not found", "text/plain")

    def api(self, method, path, f):
        h = self.api_headers(f)
        if method == "OPTIONS":
            h["Access-Control-Allow-Methods"] = "GET, POST"
            return self.send(204, "", headers=h)
        if path == "/health":
            return self.send(200, '{"status":"ok"}', headers=h)
        if path == "/health/ready":
            if "ready_503" in f:
                return self.send(503, '{"status":"db_unreachable"}', headers=h)
            return self.send(200, '{"status":"ready"}', headers=h)
        if path in ("/trips", "/users/me", "/suggestions", "/geocode"):
            auth = self.headers.get("Authorization", "")
            with LOCK:
                valid = auth.startswith("Bearer ") and auth[7:] in STATE["access"]
            if "protected_open" in f and path == "/trips":
                return self.send(200, '{"data":[]}', headers=h)
            if not valid:
                return self.send(401, '{"error":"unauthorized"}', headers=h)
            return self.send(200, '{"data":[]}', headers=h)
        self.send(404, "{}", headers=h)

    def login_page(self, f, lang, error=False, step="username"):
        es = "no_spanish" not in f and lang.lower().startswith("es")
        title = html.escape(prop("es" if es else "en", "jpSignInTitle"))
        field = '<input name="username"/>' if step == "username" else '<input name="password" type="password"/>'
        err = "<p>Invalid username or password.</p>" if error else ""
        action = html.escape(f"{self.origin()}/auth/realms/{REALM}/login-actions/authenticate?session_code=sc&tab_id=t", quote=True)
        return (f'<html><body><h1>{title}</h1>{err}<form id="kc-form-login" action="{action}" method="post">'
                f"{field}</form></body></html>")

    def kc(self, method, path, q, f):
        realm = f"/realms/{REALM}"
        if path == "/admin/" or path.startswith("/admin/") or path.startswith("/realms/master"):
            owner = self.headers.get("Tailscale-User-Login") == "owner@example.test"
            local = self.headers.get("X-Forwarded-Proto") is not None
            host = self.headers.get("Host", "")
            tailnet = re.search(r":[0-9]+$", host) is not None and not host.startswith("127.0.0.1")
            if owner and ("spoof_accepted" in f
                          or ("public_gate" in f and local and not tailnet)
                          or ("kc_gated" in f and tailnet and "gate_denies_owner" not in f)):
                if path == "/realms/master/.well-known/openid-configuration":
                    # The master realm's Frontend URL set (the default fake) or not (master_iss_public).
                    base = "https://smoke.example.test" if "master_iss_public" in f else "https://" + host
                    return self.send(200, json.dumps({"issuer": base + "/auth/realms/master"}))
                return self.send(200, "<html>Keycloak admin console</html>", "text/html")
            if "admin_open" in f and path.startswith("/admin/"):
                return self.send(200, "<html>Keycloak admin console</html>", "text/html")
            return self.send(404, "Not found", "text/plain")
        if path == realm + "/.well-known/openid-configuration":
            iss = f"{self.origin()}/auth{realm}"
            shown = "https://other.example/auth" + realm if "issuer_mismatch" in f else iss
            return self.send(200, json.dumps({"issuer": shown, "token_endpoint": iss + "/protocol/openid-connect/token"}))
        oidc = realm + "/protocol/openid-connect"
        if path == oidc + "/auth":
            return self.authorize(q, f)
        if path == oidc + "/registrations":
            return self.send(302, "", headers={"Location": f"{self.origin()}/auth{realm}/login-actions/registration"})
        if path == realm + "/login-actions/registration":
            if "reg_open" in f:
                return self.send(200, '<form><input name="email"/></form>', "text/html")
            return self.send(400, "<html>Registration not allowed</html>", "text/html")
        if path == realm + "/login-actions/authenticate" and method == "POST":
            return self.authenticate(f)
        if path == oidc + "/token" and method == "POST":
            return self.token(f)
        if path == oidc + "/logout" and method == "POST":
            b = self.form_body()
            with LOCK:
                if "logout_noop" not in f:
                    STATE["revoked"].add(b.get("refresh_token"))
            return self.send(204, "")
        self.send(404, "Not found", "text/plain")

    def authorize(self, q, f):
        ru = q.get("redirect_uri", "")
        ok = ru in {f"{self.origin()}{BASE_PATH}/{p}" for p in pages() if f"missing_page={p}" not in f}
        if "missing_extra" not in f:
            ok = ok or ru in {u + p for u in EXTRA_URLS for p in pages()}
        if "wildcard" in f and ru.startswith(self.origin()) or "wildcard" in f and ru.startswith("https://evil.example"):
            ok = True
        if q.get("client_id") != "japan-trip-frontend" or q.get("code_challenge_method") != "S256" or not q.get("state"):
            ok = False
        if not ok:
            return self.send(400, "<html><h1>We are sorry...</h1><p>Invalid parameter: redirect_uri</p></html>", "text/html")
        with LOCK:
            STATE.update(challenge=q.get("code_challenge", ""), state=q.get("state", ""), redirect=ru)
        self.send(200, self.login_page(f, self.headers.get("Accept-Language", "")), "text/html; charset=utf-8",
                  {"Set-Cookie": "AUTH_SESSION_ID=abc; Path=/; Secure; HttpOnly"})

    def authenticate(self, f):
        b = self.form_body()
        if "username" in b:  # step 1 of the username-first flow
            if b["username"] != USER:
                return self.send(200, self.login_page(f, "en", error=True), "text/html")
            STATE["user_ok"] = True
            if "password" not in b:
                return self.send(200, self.login_page(f, "en", step="password"), "text/html")
        elif not STATE.get("user_ok"):
            return self.send(200, self.login_page(f, "en", error=True), "text/html")
        if b["password"] != PASSWORD:
            return self.send(200, self.login_page(f, "en", error=True, step="password"), "text/html")
        with LOCK:
            STATE["n"] += 1
            code = f"FAKECODE{STATE['n']}"
            STATE["codes"][code] = (STATE["challenge"], STATE["redirect"])
            loc = f"{STATE['redirect']}?state={STATE['state']}&session_state=s&code={code}"
        self.send(302, "", headers={"Location": loc})

    def token(self, f):
        b = self.form_body()
        h = {} if "no_token_cors" in f else {"Access-Control-Allow-Origin": self.headers.get("Origin", "")}
        with LOCK:
            if b.get("grant_type") == "authorization_code":
                chal, ru = STATE["codes"].pop(b.get("code", ""), (None, None))
                good = chal is not None and ru == b.get("redirect_uri") and \
                    b64(hashlib.sha256(b.get("code_verifier", "").encode()).digest()) == chal
            elif b.get("grant_type") == "refresh_token":
                good = b.get("refresh_token") in STATE["refresh"] and b["refresh_token"] not in STATE["revoked"]
            elif b.get("grant_type") == "urn:ietf:params:oauth:grant-type:token-exchange":
                return self.exchange(b, f)
            else:
                good = False
            if not good:
                return self.send(400, '{"error":"invalid_grant"}', headers=h)
            STATE["n"] += 1
            # JWT-shaped (the agent check reads sub); the signature segment keeps the literal marker the leak tests grep.
            at, rt = jwt({"sub": "smoke-sub", "azp": "japan-trip-frontend"}, f"FAKE-ACCESS-TOKEN-{STATE['n']}"), f"FAKE-REFRESH-TOKEN-{STATE['n']}"
            STATE["access"].add(at)
            STATE["refresh"][rt] = True
        self.send(200, json.dumps({"access_token": at, "refresh_token": rt, "token_type": "Bearer"}), headers=h)

    def exchange(self, b, f):
        """Keycloak's standard token exchange for the agent's client (called with LOCK held). Faults: xchg_off (the
        client's switch is off), xchg_widen (tplan:write granted when asked), xchg_long (an hour-long token),
        xchg_other_sub (a token for someone else)."""
        auth = self.headers.get("Authorization", "")
        if auth != "Basic " + base64.b64encode(b"tplan-agent-runtime:FAKE-AGENT-SECRET").decode():
            return self.send(401, '{"error":"unauthorized_client"}')
        if "xchg_off" in f:
            return self.send(403, '{"error":"access_denied"}')
        if b.get("subject_token") not in STATE["access"] or b.get("audience") != "japan-trip-api":
            return self.send(400, '{"error":"invalid_request"}')
        asked = b.get("scope", "").split()
        if any(x not in ("tplan:read", "tplan:write") for x in asked):
            return self.send(400, '{"error":"invalid_scope"}')
        granted = [x for x in asked if x == "tplan:read" or "xchg_widen" in f]
        if "tplan:write" in asked and "xchg_widen" not in f and "xchg_narrow" not in f:
            return self.send(400, '{"error":"invalid_scope"}')
        STATE["n"] += 1
        iat = 1800000000
        tok = jwt({"iss": f"{self.origin()}/auth/realms/{REALM}", "sub": "someone-else" if "xchg_other_sub" in f else "smoke-sub",
                   "azp": "tplan-agent-runtime", "aud": ["japan-trip-api"], "scope": " ".join(["profile"] + granted),
                   "iat": iat, "exp": iat + (3600 if "xchg_long" in f else 300)}, f"FAKE-DELEGATED-{STATE['n']}")
        self.send(200, json.dumps({"access_token": tok, "token_type": "Bearer",
                                   "issued_token_type": "urn:ietf:params:oauth:token-type:access_token"}))

    def pages(self, page, f):
        h = {}
        if "no_pages_hsts" not in f:
            h["Strict-Transport-Security"] = "max-age=31556952"
        if "no_nosniff" not in f:
            h["X-Content-Type-Options"] = "nosniff"
        if SELFHOST:
            return self.selfhost_page(page, f, h)
        if page not in pages() and page != "index.html":
            return self.send(404, "Not found", "text/html", h)
        csp = "default-src 'none'; script-src 'self' 'sha256-abc'; style-src 'self'"
        if "csp_inline" in f:
            csp = "default-src 'none'; script-src 'self' 'unsafe-inline'"
        meta = "" if "no_csp" in f else f'<meta http-equiv="Content-Security-Policy" content="{html.escape(csp)}">'
        self.send(200, f"<!doctype html><html><head>{meta}<title>{page}</title></head><body></body></html>", "text/html", h)

    def selfhost_page(self, page, f, h):
        """The kit's proxy: html and sw/manifest revalidated, hashed assets immutable, no SPA fallback."""
        if page == "assets/index-abc123.js":
            h["Cache-Control"] = "no-cache" if "no_immutable" in f else "public, max-age=31536000, immutable"
            return self.send(200, "export const x = 1;", "text/javascript; charset=utf-8", h)
        if page in ("sw.js", "manifest.json"):
            h["Cache-Control"] = "public, max-age=86400" if "sw_cached" in f else "no-cache"
            return self.send(200, "{}" if page.endswith("json") else "//sw", "application/json" if page.endswith("json") else "text/javascript", h)
        if page not in pages() and page != "index.html" and page != "silent-check-sso.html":
            if "spa_fallback" not in f:
                return self.send(404, "Not found", "text/plain", h)
            page = "index.html"
        h["Cache-Control"] = "no-cache"
        if "no_frame_ancestors" not in f:
            h["Content-Security-Policy"] = "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"
        csp = "default-src 'none'; script-src 'self' 'sha256-abc'; style-src 'self'"
        if "csp_inline" in f:
            csp = "default-src 'none'; script-src 'self' 'unsafe-inline'"
        meta = "" if "no_csp" in f else f'<meta http-equiv="Content-Security-Policy" content="{html.escape(csp)}">'
        self.send(200, f'<!doctype html><html><head>{meta}<title data-i18n="site.brand">{page}</title><script type="module" crossorigin src="/assets/index-abc123.js"></script></head><body></body></html>', "text/html", h)


srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(PORT_FILE, "w") as fh:
    fh.write(str(srv.server_port))
srv.serve_forever()
