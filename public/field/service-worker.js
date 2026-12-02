const CACHE_NAME = "srca-field-v13";

const STATIC_FILES = [
    "/field/field.css",
    "/field/field.js",
    "/field/offline-db.js",
    "/field/manifest.json",
    "/field/icons/icon-192.png",
    "/field/icons/icon-512.png"
];

const FIELD_PAGES = [
    "/field/",
    "/field/new-entry",
    "/field/history"
];

// Cache essential static assets.
self.addEventListener("install", event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);

        await cache.addAll(
            STATIC_FILES.map(file =>
                new Request(file, { cache: "reload" })
            )
        );

        await self.skipWaiting();
    })());
});

// Remove outdated application caches.
self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();

        for (const key of keys) {
            if (
                key.startsWith("srca-field-") &&
                key !== CACHE_NAME
            ) {
                await caches.delete(key);
            }
        }

        await self.clients.claim();
    })());
});

// Handle field application requests.
self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);

    if (
        event.request.method !== "GET" ||
        url.origin !== self.location.origin ||
        url.search
    ) {
        return;
    }

    // Serve static assets from the cache.
    if (STATIC_FILES.includes(url.pathname)) {
        event.respondWith((async () => {
            const cache = await caches.open(CACHE_NAME);
            const cached = await cache.match(url.pathname);

            return cached || fetch(event.request);
        })());

        return;
    }

    if (!FIELD_PAGES.includes(url.pathname)) {
        return;
    }

    // Use the server when online and cached pages when offline.
    event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        let response;

        try {
            response = await fetch(event.request, {
                cache: "no-store"
            });

        } catch (error) {
            const cached = await cache.match(url.pathname);

            if (
                cached &&
                cached.headers.get("X-Field-Staff-Id")
            ) {
                return cached;
            }

            return new Response(
                "This page is unavailable offline. " +
                "Connect to the internet and sign in.",
                { status: 503 }
            );
        }

        const staffId = response.headers.get(
            "X-Field-Staff-Id"
        );

        // Remove authenticated pages if access is denied.
        if (!response.ok || response.redirected || !staffId) {
            for (const page of FIELD_PAGES) {
                await cache.delete(page);
            }

            return response;
        }

        // Remove pages belonging to another staff member.
        for (const page of FIELD_PAGES) {
            const previous = await cache.match(page);

            if (
                previous &&
                previous.headers.get("X-Field-Staff-Id") !== staffId
            ) {
                await cache.delete(page);
            }
        }

        return response;
    })());
});