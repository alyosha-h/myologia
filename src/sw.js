// offline-first. on install, everything the app needs goes in the cache: the shell and its built js/css/fonts, the
// plates and masks. after that, same-origin files are cache-first and pages are network-first.
// vite.config.ts fills in BUILD and FILES, so every deploy is a new worker with its own complete copy of the app.
const BUILD = '__BUILD__';
const FILES = ['__FILES__'];
const APP = `myologia-app-${BUILD}`;
const ART = 'myologia-art-v3'; // bump when a file in PRINTS changes under the same name
const PRINTS = [
  './manifest.webmanifest',
  './icons/apple-touch-icon.png', './icons/icon-192.png', './icons/icon-512.png',
  './plates/pl1-anterior.jpg', './plates/pl2-posterior.jpg', './plates/pl3-legs.jpg', './plates/pl4-lateral.jpg',
  ...['pl1-pec','pl1-delt','pl1-tri','pl1-abs','pl1-obl','pl2-trap','pl2-lat','pl2-rdelt',
      'pl3-quad','pl3-ham','pl3-glute','pl3-calf','pl4-sdelt','pl4-bic'].map((m) => `./masks/${m}.png`),
];
const SLOW = 3000; // gym wifi: how long a page may hang before the cached one opens instead

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const [app, art] = await Promise.all([caches.open(APP), caches.open(ART)]);
    const have = new Set((await art.keys()).map((r) => r.url));
    await Promise.all([
      // past the http cache: a stale index would point at the last build's files
      app.addAll([new Request('./index.html', { cache: 'reload' }), ...FILES]),
      art.addAll(PRINTS.filter((f) => !have.has(new URL(f, self.location).href))),
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== APP && k !== ART).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const shell = () => caches.open(APP).then((c) => c.match('./index.html'));

// network first so new builds land. an error page, a dead connection or a slow one gets the cached shell
async function page(req) {
  const net = fetch(req).then((res) => (res.ok ? res : Promise.reject(res)));
  const slow = new Promise((ok) => setTimeout(ok, SLOW)).then(shell);
  try {
    return (await Promise.race([net, slow])) ?? (await net);
  } catch (err) {
    return (await shell()) ?? (err instanceof Response ? err : Response.error());
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === 'navigate') { e.respondWith(page(req)); return; }
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(APP).then((c) => c.put(req, copy)); }
      return res;
    })),
  );
});
