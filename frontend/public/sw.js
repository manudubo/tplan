// __BUILD_VERSION__ is replaced at build time by the swVersion Vite plugin
// (hash of the emitted bundle), so every deploy rotates the cache.
const CACHE_NAME = 'tplan-__BUILD_VERSION__';
// Only caches with these prefixes belong to this app (CacheStorage is shared per origin).
// 'japan-trip-' is the name before the rename to TPlan: caches written by an older build still
// exist in users' browsers and must be retired too (keep this for at least two releases).
const CACHE_PREFIX = 'tplan-';
// Not a build cache: the page-side trip cover store (src/modules/coverCache.ts) shares the prefix and must
// survive every activation.
const COVER_CACHE = 'tplan-covers-v1';
const LEGACY_CACHE_PREFIX = 'japan-trip-';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './tokyo.html',
  './nagoya.html',
  './takayama.html',
  './kyoto.html',
  './osaka.html',
  './naoshima.html',
  './hakone.html',
  './tokyo2.html',
  // App shell pages: HTML only (a few KB each). Their JS/CSS is cached at runtime on first
  // use, which keeps the install small (P3); the HTML alone already opens offline.
  './dashboard.html',
  './trip.html',
  './trip-edit.html',
  './profile.html',
  './manifest.json',
  // The hidden iframe of the silent session check: tiny, and it must never be answered by the app
  // shell (see handleNavigation), so it is cached from the install rather than after a first visit.
  './silent-check-sso.html',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './brand/tplan-logo.svg'
];

// Startup JS/CSS and the latin 400 font of the public city pages (stamped by the
// swVersion Vite plugin, which derives the list from the emitted HTML). Without them the
// precached HTML renders unstyled and script-less when opened offline before its assets
// were ever fetched. Everything else (lazy chunks, trip editor, other font weights) is
// cached at runtime, cache-first, the first time it is requested (two-level precache, P3).
const BUILD_ASSETS = [] /* __BUILD_ASSETS__ */;

// Files the saved trip needs to open on a cold start that the install does not cache: the trip page's own chunks,
// its lazy chunks and its stylesheet (stamped by the swVersion Vite plugin from the built trip.html, minus what
// BUILD_ASSETS already holds). WP-10: they are fetched ONLY when the person taps "Save for the trip", which asks
// with a message (below); never at install, so the install stays under its size decision (WP-02).
const SAVE_ASSETS = [] /* __SAVE_ASSETS__ */;
const SAVE_MESSAGE = 'tplan:save-trip-files';
// A page cached before the rename still posts the old name; accept it until no such page can be open.
const LEGACY_SAVE_MESSAGE = 'japan-trip:save-trip-files';

// Never intercepted or cached by the SW. Map tiles are included on purpose: the
// OSM tile policy forbids bulk/offline caching beyond the browser's HTTP cache,
// and opaque cross-origin tile responses would bloat the cache anyway.
const NETWORK_ONLY_DOMAINS = [
  'api.allorigins.win',
  'corsproxy.io',
  'api.open-meteo.com',
  'tile.openstreetmap.org',
  // V4-09 vector basemap prototype (flagged off): same rule, never stored.
  'tiles.openfreemap.org',
  // Geocoder of the trip editor: live, per-query answers, never stored.
  'nominatim.openstreetmap.org'
];

// Longest a navigation waits for the network before the cached copy of the page is served
// (lie-fi: tunnel, train, roaming). The request keeps running and refreshes the cache.
const NAV_TIMEOUT_MS = 3000;

function isNetworkOnly(url) {
  return NETWORK_ONLY_DOMAINS.some(domain => url.includes(domain)) || isTileUrl(url) || isSameOriginBackend(url) || isVersionFile(url);
}

// The deployed commit (build/buildInfoPlugin.ts): it must always come from the server, or a cached
// copy would report an old build after a redeploy.
function isVersionFile(url) {
  try {
    return /\/version\.json$/.test(new URL(url).pathname);
  } catch (err) {
    return false;
  }
}

// Map tiles of ANY host (VITE_TILE_PROVIDER=selfhost, a path like /tiles/{z}/{x}/{y}.png): never stored either.
// The host list above only knows the built-in providers; the Z/X/Y shape covers the one the owner configures.
function isTileUrl(url) {
  try {
    return /\/\d{1,2}\/\d+\/\d+(?:@2x)?\.(?:png|jpe?g|webp|pbf|mvt)$/i.test(new URL(url).pathname);
  } catch (err) {
    return false;
  }
}

// Same-origin hosting (docs/design/FRONTEND-SAME-ORIGIN.md): the API (/api) and Keycloak (/auth)
// share the app's origin, and with base "/" this worker's scope covers them. Their pages and
// responses (login forms with one-time codes, silent check-sso redirects, public API reads) must
// never be answered from, or stored in, this cache. On GitHub Pages the scope is the app folder
// and these paths are out of scope, so nothing changes there.
function isSameOriginBackend(url) {
  try {
    const u = new URL(url);
    return u.origin === new URL(self.location.href).origin && /^\/(?:api|auth)(?:\/|$)/.test(u.pathname);
  } catch (err) {
    return false;
  }
}

// The offline shell: without these the app cannot open offline at all, so a
// failure here fails the install (the previous worker stays in charge).
const CORE_ASSETS = ['./', './index.html', './manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      await cache.addAll(CORE_ASSETS);
      // Everything else one by one: cache.addAll is atomic, so a single 404
      // used to leave no offline cache at all (review N7).
      const rest = [...PRECACHE_ASSETS, ...BUILD_ASSETS].filter(url => !CORE_ASSETS.includes(url));
      const results = await Promise.allSettled(rest.map(url => cache.add(url)));
      const failed = rest.filter((_, i) => results[i].status === 'rejected');
      if (failed.length > 0) {
        console.warn(`Precache: ${failed.length} of ${rest.length} optional files failed`, failed);
      }
      // HTML without any of its JS/CSS is not an app (IR-02). When the build lists
      // chunks and not one could be cached, fail the install: the previous worker
      // and its complete cache stay in charge and the browser retries later.
      if (BUILD_ASSETS.length > 0 && BUILD_ASSETS.every(url => failed.includes(url))) {
        throw new Error('Precache: none of the ' + BUILD_ASSETS.length + ' build assets could be cached');
      }
      // Only a worker that installed completely takes over without waiting.
      self.skipWaiting();
    })
  );
});

// One cache entry per page, not per query string: trip.html?tripId=1 and
// ?tripId=2 are the same static HTML (review N7).
function pageCacheKey(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

// Look in this version's cache first. CacheStorage.match walks the caches in creation
// order, so without cacheName an older version kept for one more round (see activate)
// would win over the current page.
function lookup(key, options) {
  const opts = options || {};
  return caches
    .match(key, { ...opts, cacheName: CACHE_NAME })
    .then(hit => hit || caches.match(key, opts));
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    // CacheStorage is shared by every app on this origin: only retire our own old versions.
    // The most recent previous version stays for one more round: a tab still running the old
    // JS may lazily request a chunk that only that cache holds, and the server no longer has
    // it (S5). caches.keys() lists in creation order, so the previous one is the last before
    // the current one.
    caches.keys().then(keys => {
      const ours = keys.filter(key => key !== COVER_CACHE && (key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_CACHE_PREFIX)));
      const current = ours.indexOf(CACHE_NAME);
      const older = current === -1 ? ours : ours.slice(0, current);
      const keep = older.length > 0 ? older[older.length - 1] : null;
      return Promise.all(
        ours.filter(key => key !== CACHE_NAME && key !== keep).map(key => caches.delete(key))
      );
    }).then(() => {
      // Start the page request in parallel with the worker boot (the navigation handler uses it).
      const reg = self.registration;
      if (reg && reg.navigationPreload) return reg.navigationPreload.enable().catch(() => undefined);
    }).then(() => self.clients.claim())
  );
});

function storeIfOk(key, response) {
  if (response.ok && response.type === 'basic') {
    const clone = response.clone();
    caches.open(CACHE_NAME)
      .then(cache => cache.put(key, clone))
      .catch(() => undefined); // quota or a partial (206) response: serving matters more than storing
  }
}

// Network first so a redeploy is picked up on the next load, but never longer than
// NAV_TIMEOUT_MS when a cached copy exists. Offline (or any network failure): the cached
// page, then the landing page.
function handleNavigation(event) {
  const { request } = event;
  const key = pageCacheKey(request.url);
  const network = Promise.resolve(event.preloadResponse)
    .then(preloaded => preloaded || fetch(request))
    .then(response => {
      storeIfOk(key, response);
      return response;
    });
  // The offline fallback is the landing page, except for the silent check-sso document (or any
  // iframe): index.html in the hidden iframe would run the whole app there with the login
  // callback (#state, #code) in its URL. Those get their own cached copy or a network error.
  const shellFallback = request.destination !== 'iframe' && !/\/silent-check-sso\.html$/.test(new URL(request.url).pathname);
  const fallback = () => lookup(key).then(cached => cached || (shellFallback ? lookup('./index.html') : undefined)).then(hit => {
    if (hit) return hit;
    if (shellFallback) return hit;
    throw new TypeError('offline: no copy of ' + key);
  });

  const answer = new Promise((resolve, reject) => {
    let timer;
    if (typeof setTimeout === 'function') {
      timer = setTimeout(() => {
        lookup(key).then(cached => {
          // Nothing cached for this page: keep waiting for the network instead.
          if (cached) resolve(cached);
        }).catch(() => undefined);
      }, NAV_TIMEOUT_MS);
    }
    network.then(
      response => { if (timer !== undefined) clearTimeout(timer); resolve(response); },
      () => { if (timer !== undefined) clearTimeout(timer); fallback().then(resolve, reject); }
    );
  });
  // Keep the worker alive so the cache refresh after a timeout can finish.
  if (typeof event.waitUntil === 'function') event.waitUntil(network.catch(() => undefined));
  event.respondWith(answer);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || isNetworkOnly(request.url)) return;
  // A request that carries credentials (the API's bearer token) is per-user data: never
  // answered from, or stored in, this shared cache (RFC 9111 section 3.5). Today the API
  // is cross-origin so its responses are not 'basic' and would not be stored anyway; this
  // keeps it true if the API is ever served from the app's own origin.
  if (request.headers && request.headers.has('authorization')) return;

  if (request.mode === 'navigate') {
    handleNavigation(event);
    return;
  }

  // Everything else (hashed, immutable assets): cache-first. ignoreVary: the precache stores
  // these via cache.add(url), a request without an Origin header, while module scripts are
  // requested with one. A host that answers `Vary: Origin` (vite preview, many CDNs) would
  // make every module a cache miss and break the offline shell. Hashed files never vary.
  event.respondWith(
    caches.match(request, { ignoreVary: true }).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        // Runtime level of the two-level precache: lazy chunks, fonts and images are stored
        // the first time they are requested.
        storeIfOk(request, response);
        return response;
      });
    })
  );
});

// "Save for the trip" (WP-10). The page sends only the command: the worker caches ITS OWN stamped list, so a page
// cannot make it fetch another URL, and no trip data, API response or token ever reaches the worker (the trip itself
// is written to IndexedDB by the page). Idempotent: a file already in this version's cache is not fetched again, so the
// page can repeat the request after an update to put the files back. The reply goes through the page's MessageChannel.
async function saveTripFiles(progress) {
  const cache = await caches.open(CACHE_NAME);
  let fetched = 0;
  let bytes = 0;
  let failed = 0;
  const queue = SAVE_ASSETS.slice();
  let done = 0;
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      try {
        let hit = await cache.match(url, { ignoreVary: true });
        if (!hit) {
          await cache.add(url);
          fetched++;
          hit = await cache.match(url, { ignoreVary: true });
        }
        // Read the size first: `bytes += await ...` would read `bytes` before the other workers' additions land.
        const size = (await hit.clone().arrayBuffer()).byteLength;
        bytes += size;
      } catch (err) {
        failed++;
      }
      done++;
      if (progress) progress(done, SAVE_ASSETS.length);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { ok: failed === 0, total: SAVE_ASSETS.length, fetched, failed, bytes };
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== SAVE_MESSAGE && data.type !== LEGACY_SAVE_MESSAGE) return;
  const port = event.ports && event.ports[0];
  const reply = (body) => {
    try { if (port) port.postMessage(body); } catch (err) { /* the page went away */ }
  };
  const job = saveTripFiles((done, total) => reply({ progress: true, done, total })).then(reply, () => reply({ ok: false, total: SAVE_ASSETS.length, fetched: 0, failed: SAVE_ASSETS.length, bytes: 0 }));
  if (typeof event.waitUntil === 'function') event.waitUntil(job);
});
