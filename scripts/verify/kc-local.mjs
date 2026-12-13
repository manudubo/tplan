#!/usr/bin/env node
/**
 * The few calls the verification kit makes to the THROWAWAY local Keycloak of the real stack
 * (scripts/ci/local-real-stack.sh or keycloak-flow.sh). Status: escrito, sin correr contra un Keycloak.
 *
 *   node scripts/verify/kc-local.mjs master-token  --out <file>   token of the master admin (another issuer)
 *   node scripts/verify/kc-local.mjs client-token  --out <file>   client_credentials token of the worker client
 *   node scripts/verify/kc-local.mjs set-lifespan  <seconds> --save <file>   realm access-token lifespan, old value saved
 *   node scripts/verify/kc-local.mjs restore-lifespan --from <file>
 *
 * Environment (the run env of the real stack): KEYCLOAK_URL, KEYCLOAK_REALM (japan-trip), KC_MASTER_ADMIN_PASSWORD_FILE,
 * KC_ADMIN_CLIENT_ID and KC_ADMIN_CLIENT_SECRET. KEYCLOAK_URL must be local (local-target.mjs). Secrets are read from
 * the environment or the password file, sent only in request bodies, and never printed; tokens go to mode-600 files.
 *
 * set-lifespan exists because the realm's access tokens live 5 minutes and a Schemathesis run takes longer: the
 * real-stack specs change the same setting in the same throwaway realm and restore it (realStack.ts
 * setAccessTokenLifespan). Never point this at a Keycloak that holds real users.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertLocalUrl } from './local-target.mjs';

function config(env = process.env) {
  const kc = assertLocalUrl((env.KEYCLOAK_URL ?? '').replace(/\/+$/, ''), 'KEYCLOAK_URL');
  return { kc, realm: env.KEYCLOAK_REALM || 'japan-trip', env };
}

async function tokenRequest(url, form) {
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams(form) });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 200 || typeof body.access_token !== 'string') throw new Error(`token endpoint answered ${res.status}`);
  return body.access_token;
}

export async function masterToken(cfg = config()) {
  const file = cfg.env.KC_MASTER_ADMIN_PASSWORD_FILE;
  if (!file) throw new Error('KC_MASTER_ADMIN_PASSWORD_FILE is not set');
  return tokenRequest(`${cfg.kc}/realms/master/protocol/openid-connect/token`, {
    grant_type: 'password',
    client_id: 'admin-cli',
    username: 'admin',
    password: readFileSync(file, 'utf8').trim(),
  });
}

export async function clientToken(cfg = config()) {
  const { KC_ADMIN_CLIENT_ID: id, KC_ADMIN_CLIENT_SECRET: secret } = cfg.env;
  if (!id || !secret) throw new Error('KC_ADMIN_CLIENT_ID and KC_ADMIN_CLIENT_SECRET must be set');
  return tokenRequest(`${cfg.kc}/realms/${encodeURIComponent(cfg.realm)}/protocol/openid-connect/token`, {
    grant_type: 'client_credentials',
    client_id: id,
    client_secret: secret,
  });
}

async function realmCall(cfg, method, data) {
  const res = await fetch(`${cfg.kc}/admin/realms/${encodeURIComponent(cfg.realm)}`, {
    method,
    headers: { authorization: `Bearer ${await masterToken(cfg)}`, ...(data ? { 'content-type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!res.ok) throw new Error(`admin ${method} realm answered ${res.status}`);
  return method === 'GET' ? res.json() : null;
}

/** Sets the lifespan and returns the previous value. */
export async function setLifespan(seconds, cfg = config()) {
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 3600) throw new Error('lifespan must be 60..3600 seconds');
  const previous = (await realmCall(cfg, 'GET')).accessTokenLifespan;
  await realmCall(cfg, 'PUT', { accessTokenLifespan: seconds });
  return previous;
}

export async function restoreLifespan(previous, cfg = config()) {
  await realmCall(cfg, 'PUT', { accessTokenLifespan: previous });
}

function writeSecret(file, value) {
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

const opt = (argv, name) => {
  const i = argv.indexOf(name);
  if (i < 0 || !argv[i + 1]) throw new Error(`missing ${name}`);
  return argv[i + 1];
};

async function main(argv) {
  const [cmd] = argv;
  if (cmd === 'master-token') {
    writeSecret(opt(argv, '--out'), await masterToken());
    return 'master admin token written';
  }
  if (cmd === 'client-token') {
    writeSecret(opt(argv, '--out'), await clientToken());
    return 'worker client token written';
  }
  if (cmd === 'set-lifespan') {
    const previous = await setLifespan(Number(argv[1]));
    writeFileSync(opt(argv, '--save'), `${previous}\n`);
    return `access-token lifespan ${argv[1]} s (was ${previous} s)`;
  }
  if (cmd === 'restore-lifespan') {
    const previous = Number(readFileSync(opt(argv, '--from'), 'utf8').trim());
    if (!Number.isInteger(previous) || previous <= 0) throw new Error('no saved lifespan to restore');
    await restoreLifespan(previous);
    return `access-token lifespan restored to ${previous} s`;
  }
  throw new Error('usage: kc-local.mjs master-token|client-token|set-lifespan|restore-lifespan (see the header)');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (msg) => console.log(`kc-local: ${msg}`),
    (err) => {
      console.error(`kc-local: ${err.message}`);
      process.exit(2);
    },
  );
}
