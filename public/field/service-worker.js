const CACHE_NAME = "srca-field-v1";

const APP_FILES = [
    "/field/",
    "/field/new-entry",
    "/field/history",
    "/field/field.css",
    "/field/field.js",
    "/field/offline-db.js",
    "/field/manifest.json",
    "/field/icons/icon-192.png",
    "/field/icons/icon-512.png"
];

// Cache essential application files
self.addEventListener("install", event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(APP_FILES))
            .then(() => self.skipWaiting())
    );
});

// Remove outdated application caches
self.addEventListener("activate", event => {
    event.waitUntil(
        caches.keys().then(keys => {
            return Promise.all(
                keys
                    .filter(key =>
                        key.startsWith("srca-field-") &&
                        key !== CACHE_NAME
                    )
                    .map(key => caches.delete(key))
            );
        }).then(() => self.clients.claim())
    );
});

// Provide offline access to field application pages
self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);

    if (
        event.request.method !== "GET" ||
        url.origin !== self.location.origin ||
        !APP_FILES.includes(url.pathname) ||
        url.search
    ) {
        return;
    }

    event.respondWith(
        fetch(event.request)
            .then(async response => {
                if (response.ok && !response.redirected) {
                    const cache = await caches.open(CACHE_NAME);
                    await cache.put(event.request, response.clone());
                }

                return response;
            })
            .catch(async () => {
                const cached = await caches.match(event.request, {
                    cacheName: CACHE_NAME
                });

                return cached || new Response(
                    "This page is unavailable offline.",
                    { status: 503 }
                );
            })
    );
});