/**
 * Offline shell only.
 *
 * The app is useless without a network — the whole point is fetching remote
 * media — so this caches just enough that opening the icon on a flaky phone
 * connection shows the UI instead of the browser's dinosaur.
 *
 * Deliberately NOT cached: anything under /api/, and the downloaded files
 * themselves. Caching a 400 MB video into the Cache API would fill the device's
 * storage quota and, on iOS, get the whole origin's storage evicted.
 */
// v6: v5 kept shared links as the keys of pages (see the fetch handler), and
// a new name is what sweeps them from a phone that has them.
const CACHE = 'siphon-v8';
const SHELL = [
  './', './index.html', './styles.css', './manifest.webmanifest', './icon.svg',
  './app.js', './api.js', './errors.js', './links.js', './options.js', './saved.js', './config.json', './instances.json',
  // Everything api.js imports. A module missing from this list is fetched
  // from the network on the first visit, before the worker controls the
  // page, and so is not in the cache when the network goes: the shell then
  // opens to a module that fails to load.
  './endpoint.js', './instances.js',
  // The in-browser extractor. Small enough to precache, and the reason the app
  // can do anything at all with no network to a server of ours.
  './inbrowser.js', './extract.js', './net.js', './m3u8.js', './media.js', './store.js', './ffmpeg-worker.js',
  // The access key's encrypted keeping, which app.js imports, and the
  // llm-connect module it seals with.
  './secret.js', './vendor/llm-connect-sealed-store.js',
];

/**
 * Ask the server whether a file changed, rather than take the browser's copy.
 *
 * GitHub Pages lets every file be reused for ten minutes, each counted from
 * when it was last fetched. For that long after a deploy, "network first" was
 * the browser's own cache first: a new page with some of the old modules, an
 * import that is not there, and a blank screen. Unchanged files answer 304.
 */
const FRESH = { cache: 'no-cache' };

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((path) => new Request(path, FRESH)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      // Only our own: a github.io address is one origin shared by every project
      // site of an account, and caches.keys() lists all of theirs too.
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('siphon-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // backends are never ours to cache
  if (url.pathname.includes('/api/')) return;
  // The page that hands the data over from the former address is no part of
  // the app: with no network, the shell must not open in its place.
  // Neither is what search engines and link previews read, nor the French page.
  if (/\/(?:move\.html|robots\.txt|sitemap\.xml|og\.png|fr\/(?:index\.html)?)$/.test(url.pathname)) return;

  // A share or the bookmarklet opens the page as ./?text=… or ./?url=…, and
  // the link in it — a signed address, a token — is out of the address bar
  // the moment the page loads. Kept under that URL, it would sit in Cache
  // Storage instead, one more copy of the page per link. So a page is kept
  // under its bare address, and nothing else with a query is kept at all:
  // the shell has none.
  const key = request.mode === 'navigate' ? url.origin + url.pathname : url.search ? null : request;

  // Network first, so a deploy is picked up on the next load rather than
  // needing the user to clear site data; the cache is the fallback.
  event.respondWith(
    // A navigation cannot be asked again with other options, only as a new
    // request; a redirect is left for the browser to follow, as it was.
    (request.mode === 'navigate' ? fetch(request.url, { ...FRESH, credentials: 'same-origin', redirect: 'manual' }) : fetch(request, FRESH))
      .then((response) => {
        if (response.ok && key) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(key, copy));
        }
        return response;
      })
      // Our cache only, never caches.match(): it searches every cache of the
      // origin, and any other site on it could plant a page under our URLs.
      .catch(() => caches.open(CACHE).then(async (cache) => (await cache.match(key || request)) || cache.match('./index.html'))),
  );
});
