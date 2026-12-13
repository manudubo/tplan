#!/usr/bin/env node
/**
 * The copy of docs/api/openapi.json that Schemathesis fuzzes (scripts/verify/local-verify.sh fuzz).
 *
 *   node scripts/verify/fuzz-spec.mjs docs/api/openapi.json <out.json>
 *
 * Filtering the document instead of relying on CLI filter flags keeps the exclusions the same whatever the
 * Schemathesis version. What is left out, and why:
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const EXCLUDED = Object.freeze([
  { method: 'delete', path: '/api/users/me', why: 'borra la cuenta del usuario de prueba y rompe las corridas siguientes' },
  { prefix: '/api/geocode', why: 'proxy a Nominatim: un fuzzer no respeta su politica de uso' },
  { prefix: '/api/suggestions', why: 'consulta Wikidata (SPARQL), un tercero' },
  { prefix: '/api/city-feed', why: 'lee Google News RSS, un tercero' },
  { prefix: '/api/agent/', why: 'llama a proveedores de IA; apagado salvo AI_AGENT_ENABLED=true' },
]);

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export function excluded(method, path) {
  return EXCLUDED.some((e) => (e.prefix ? path.startsWith(e.prefix) : e.path === path && e.method === method));
}

export function filterSpec(spec) {
  const out = structuredClone(spec);
  for (const [path, item] of Object.entries(out.paths ?? {})) {
    for (const m of METHODS) if (item[m] && excluded(m, path)) delete item[m];
    if (!METHODS.some((m) => item[m])) delete out.paths[path];
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [src, dest] = process.argv.slice(2);
  if (!src || !dest) {
    console.error('usage: fuzz-spec.mjs <openapi.json> <out.json>');
    process.exit(2);
  }
  writeFileSync(dest, `${JSON.stringify(filterSpec(JSON.parse(readFileSync(src, 'utf8'))), null, 2)}\n`);
  console.log(`fuzz spec written to ${dest} (${EXCLUDED.length} exclusions)`);
}
