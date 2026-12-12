#!/usr/bin/env node
/**
 * Audit 2026-12-12 AI-02: where the QA audit may go and where it may type the QA credentials.
 *
 *   node scripts/qa/targets.mjs <target>     # prints the base URL of a known target, exits 1 otherwise
 *
 * The workflow takes a target NAME (a choice input), never a URL, so nobody can point the run, and the QA
 * credentials it types, at a host of their own. credentialsAllowedOn() is checked by e2e-audit.mjs right
 * before it fills the login form: the form must be on https and on the host of QA_IDP_ORIGIN.
 */
import { pathToFileURL } from 'node:url';

export const QA_TARGETS = Object.freeze({
  pages: 'https://manudubo.github.io/PruebaMapJapan/',
});

export function resolveTarget(name) {
  return Object.prototype.hasOwnProperty.call(QA_TARGETS, name) ? QA_TARGETS[name] : null;
}

/** True only when pageUrl is an https page on exactly the host of idpOrigin (an https origin). */
export function credentialsAllowedOn(pageUrl, idpOrigin) {
  let page;
  let idp;
  try {
    page = new URL(pageUrl);
    idp = new URL(idpOrigin);
  } catch {
    return false;
  }
  if (idp.protocol !== 'https:' || page.protocol !== 'https:') return false;
  if (idp.username || idp.password || page.username || page.password) return false;
  return page.host === idp.host;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = resolveTarget(process.argv[2] ?? '');
  if (!url) {
    console.error(`unknown QA target '${process.argv[2] ?? ''}' (known: ${Object.keys(QA_TARGETS).join(', ')})`);
    process.exit(1);
  }
  console.log(url);
}
