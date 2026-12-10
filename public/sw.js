// Einfacher Offline-Cache: App-Dateien werden beim ersten Laden gespeichert,
// danach startet FastDAW auch ohne Netz. Navigation: erst Netz, dann Cache.
const CACHE = 'fastdaw-v3';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './index.html', './recorder-worklet.js', './manifest.webmanifest'])));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Versionsprüfung der App (main.ts): immer direkt vom Server
  if (req.cache === 'no-store') return;
  if (req.mode === 'navigate') {
    // Am HTTP-Cache vorbei: GitHub Pages erlaubt dem Browser sonst 10 Minuten lang die alte
    // index.html, und ein Neustart der App direkt nach einem Update zeigte noch die alte Version
    e.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          caches.open(CACHE).then((c) => c.put(req, res.clone()));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('./index.html'))),
    );
    return;
  }
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
