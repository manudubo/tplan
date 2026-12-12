/**
 * npm run openapi --workspace=backend: writes docs/api/openapi.json from the route registry and the zod schemas.
 * Commit the result; openapi.test.ts fails while the committed file and the code disagree.
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderOpenApiDocument } from './document';

export const OPENAPI_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/api/openapi.json');

writeFileSync(OPENAPI_FILE, renderOpenApiDocument());
console.log(`openapi: wrote ${OPENAPI_FILE}`);
