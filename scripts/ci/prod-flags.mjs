#!/usr/bin/env node
// The feature switches production builds and runs with, read from the self-hosting compose files (the one source).
// deploy/selfhost/docker-compose.frontend.yml passes each VITE_* build argument as `${NAME:-default}`, and
// deploy/selfhost/docker-compose.prod.yml gives the backend its switches the same way. The default is what a fresh
// deployment gets, so it is what CI must test in the "production flags" run (ci.yml, e2e-prodflags).
//
//   node scripts/ci/prod-flags.mjs frontend   # VITE_X=value lines, for $GITHUB_ENV or `env $(...)`
//   node scripts/ci/prod-flags.mjs backend    # the backend switches, same format
//   node scripts/ci/prod-flags.mjs json       # { frontend: {...}, backend: {...} }
//   node scripts/ci/prod-flags.mjs specs      # the E2E markers those switches call for (X_BUILD=1, X_OFF=1)
//
// Only switches are listed: a default that is a plain on/off word (true, false, on, off, log, shadow, 1, 0). URLs, the
// realm, the base path, the tile source and the commit are deployment settings, not switches, and CI sets its own.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/**
 * Switch-shaped settings that follow a deployment choice made elsewhere, not a feature of the app, with the reason.
 * They are left out of the production-flags run; everything else that looks like a switch is in.
 */
export const DEPLOYMENT_SETTINGS = {
  // Mirrors the realm's registration_allowed (terraform/keycloak/main.tf): the kit's default realm has sign-up off, the
  // CI realm has it on. The button follows the realm, so CI keeps the CI realm's value.
  VITE_REGISTRATION_ENABLED: 'follows the realm (registration_allowed), which CI sets on',
};
/**
 * E2E specs that assert one state of a switch read a marker: `X_BUILD=1` runs the spec of a switch that is off by
 * default (it is a fixme without it), `X_OFF=1` asserts the off state of a switch that is on by default. The markers
 * follow the production value, so a switch that production turns on or off moves its spec with it.
 */
export const SPEC_MARKERS = {
  VITE_FEATURE_INDOC_HANDOFF: { on: 'HANDOFF_BUILD' },
  VITE_FEATURE_PLACE_BANK: { on: 'PLACE_BANK_BUILD' },
  VITE_FEATURE_INVITE_LINK: { on: 'INVITE_LINK_BUILD' },
  VITE_FEATURE_COLLAB_VISIBLE: { off: 'COLLAB_VISIBLE_OFF' },
  VITE_FEATURE_CHANGE_QUEUE: { off: 'CHANGE_QUEUE_FEATURE_OFF' },
  VITE_FEATURE_OFFLINE_TRIP: { off: 'OFFLINE_TRIP_FEATURE_OFF' },
  VITE_FEATURE_TODAY: { off: 'TODAY_FEATURE_OFF' },
  VITE_FEATURE_TRIP_DOCS: { off: 'TRIP_DOCS_FEATURE_OFF' },
};
/** The map canvas spec needs both the canvas and the place bank (map-canvas.spec.ts). */
const BOTH = { MAP_CANVAS_BUILD: ['VITE_FEATURE_MAP_CANVAS', 'VITE_FEATURE_PLACE_BANK'] };

export function specMarkers(frontend) {
  const on = (k) => frontend[k] === 'true';
  const out = {};
  for (const [flag, m] of Object.entries(SPEC_MARKERS)) {
    if (m.on && on(flag)) out[m.on] = '1';
    if (m.off && frontend[flag] === 'false') out[m.off] = '1';
  }
  for (const [marker, flags] of Object.entries(BOTH)) if (flags.every(on)) out[marker] = '1';
  return out;
}

const SWITCH = /^(true|false|on|off|log|shadow|1|0)$/;
/** `  KEY: ${NAME:-default}` (a compose mapping entry whose value is one variable with a default). */
const ENTRY = /^\s+([A-Z][A-Z0-9_]*):\s*\$\{[A-Z][A-Z0-9_]*:-([^}]*)\}\s*$/;

/** Switches of one block of a compose file: the lines between `start` and the next line indented less than `indent`. */
function switchesIn(text, start) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trimEnd() === start.trimEnd());
  if (at < 0) throw new Error(`prod-flags: no "${start.trim()}" block`);
  const indent = start.length - start.trimStart().length;
  const out = {};
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (line.length - line.trimStart().length <= indent) break;
    const m = ENTRY.exec(line);
    if (m && SWITCH.test(m[2]) && !(m[1] in DEPLOYMENT_SETTINGS)) out[m[1]] = m[2];
  }
  return out;
}

export function prodFlags(root = ROOT) {
  const fe = readFileSync(resolve(root, 'deploy/selfhost/docker-compose.frontend.yml'), 'utf8');
  const be = readFileSync(resolve(root, 'deploy/selfhost/docker-compose.prod.yml'), 'utf8');
  const frontend = switchesIn(fe, '      args:');
  // The backend service's environment block (the first `environment:` under `backend:`).
  const beLines = be.split('\n');
  const backendAt = beLines.findIndex((l) => l === '  backend:');
  if (backendAt < 0) throw new Error('prod-flags: no backend service');
  const envAt = beLines.findIndex((l, i) => i > backendAt && l === '    environment:');
  const backend = switchesIn(beLines.slice(envAt).join('\n'), '    environment:');
  return { frontend, backend };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2] ?? 'json';
  const flags = prodFlags();
  if (what === 'json') console.log(JSON.stringify(flags, null, 2));
  else if (what === 'frontend' || what === 'backend') for (const [k, v] of Object.entries(flags[what])) console.log(`${k}=${v}`);
  else if (what === 'specs') for (const [k, v] of Object.entries(specMarkers(flags.frontend))) console.log(`${k}=${v}`);
  else { console.error('usage: prod-flags.mjs frontend|backend|specs|json'); process.exit(2); }
}
