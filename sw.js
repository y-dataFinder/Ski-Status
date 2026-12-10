// SKISTATUS service worker: makes the app installable and lets the shell open with a
// flaky connection. It only ever handles same-origin GETs for the app's own files.
// The one cross-origin exception is the Firebase SDK itself (three versioned, never-
// changing script files), kept so the app can start with no connection. Firebase data,
// sign-in traffic and fonts are never intercepted or cached here.

const CACHE = 'skistatus-shell-v10';
const SHELL = [
    './',
    './index.html',
    './styles.css',
    './app.js',
    './manifest.webmanifest',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/icon-512-maskable.png',
    './icons/apple-touch-icon.png',
    './icons/qr.svg',
];

// Keep the version in step with the imports at the top of app.js.
const SDK_BASE = 'https://www.gstatic.com/firebasejs/';
const SDK = ['firebase-app.js', 'firebase-auth.js', 'firebase-database.js'].map((f) => `${SDK_BASE}12.19.0/${f}`);
const NETWORK_WAIT_MS = 3000;       // on a weak signal, stop waiting and open from the saved copy

// No skipWaiting() here: a new version waits instead of taking over a page that is in
// use. The page tells it to go ahead ("activate") once it is in the background, and the
// browser activates it anyway the next time the app is opened from closed.
self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) =>
        cache.addAll(SHELL.map((path) => new Request(path, { cache: 'no-cache' })))
            .then(() => Promise.all(SDK.map((url) => cache.add(url).catch(() => {}))))));   // SDK copy is best-effort
});

self.addEventListener('message', (event) => {
    if (event.data === 'activate') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (request.url.startsWith(SDK_BASE)) {
        // Versioned SDK files never change: saved copy first.
        event.respondWith(caches.match(request).then((hit) => hit || fetch(request).then((response) => {
            if (response.ok) { const copy = response.clone(); caches.open(CACHE).then((cache) => cache.put(request, copy)); }
            return response;
        })));
        return;
    }
    if (url.origin !== self.location.origin) return;          // Firebase data, sign-in, fonts: straight to network
    if (!url.pathname.startsWith(new URL('./', self.location).pathname)) return;
    if (url.pathname.includes('/__/')) return;                 // Firebase auth helper paths, if ever same-origin

    const isIcon = url.pathname.includes('/icons/');
    if (isIcon) {
        // Icons never change without a new filename/cache version: cache first.
        event.respondWith(caches.match(request).then((hit) => hit || fetch(request)));
        return;
    }

    // HTML / JS / CSS / manifest: network first so updates land on the next load,
    // falling back to the cached copy when offline. Query strings (e.g. ?emulator=1) are
    // ignored for cache lookups and never stored.
    // cache: 'no-cache' makes the browser revalidate with the server instead of trusting
    // its own HTTP cache (GitHub Pages lets files be reused for ~10 minutes), so a deploy
    // never arrives as a mix of old and new files.
    // If the network has not answered within a few seconds, open from the saved copy
    // (the fresh one still lands in the cache for next time).
    const saved = () => caches.match(request, { ignoreSearch: true })
        .then((hit) => hit || (request.mode === 'navigate' ? caches.match('./index.html') : undefined));
    const fresh = fetch(request, { cache: 'no-cache' }).then((response) => {
        if (response.ok && !url.search) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
    });
    const slow = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS)).then(saved).then((hit) => hit || fresh);
    event.respondWith(
        Promise.race([fresh, slow]).catch(() => saved().then((hit) => hit || Response.error()))
    );
});
