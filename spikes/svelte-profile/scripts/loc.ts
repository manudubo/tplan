/**
 * Lines of code of the profile view, both versions. Rule: a line counts when, after trimming, it is not empty and is
 * not only a comment (`//`, a line inside or opening/closing a block comment, or an HTML comment). Mixed lines
 * (code plus a trailing comment) count. Of frontend/profile.html only the page card inside <main> counts: the rest
 * of the document (head, nav, footer) is the same in both versions.
 * Also the characters of those lines without white space, which joining or splitting lines cannot change.
 * Usage: node --experimental-strip-types scripts/loc.ts
 */
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../..');

/** Counted lines, and their characters without any white space (a measure that line-joining style cannot move). */
function count(text: string): { lines: number; chars: number } {
  let inBlock = false;
  let inHtml = false;
  let n = 0;
  let chars = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inBlock) { if (line.includes('*/')) inBlock = false; continue; }
    if (inHtml) { if (line.includes('-->')) inHtml = false; continue; }
    if (line === '' || line.startsWith('//')) continue;
    if (line.startsWith('/*')) { if (!line.includes('*/')) inBlock = true; continue; }
    if (line.startsWith('<!--')) { if (!line.includes('-->')) inHtml = true; continue; }
    n += 1;
    chars += line.replace(/\s+/g, '').length;
  }
  return { lines: n, chars };
}

function card(html: string): string {
  return html.slice(html.indexOf('<main id="main-content">'), html.indexOf('</main>') + '</main>'.length);
}

const sets: Record<string, Array<[string, (s: string) => string]>> = {
  current: [
    ['frontend/profile.html', card],
    ['frontend/src/pages/profile.ts', (s) => s],
    ['frontend/src/modules/passkeyList.ts', (s) => s],
  ],
  svelte: [
    ['spikes/svelte-profile/src/main.ts', (s) => s],
    ['spikes/svelte-profile/src/Profile.svelte', (s) => s],
    ['spikes/svelte-profile/src/PasskeyList.svelte', (s) => s],
    ['spikes/svelte-profile/src/PasskeyDelete.svelte', (s) => s],
  ],
};

for (const [name, files] of Object.entries(sets)) {
  let lines = 0;
  let chars = 0;
  for (const [file, part] of files) {
    const text = part(fs.readFileSync(path.join(root, file), 'utf8'));
    const c = count(text);
    lines += c.lines;
    chars += c.chars;
    console.log(`${name.padEnd(8)} ${String(c.lines).padStart(4)} lines ${String(c.chars).padStart(6)} chars  ${file}`);
  }
  console.log(`${name.padEnd(8)} ${String(lines).padStart(4)} lines ${String(chars).padStart(6)} chars  total`);
}
