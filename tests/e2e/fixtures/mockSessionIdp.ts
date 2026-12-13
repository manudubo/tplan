import * as http from 'node:http';
import type { BrowserContext, Page, Request } from '@playwright/test';
import { REFRESH_SESSION_ENDED_BODY, authorizeFragment, fakeTokenResponse, idpContract } from './contracts';
import { fulfillRedirect } from './redirect';

/**
 * A small STATEFUL fake of the Keycloak endpoints keycloak-js uses, for session-lifecycle specs
 * (tests/e2e/session-lifecycle.spec.ts). Unlike mockKeycloakLoggedIn/Out (a fixed answer per
 * page), the SSO session here is one flag shared by every tab of the context, like the real
 * Keycloak cookie. Every answer is built from contracts/idp-fidelity.json (fixtures/contracts.ts),
 * which contract-idp.spec.ts proves against a real Keycloak and fake-fidelity.spec.ts against this fake:
 *
 *   alive = true   authorize (silent or top-level) answers with a code, refresh works,
 *                  the logout endpoint ends the session and redirects back
 *   alive = false  prompt=none answers login_required, refresh answers 400 invalid_grant,
 *                  a normal authorize request shows a "login page" and stays there
 *
 * `down = true` makes every request fail like an unreachable host. Behaviour verified against a
 * real Keycloak 26.6.1 in docs/design/SESSION-MANAGEMENT.md. The app is built with
 * VITE_KEYCLOAK_URL=http://localhost:8080 (the CI build).
 *
 * Transport: Playwright routes (`route.fulfill`) everywhere, except where `webkitNeedsServer` is
 * passed and the engine is WebKit: there the same answers are served by a real HTTP server on
 * localhost:8080, because Playwright's WebKit stops routing requests to the fake origin once the
 * page has made a top-level round trip through it (see session-lifecycle.spec.ts).
 */

export interface SessionIdp {
  alive: boolean;
  down: boolean;
  /** The hidden silent-check iframe always answers login_required (a top-level request still sees the session). */
  silentCheckBlind: boolean;
  /** Milliseconds every authorize request (the silent check, a top-level prompt=none) waits before it is answered. */
  authLatencyMs: number;
  /** Access token lifetime in seconds (short values make keycloak-js refresh soon). */
  tokenLifetimeS: number;
  /** Top-level Keycloak navigations seen, e.g. "auth?prompt=none", "registrations", "logout". */
  navigations: string[];
  refreshRequests: number;
  /** Last logout request's query parameters. */
  logoutParams: URLSearchParams | null;
  /** Finish a login the app started with a top-level navigation: session alive, back to the app. */
  completeLogin(page: Page, authorizeUrl: URL): Promise<void>;
}

const KC = /:8080\//;
const IDP_PORT = 8080;
/** How long a test waits for another test to release the port before failing. */
const PORT_WAIT_MS = 90_000;

const isTopLevel = (r: Request): boolean => r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame();

/** What the fake needs to know about a request, whatever carried it (a Playwright route or a socket). */
interface IdpRequest {
  method: string;
  url: URL;
  origin: string | undefined;
  postData: string;
  /** A navigation of the top-level page (as opposed to the hidden silent-check iframe or a fetch). */
  topLevel: boolean;
}

type IdpAnswer =
  | { kind: 'abort' }
  | { kind: 'redirect'; location: string }
  | { kind: 'body'; status?: number; headers?: Record<string, string>; contentType?: string; body: string };

const html = (body: string, status?: number): IdpAnswer => ({ kind: 'body', status, contentType: 'text/html', body });

/** The fake's whole behaviour, independent of how requests reach it. */
function answer(idp: SessionIdp, req: IdpRequest): IdpAnswer {
  const url = req.url;
  if (idp.down) return { kind: 'abort' };
  const cors = {
    'access-control-allow-origin': req.origin ?? '*',
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type, authorization',
  };
  if (req.method === 'OPTIONS') return { kind: 'body', status: 204, headers: cors, body: '' };
  const endpoint = url.pathname.split('/openid-connect/')[1] ?? url.pathname.split('/').pop() ?? '';

  if (url.pathname.endsWith('/3p-cookies/step1.html')) {
    return html('<script>parent.postMessage("supported","*")</script>');
  }

  // Account REST API: the passkey campaign counts the user's passkeys before enrolling one
  // (countCredentials). A fresh account has none.
  if (url.pathname.endsWith('/account/credentials')) {
    return {
      kind: 'body',
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify([{ type: 'webauthn-passwordless', userCredentialMetadatas: [] }]),
    };
  }

  if (endpoint === 'auth' || endpoint === 'registrations' || endpoint === 'logout') {
    if (req.topLevel) {
      const prompt = url.searchParams.get('prompt');
      idp.navigations.push(endpoint + (prompt ? `?prompt=${prompt}` : ''));
    }
  }

  if (endpoint === 'auth') {
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const issuer = `${url.origin}/realms/japan-trip`;
    const back = (outcome: Parameters<typeof authorizeFragment>[1]): IdpAnswer =>
      ({ kind: 'redirect', location: `${redirectUri}#${authorizeFragment(url, outcome, issuer)}` });
    // The real Keycloak refuses a request without the S256 challenge before anything else.
    if (url.searchParams.get('code_challenge_method') !== idpContract.authorize.pkceMethod) return back({ kind: 'login_required' });
    // A browser whose hidden iframe cannot answer: the silent check says "no session" although the
    // SSO cookie is alive, while the top-level request still sees it.
    if (idp.silentCheckBlind && !req.topLevel) return back({ kind: 'login_required' });
    if (idp.alive) return back({ kind: 'code', sid: 's1', code: nonce });
    if (url.searchParams.get('prompt') === 'none') return back({ kind: 'login_required' });
    return html('<!doctype html><title>Fake Keycloak</title><h1 id="mock-kc">Fake Keycloak login</h1>');
  }

  if (endpoint === 'registrations') {
    return html('<!doctype html><title>Fake Keycloak</title><h1 id="mock-kc-registration">Fake Keycloak registration</h1>');
  }

  if (endpoint === 'logout') {
    idp.logoutParams = url.searchParams;
    const back = url.searchParams.get('post_logout_redirect_uri');
    const confirmation = html('<h1>Do you want to log out?</h1>', idpContract.logout.noParamsStatus);
    if (!back) return confirmation;
    // Only URIs registered on the client are honoured (terraform post_logout_uris: <origin><base>index.html and <origin>/).
    if (!/^http:\/\/localhost:\d+(\/tplan\/index\.html|\/)$/.test(back)) {
      return html('<h1>Invalid redirect uri</h1>', idpContract.logout.unregisteredRedirectStatus);
    }
    // Without id_token_hint a live session is NOT ended silently: Keycloak asks the user first.
    if (idp.alive && !url.searchParams.get('id_token_hint')) return confirmation;
    idp.alive = false;
    const target = new URL(back);
    const state = url.searchParams.get('state');
    if (state) target.searchParams.set('state', state);
    return { kind: 'redirect', location: target.href };
  }

  if (endpoint === 'token') {
    const body = new URLSearchParams(req.postData);
    const refresh = body.get('grant_type') === 'refresh_token';
    if (refresh) idp.refreshRequests++;
    if (refresh && !idp.alive) {
      return { kind: 'body', status: idpContract.refresh.sessionEnded.status, headers: cors, contentType: 'application/json', body: REFRESH_SESSION_ENDED_BODY };
    }
    return {
      kind: 'body',
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify(fakeTokenResponse({
        iss: `${url.origin}/realms/japan-trip`, sub: 'session-user-1', sid: 's1',
        name: 'Session User', preferred_username: 'session', email: 'session@example.test',
        lifetimeS: idp.tokenLifetimeS,
        // The authorization code is the nonce (see 'auth'); a refresh keeps the original one.
        ...(refresh ? {} : { nonce: body.get('code') ?? '' }),
      })),
    };
  }

  return { kind: 'body', status: 404, headers: cors, body: '' };
}

/**
 * Serve the fake on a real local HTTP server at the port the build bakes in (localhost:8080).
 * The CI job runs no Keycloak, so the port is free unless another test holds it: tests that need
 * it queue for it (workers run in parallel). A port that stays taken fails with a clear message.
 * The server lives as long as the context.
 */
async function serveOnPort(idp: SessionIdp, context: BrowserContext): Promise<void> {
  const server = http.createServer((incoming, res) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (c: Buffer) => chunks.push(c));
    incoming.on('end', async () => {
      if (idp.authLatencyMs > 0 && (incoming.url ?? '').includes('/openid-connect/auth')) {
        await new Promise((resolve) => setTimeout(resolve, idp.authLatencyMs));
      }
      const a = answer(idp, {
        method: incoming.method ?? 'GET',
        url: new URL(incoming.url ?? '/', `http://localhost:${IDP_PORT}`),
        origin: incoming.headers.origin,
        postData: Buffer.concat(chunks).toString('utf8'),
        topLevel: incoming.headers['sec-fetch-mode'] === 'navigate' && incoming.headers['sec-fetch-dest'] === 'document',
      });
      if (a.kind === 'abort') return void incoming.socket.destroy();
      if (a.kind === 'redirect') {
        res.writeHead(302, { location: a.location });
        return void res.end();
      }
      res.writeHead(a.status ?? 200, { ...(a.contentType ? { 'content-type': a.contentType } : {}), ...a.headers });
      res.end(a.body);
    });
  });
  const deadline = Date.now() + PORT_WAIT_MS;
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(IDP_PORT);
      });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > deadline) {
        throw new Error(
          `mockSessionIdp: cannot bind the fake Keycloak to port ${IDP_PORT} (${(e as Error).message}). `
          + 'The app is built with VITE_KEYCLOAK_URL=http://localhost:8080; stop whatever else listens there (a local Keycloak?).',
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  context.on('close', () => {
    server.closeAllConnections();
    server.close();
  });
}

export async function mockSessionIdp(
  target: Page | BrowserContext,
  init: Partial<Pick<SessionIdp, 'alive' | 'tokenLifetimeS' | 'silentCheckBlind' | 'authLatencyMs'>> & {
    /** Serve from a real HTTP server on WebKit (flows with a top-level round trip through the IdP). */
    webkitNeedsServer?: boolean;
  } = {},
): Promise<SessionIdp> {
  const idp: SessionIdp = {
    alive: init.alive ?? false,
    down: false,
    silentCheckBlind: init.silentCheckBlind ?? false,
    authLatencyMs: init.authLatencyMs ?? 0,
    tokenLifetimeS: init.tokenLifetimeS ?? 300,
    navigations: [],
    refreshRequests: 0,
    logoutParams: null,
    async completeLogin(page, authorizeUrl) {
      idp.alive = true;
      const redirectUri = authorizeUrl.searchParams.get('redirect_uri');
      if (!redirectUri || !authorizeUrl.searchParams.get('state')) throw new Error(`not an authorize request: ${authorizeUrl.href}`);
      const nonce = authorizeUrl.searchParams.get('nonce') ?? '';
      await page.goto(`${redirectUri}#${authorizeFragment(authorizeUrl, { kind: 'code', sid: 's1', code: nonce }, `${authorizeUrl.origin}/realms/japan-trip`)}`);
    },
  };

  const context = 'newPage' in target ? target : target.context();
  if (init.webkitNeedsServer && context.browser()?.browserType().name() === 'webkit') {
    await serveOnPort(idp, context);
    return idp;
  }

  await target.route(KC, async (route) => {
    const req = route.request();
    if (idp.authLatencyMs > 0 && req.url().includes('/openid-connect/auth')) {
      await new Promise((resolve) => setTimeout(resolve, idp.authLatencyMs));
    }
    const a = answer(idp, {
      method: req.method(),
      url: new URL(req.url()),
      origin: req.headers()['origin'],
      postData: req.postData() ?? '',
      topLevel: isTopLevel(req),
    });
    if (a.kind === 'abort') return route.abort('connectionrefused');
    if (a.kind === 'redirect') return fulfillRedirect(route, a.location);
    return route.fulfill({ status: a.status, headers: a.headers, contentType: a.contentType, body: a.body });
  });

  return idp;
}
