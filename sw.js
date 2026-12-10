// SKISTATUS service worker: makes the app installable and lets the shell open with a
// flaky connection. It only ever handles same-origin GETs for the app's own files.
// Firebase (database, auth, SDK) and font requests are cross-origin and are never
// intercepted or cached here.

const CACHE = 'skistatus-shell-v3';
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

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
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
    if (url.origin !== self.location.origin) return;          // Firebase, fonts: straight to network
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
    event.respondWith(
        fetch(request, { cache: 'no-cache' })
            .then((response) => {
                if (response.ok && !url.search) {
                    const copy = response.clone();
                    caches.open(CACHE).then((cache) => cache.put(request, copy));
                }
                return response;
            })
            .catch(() => caches.match(request, { ignoreSearch: true })
                .then((hit) => hit || (request.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
    );
});
