// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hashPublicAssets, PUBLIC_LOCK_EXCLUDE } from '../build/publicAssets';

/**
 * Cache-key rule (docs/practices/ui-layout-review.md rule 8): a file in frontend/public/ never changes content under the
 * same name, because the name is the cache key (1-day HTTP cache + service worker precache). The owner saw the landing hero
 * differ by window width after a photo replaced a screenshot under the same filename.
 *
 *   changed content  -> rename the file, update the references, then `npm run lock:public`
 *   new file         -> `npm run lock:public`
 */
const root = resolve(__dirname, '..');
const lock = JSON.parse(readFileSync(resolve(root, 'public-assets.lock.json'), 'utf8')) as Record<string, string>;
const actual = hashPublicAssets(resolve(root, 'public'));

describe('public/ assets are locked by name', () => {
  it('no existing file changed content under the same name', () => {
    const changed = Object.keys(lock).filter((f) => f in actual && actual[f] !== lock[f]);
    expect(
      changed,
      `Content changed under the same name: ${changed.join(', ')}. The name is the cache key (HTTP cache and service worker): ` +
        'RENAME the file (for example landing-photo-v2-1280.webp), update every reference, then run `npm run lock:public`.',
    ).toEqual([]);
  });

  it('every file in public/ is in the lock', () => {
    const added = Object.keys(actual).filter((f) => !(f in lock));
    expect(added, `Not in public-assets.lock.json: ${added.join(', ')}. Run \`npm run lock:public\` and commit the lock.`).toEqual([]);
  });

  it('every locked file still exists (a rename or removal updates the lock in the same change)', () => {
    const gone = Object.keys(lock).filter((f) => !(f in actual));
    expect(gone, `Locked but missing: ${gone.join(', ')}. Run \`npm run lock:public\`.`).toEqual([]);
  });

  it('the exclusions are the three documented files', () => {
    expect([...PUBLIC_LOCK_EXCLUDE].sort()).toEqual(['manifest.json', 'silent-check-sso.html', 'sw.js']);
  });
});
