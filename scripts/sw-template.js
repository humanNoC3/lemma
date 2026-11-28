// Lemma service worker: keeps the app itself available offline.
// It never sees notes (those are encrypted in IndexedDB and Google Drive).
// Integrity: every cached file is checked against the SHA-256 baked into this script at build time.
// A cached file that was altered (e.g. by a script writing to CacheStorage) is never served.
const VERSION = __VERSION__;
const PRECACHE = __PRECACHE__;
const BASE = __BASE__;
const CACHE = `lemma-${VERSION}`;
const EXPECTED = new Map(PRECACHE.map((e) => [e.url, e.sha256]));

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (const b of d) s += String.fromCharCode(b);
  return btoa(s);
}

/** Fetch from the server and keep it only if it matches the build hash. */
async function fetchVerified(cache, url) {
  const res = await fetch(new Request(url, { cache: 'no-store' }));
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = await res.clone().arrayBuffer();
  if ((await sha256(buf)) !== EXPECTED.get(url)) throw new Error(`${url}: content does not match this version`);
  await cache.put(url, res.clone());
  return res;
}

/** Cached copy if (and only if) it is byte-identical to the build; otherwise null. */
async function cachedVerified(url) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url, { ignoreSearch: true, ignoreVary: true });
  if (!hit) return null;
  const buf = await hit.clone().arrayBuffer();
  if ((await sha256(buf)) === EXPECTED.get(url)) return hit;
  await cache.delete(url, { ignoreSearch: true, ignoreVary: true });
  return null;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => Promise.all(PRECACHE.map((e) => fetchVerified(c, e.url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // Only our own static files. Google APIs and the sign-in window always use the network.
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith(`${BASE}auth/`)) return;
  if (req.mode === 'navigate') {
    // Network first so updates arrive; offline, fall back to the verified cached app.
    event.respondWith(
      fetch(req).catch(async () => (await cachedVerified(BASE)) || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } })),
    );
    return;
  }
  if (!EXPECTED.has(url.pathname)) return;
  event.respondWith(
    cachedVerified(url.pathname).then(async (hit) => {
      if (hit) return hit;
      return fetchVerified(await caches.open(CACHE), url.pathname).catch(() => fetch(req));
    }),
  );
});
