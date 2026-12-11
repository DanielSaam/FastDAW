// Einfacher Offline-Cache: App-Dateien werden beim ersten Laden gespeichert,
// danach startet FastDAW auch ohne Netz.
//
//   Navigation (index.html)      erst Netz, dann Cache
//   assets/* (Name mit Hash)     erst Cache: ändert sich nie, eine neue Version hat einen neuen Namen
//   übrige Dateien (Worklet des  erst Netz, dann Cache: gleicher Name, aber neuer Inhalt nach einem
//   Recorders, Manifest, Icons)  Update; aus dem Cache kämen sonst für immer die alten
//
// Nach jedem Update fliegen alte assets/* aus dem Cache, die die neue Version nicht mehr nennt.
// Sonst wüchse er mit jedem Deploy um ~0,5 MB und nähme IndexedDB (gleiche Herkunft) den Platz
// für Aufnahmen weg.
const CACHE = 'fastdaw-v4';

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

/** Dateinamen mit Hash (index-AbC123.js, dsp-worklet-XyZ.js …), die ein Text nennt */
function assetNames(text) {
  return new Set(text.match(/[\w-]+-[\w-]{8}\.(?:js|css|wasm)/g) ?? []);
}

/**
 * Alte assets/* entfernen: behalten wird, was die neue index.html nennt, und was deren Skripte
 * nachladen (Worklets, Worker). Fehlt ein Skript im Cache und im Netz, lieber nichts löschen.
 */
async function prune(html) {
  const keep = assetNames(html);
  const cache = await caches.open(CACHE);
  for (const name of [...keep]) {
    if (!name.endsWith('.js')) continue;
    const url = new URL(`./assets/${name}`, self.registration.scope).href;
    const res = (await cache.match(url)) ?? (await fetch(url).catch(() => null));
    if (!res || !res.ok) return;
    for (const n of assetNames(await res.text())) keep.add(n);
  }
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (!path.includes('/assets/')) continue;
    if (!keep.has(path.slice(path.lastIndexOf('/') + 1))) await cache.delete(req);
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Versionsprüfung der App (main.ts): immer direkt vom Server
  if (req.cache === 'no-store') return;
  if (req.mode === 'navigate') {
    // Am HTTP-Cache vorbei: GitHub Pages erlaubt dem Browser sonst 10 Minuten lang die alte
    // index.html, und ein Neustart der App direkt nach einem Update zeigte noch die alte Version
    const net = fetch(req, { cache: 'no-store' }).then((res) => {
      // Kopien sofort anlegen, bevor die Seite den Inhalt liest
      const copy = res.clone();
      const html = res.ok ? res.clone().text() : Promise.resolve(null);
      caches.open(CACHE).then((c) => c.put(req, copy));
      return { res, html };
    });
    e.respondWith(net.then(({ res }) => res).catch(() => caches.match(req).then((r) => r || caches.match('./index.html'))));
    e.waitUntil(
      net
        .then(({ html }) => html)
        .then((html) => html && prune(html))
        .catch(() => {}),
    );
    return;
  }
  const hashed = new URL(req.url).pathname.includes('/assets/');
  const fromNet = () =>
    fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    });
  e.respondWith(
    hashed
      ? caches.match(req).then((hit) => hit || fromNet())
      : fromNet().catch(() => caches.match(req).then((hit) => hit || Response.error())),
  );
});
