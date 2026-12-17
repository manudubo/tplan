/**
 * npm run openapi --workspace=backend: writes docs/api/openapi.json from the route registry and the zod schemas.
 * Commit the result; openapi.test.ts fails while the committed file and the code disagree.
 *
 * `npm run openapi --workspace=backend -- --phase c --out /tmp/openapi-fase-c.json` writes the document after BE-08
 * phase C instead (docs/api/fase-c-inventario.md), to compare; it never overwrites the committed file.
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderOpenApiDocument } from './document';

export const OPENAPI_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/api/openapi.json');

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const phase = arg('--phase');
if (phase !== undefined && phase !== 'c') throw new Error(`--phase takes only c (got ${phase})`);
const out = phase === 'c' ? arg('--out') : OPENAPI_FILE;
if (out === undefined) throw new Error('--phase c needs --out <file>: the committed document stays the compat one until phase C');
if (resolve(out) === OPENAPI_FILE && phase === 'c') throw new Error('--out must not be docs/api/openapi.json before phase C');

writeFileSync(out, renderOpenApiDocument(phase === 'c' ? { phase: 'c' } : {}));
console.log(`openapi: wrote ${out}`);
