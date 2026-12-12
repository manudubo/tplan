/**
 * Up-front JS and CSS of profile.html in each build, measured the way the bundle budget does
 * (frontend/build/bundleBudget.ts: the script, modulepreload and stylesheet tags of the HTML, gzip level 9),
 * plus the raw bytes. Usage: node --experimental-strip-types scripts/measure.ts <dist> [<dist> ...]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { upFrontAssets } from '../../../frontend/build/bundleBudget.ts';

for (const dist of process.argv.slice(2)) {
  const html = fs.readFileSync(path.join(dist, 'profile.html'), 'utf8');
  const sum = { jsRaw: 0, jsGzip: 0, cssRaw: 0, cssGzip: 0, jsFiles: 0 };
  for (const ref of upFrontAssets(html)) {
    const bytes = fs.readFileSync(path.join(dist, ref));
    const gz = zlib.gzipSync(bytes, { level: 9 }).length;
    if (ref.endsWith('.js')) { sum.jsRaw += bytes.length; sum.jsGzip += gz; sum.jsFiles += 1; }
    else { sum.cssRaw += bytes.length; sum.cssGzip += gz; }
  }
  console.log(JSON.stringify({ dist, ...sum }));
}
