/**
 * The device's own copy of the trip covers it has shown (docs/design/ux-redesign-v3/02-cover-image.md).
 *
 * The server holds the one true picture (so it follows the trip to every device and to the people it is shared with); this
 * is the Cache Storage copy that makes the second show instant and keeps it working offline. Keys are the picture's own
 * versioned URL, so a changed cover is a different key and an old one is never shown by mistake. It holds the pictures the
 * person has looked at only, never more than MAX_COVERS (about 6 MB), oldest dropped first, and it is emptied when the
 * session ends (the pictures belong to the signed-in account). No tile, no API answer and no token goes in here.
 */

export const COVER_CACHE = 'tplan-covers-v1';
export const MAX_COVERS = 60;
/** localStorage key of the seed colours taken from these covers (coverThemeApply.ts): per trip and cover version, same life. */
export const COVER_THEME_STORE = 'tplan-cover-theme-v1';

/** The slice of the Cache Storage API this module uses (a fake in tests). */
export interface CoverStore {
  match(key: string): Promise<Blob | null>;
  put(key: string, blob: Blob): Promise<void>;
  clear(): Promise<void>;
}

/** Cache Storage as a CoverStore; null where it does not exist (insecure origin, some private modes). */
export function cacheStorageStore(storage: CacheStorage | undefined = typeof caches === 'undefined' ? undefined : caches): CoverStore | null {
  if (!storage) return null;
  const open = () => storage.open(COVER_CACHE);
  return {
    async match(key) {
      const hit = await (await open()).match(key);
      return hit ? hit.blob() : null;
    },
    async put(key, blob) {
      const cache = await open();
      await cache.put(key, new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream' } }));
      // Oldest first: the keys come back in insertion order.
      const keys = await cache.keys();
      for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_COVERS))) await cache.delete(stale);
    },
    async clear() {
      await storage.delete(COVER_CACHE);
    },
  };
}

let store: CoverStore | null | undefined;
export function coverStore(): CoverStore | null {
  if (store === undefined) store = cacheStorageStore();
  return store;
}

/** Forget every stored cover: the session is over (called with the other per-session caches). Never throws. */
export function clearCoverCache(): void {
  try {
    void coverStore()?.clear().catch(() => {});
  } catch {
    // no storage: nothing to clear
  }
  try {
    localStorage.removeItem(COVER_THEME_STORE);
  } catch {
    // no storage: nothing to clear
  }
}
