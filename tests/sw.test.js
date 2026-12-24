/**
 * The offline shell is only a shell if every module the app loads is in it.
 *
 * The service worker precaches a list written by hand, and the app's imports
 * are written by hand somewhere else; the two drift. A module missing from
 * the list is fetched from the network on the first visit — before the
 * worker controls the page, so the runtime cache never sees it — and the next
 * visit with no network opens to an import that fails. This walks the imports
 * from app.js and checks each one is listed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

/** Every `./x.js` a module names: static imports (`./vendor/y.js` too), and workers spawned by URL. */
function localModules(source) {
  const found = new Set();
  for (const match of source.matchAll(/from\s+'\.\/([\w/-]+\.js)'/g)) found.add(match[1]);
  for (const match of source.matchAll(/new URL\('\.\/([\w-]+\.js)', import\.meta\.url\)/g)) found.add(match[1]);
  return [...found];
}

function reachableFrom(entry) {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const child of localModules(readFileSync(join(WEB, name), 'utf8'))) walk(posix.join(posix.dirname(name), child));
  };
  walk(entry);
  return [...seen];
}

test('every module the app loads is precached by the service worker', () => {
  const sw = readFileSync(join(WEB, 'sw.js'), 'utf8');
  const shell = new Set([...sw.matchAll(/'\.\/([\w./-]+)'/g)].map((match) => match[1]));
  const missing = reachableFrom('app.js').filter((name) => !shell.has(name));
  assert.deepEqual(missing, [], `not in sw.js SHELL: ${missing.join(', ')}`);
});

test('and the shell names nothing that does not exist, or the whole install fails', () => {
  const sw = readFileSync(join(WEB, 'sw.js'), 'utf8');
  for (const match of sw.matchAll(/'\.\/([\w./-]+)'/g)) {
    assert.doesNotThrow(() => readFileSync(join(WEB, match[1])), `${match[1]} is listed but missing`);
  }
});

/** sw.js run against stand-ins, with what it asked the network for. */
function worker() {
  const listeners = {};
  const asked = [];
  const cache = { addAll: async (requests) => requests.forEach((request) => asked.push({ url: String(request.url || request), cache: request.cache })), put: async () => {}, match: async () => null };
  runInNewContext(readFileSync(join(WEB, 'sw.js'), 'utf8'), {
    self: { addEventListener: (type, listener) => (listeners[type] = listener), location: new URL('https://pages.example/siphon/sw.js'), skipWaiting: async () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true },
    Request: class {
      constructor(url, init) {
        Object.assign(this, { url, ...init });
      }
    },
    URL,
    fetch: async (request, init = {}) => {
      asked.push({ url: String(request.url || request), cache: init.cache });
      return new Response('ok');
    },
  });
  const fire = async (type, event = {}) => {
    let waited;
    listeners[type]({ ...event, waitUntil: (promise) => (waited = promise), respondWith: (promise) => (waited = promise) });
    await waited;
  };
  return { fire, asked };
}

test('every file of the app is asked of the server again, so an update is not half old and half new', async () => {
  // Pages lets each file be reused for ten minutes from when it was last
  // fetched, so right after a deploy the browser's own cache gave a new page
  // some of its old modules.
  const { fire, asked } = worker();
  await fire('install');
  assert.ok(asked.length > 20, `${asked.length} requests`);
  assert.deepEqual(asked.filter((request) => request.cache !== 'no-cache'), []);
  // Each of these is a request of its own: the ones above say nothing of a
  // worker that installs and then answers no page.
  asked.length = 0;
  await fire('fetch', { request: { method: 'GET', mode: 'navigate', url: 'https://pages.example/siphon/' } });
  await fire('fetch', { request: { method: 'GET', mode: 'cors', url: 'https://pages.example/siphon/app.js' } });
  assert.deepEqual(asked, [
    { url: 'https://pages.example/siphon/', cache: 'no-cache' },
    { url: 'https://pages.example/siphon/app.js', cache: 'no-cache' },
  ]);
});

test('the worker leaves move.html to the browser, and never answers it with the app', async () => {
  const { fire, asked } = worker();
  await fire('fetch', { request: { method: 'GET', mode: 'navigate', url: 'https://siphon.maxgfr.fr/move.html' } });
  await fire('fetch', { request: { method: 'GET', mode: 'navigate', url: 'https://pages.example/siphon/move.html' } });
  assert.deepEqual(asked, []);
});

test('what search engines read is left to the network, and the page describes itself once', async () => {
  const { fire, asked } = worker();
  for (const name of ['robots.txt', 'sitemap.xml', 'og.png', 'fr/', 'fr/index.html']) {
    // The worker's own origin: it leaves any other alone, whatever the name.
    await fire('fetch', { request: { method: 'GET', mode: 'navigate', url: `https://pages.example/siphon/${name}` } });
  }
  assert.deepEqual(asked, []);
  const page = readFileSync(join(WEB, 'index.html'), 'utf8');
  for (const tag of [/<title>/g, /name="description"/g, /rel="canonical"/g, /"og:title"/g]) assert.equal(page.match(tag)?.length, 1, String(tag));
  assert.doesNotThrow(() => JSON.parse(/<script type="application\/ld\+json">(.*)<\/script>/.exec(page)[1]));
});

test('the page and its French counterpart name each other, and the sitemap has both', () => {
  const site = 'https://siphon.maxgfr.fr/';
  const pages = { [site]: 'index.html', [`${site}fr/`]: 'fr/index.html' };
  const sitemap = readFileSync(join(WEB, 'sitemap.xml'), 'utf8');
  for (const [url, file] of Object.entries(pages)) {
    const page = readFileSync(join(WEB, file), 'utf8');
    assert.match(page, new RegExp(`<link rel="canonical" href="${url}"`));
    for (const [lang, to] of [['en', site], ['fr', `${site}fr/`], ['x-default', site]]) assert.match(page, new RegExp(`hreflang="${lang}" href="${to}"`));
    assert.ok(sitemap.includes(`<loc>${url}</loc>`));
  }
});
