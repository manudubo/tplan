#!/usr/bin/env node
/**
 * Tampered access tokens against the LOCAL API (audit 2026-12-12, README item 3: alg, kid, iss, aud, typ, signature).
 * Node built-ins only. Status: escrito, sin correr contra un stack (the unit test runs against a fake server).
 *
 *   node scripts/verify/tamper-token.mjs pubkey --jwks <certs url> --token-file <file>   > realm-pub.pem
 *   node scripts/verify/tamper-token.mjs forge  --token-file <file> --pem <pem> --out-dir <dir>
 *   node scripts/verify/tamper-token.mjs probe  --api <origin> --token-file <file> --dir <dir>
 *   node scripts/verify/tamper-token.mjs wait-expiry --token-file <file>   sleeps until the token's exp has passed
 *
 * forge writes one file per mode (<mode>.jwt, mode 600) built from a real access token of the local test user:
 *   alg-none            header alg "none", no signature
 *   key-confusion       header alg HS256, HMAC-SHA256 keyed with the realm's RSA public key (PEM text)
 *   stripped-signature  the real header and payload, signature removed
 *   expired             exp an hour ago (real signature, so it no longer matches)
 *   wrong-audience      aud "not-this-api" (real signature, so it no longer matches)
 *   wrong-issuer        iss of another realm (real signature, so it no longer matches)
 * The last three only prove the signature check. Their validly SIGNED twins (expired-signed, wrong-audience-signed,
 * wrong-issuer-signed) come from the real Keycloak and are fetched by local-verify.sh into the same directory.
 *
 * probe calls GET <api>/api/users/me once with the untouched token (expects 200), once with no Authorization header
 * and once per *.jwt file in <dir> (expects 401 for every one). It prints mode, status and verdict, never a token,
 * and exits 1 when any answer differs from the expectation.
 */
import { createHmac, createPublicKey } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertLocalUrl } from './local-target.mjs';

export const FORGED_MODES = Object.freeze([
  'alg-none',
  'key-confusion',
  'stripped-signature',
  'expired',
  'wrong-audience',
  'wrong-issuer',
]);

const json64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');

export function decode(token) {
  const parts = String(token).trim().split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1]) throw new Error('not a compact JWS (header.payload.signature)');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  return { header, payload, parts };
}

export function forge(token, mode, { publicKeyPem, now = Math.floor(Date.now() / 1000) } = {}) {
  const { header, payload, parts } = decode(token);
  switch (mode) {
    case 'alg-none':
      return `${json64({ ...header, alg: 'none' })}.${parts[1]}.`;
    case 'key-confusion': {
      if (!publicKeyPem) throw new Error('key-confusion needs the realm public key (PEM)');
      const h = json64({ ...header, alg: 'HS256' });
      const sig = createHmac('sha256', publicKeyPem).update(`${h}.${parts[1]}`).digest('base64url');
      return `${h}.${parts[1]}.${sig}`;
    }
    case 'stripped-signature':
      return `${parts[0]}.${parts[1]}.`;
    case 'expired':
      return `${parts[0]}.${json64({ ...payload, exp: now - 3600, iat: now - 7200 })}.${parts[2]}`;
    case 'wrong-audience':
      return `${parts[0]}.${json64({ ...payload, aud: 'not-this-api' })}.${parts[2]}`;
    case 'wrong-issuer':
      return `${parts[0]}.${json64({ ...payload, iss: 'http://localhost:1/realms/not-this-realm' })}.${parts[2]}`;
    default:
      throw new Error(`unknown mode ${mode}`);
  }
}

/** The PEM (SPKI) of the realm signing key that signed `token` (matched by kid). */
export function publicKeyPemFor(jwks, token) {
  const { header } = decode(token);
  const jwk = (jwks?.keys ?? []).find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new Error('no RSA key with the token kid in the JWKS');
  return createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
}

export async function status(api, token) {
  const headers = token === null ? {} : { authorization: `Bearer ${token}` };
  const res = await fetch(new URL('/api/users/me', api), { headers, redirect: 'manual' });
  await res.arrayBuffer();
  return res.status;
}

/** Rows of { mode, expected, got, ok }; `got` is null when the file held no token. */
export async function probe(api, controlToken, dir) {
  assertLocalUrl(api, '--api');
  const rows = [];
  const check = async (mode, token, expected) => {
    const got = token === undefined ? null : await status(api, token);
    rows.push({ mode, expected, got, ok: got === expected });
  };
  await check('control (untouched token)', controlToken.trim(), 200);
  await check('no Authorization header', null, 401);
  const files = readdirSync(dir).filter((f) => f.endsWith('.jwt')).sort();
  for (const f of files) {
    const t = readFileSync(join(dir, f), 'utf8').trim();
    await check(f.replace(/\.jwt$/, ''), t === '' || t === 'null' ? undefined : t, 401);
  }
  return rows;
}

/** Milliseconds until `token` is expired for a verifier that refuses exp <= now (plus a 2 s margin). */
export function msUntilExpired(token, nowMs = Date.now()) {
  const { exp } = decode(token).payload;
  if (typeof exp !== 'number') throw new Error('token has no exp');
  return Math.max(0, exp * 1000 + 2000 - nowMs);
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

function need(a, ...keys) {
  for (const k of keys) if (!a[k]) throw new Error(`missing --${k}`);
}

async function main([cmd, ...rest]) {
  const a = args(rest);
  if (cmd === 'pubkey') {
    need(a, 'jwks', 'token-file');
    assertLocalUrl(a.jwks, '--jwks');
    const res = await fetch(a.jwks);
    if (!res.ok) throw new Error(`JWKS answered ${res.status}`);
    process.stdout.write(publicKeyPemFor(await res.json(), readFileSync(a['token-file'], 'utf8')));
    return 0;
  }
  if (cmd === 'forge') {
    need(a, 'token-file', 'pem', 'out-dir');
    const token = readFileSync(a['token-file'], 'utf8');
    const publicKeyPem = readFileSync(a.pem, 'utf8');
    mkdirSync(a['out-dir'], { recursive: true, mode: 0o700 });
    for (const mode of FORGED_MODES) {
      const file = join(a['out-dir'], `${mode}.jwt`);
      writeFileSync(file, `${forge(token, mode, { publicKeyPem })}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      console.log(`forged ${mode}`);
    }
    return 0;
  }
  if (cmd === 'probe') {
    need(a, 'api', 'token-file', 'dir');
    const rows = await probe(a.api, readFileSync(a['token-file'], 'utf8'), a.dir);
    for (const r of rows) {
      const got = r.got === null ? 'no token' : String(r.got);
      console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.mode.padEnd(28)} expected ${r.expected}  got ${got}`);
    }
    return rows.every((r) => r.ok) ? 0 : 1;
  }
  if (cmd === 'wait-expiry') {
    need(a, 'token-file');
    const ms = msUntilExpired(readFileSync(a['token-file'], 'utf8'));
    console.log(`waiting ${Math.ceil(ms / 1000)} s for the token to expire`);
    await new Promise((r) => setTimeout(r, ms));
    return 0;
  }
  throw new Error('usage: tamper-token.mjs pubkey|forge|probe|wait-expiry ... (see the header of this file)');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`tamper-token: ${err.message}`);
      process.exit(2);
    },
  );
}
