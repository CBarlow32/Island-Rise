const CACHE_NAME = "srca-field-v2";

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

const APP_FILES = [
    ...STATIC_FILES,
    ...FIELD_PAGES
];

// Cache essential application files
self.addEventListener("install", event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(STATIC_FILES))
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

// Provide offline access to field application pages.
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

    const isFieldPage = FIELD_PAGES.includes(url.pathname);

    event.respondWith(
        fetch(event.request, { cache: "no-store" })
            .then(async response => {
                const cache = await caches.open(CACHE_NAME);

                if (isFieldPage) {
                    const staffId = response.headers.get(
                        "X-Field-Staff-Id"
                    );

                    // Never cache login pages or denied responses.
                    if (!response.ok || response.redirected || !staffId) {
                        for (const page of FIELD_PAGES) {
                            await cache.delete(page);
                        }

                        return response;
                    }

                    // Remove cached pages belonging to another staff member.
                    for (const page of FIELD_PAGES) {
                        const previous = await cache.match(page);

                        if (
                            previous &&
                            previous.headers.get("X-Field-Staff-Id") !== staffId
                        ) {
                            await cache.delete(page);
                        }
                    }

                    await cache.put(event.request, response.clone());

                } else if (response.ok && !response.redirected) {
                    await cache.put(event.request, response.clone());
                }

                return response;
            })
            .catch(async () => {
                const cache = await caches.open(CACHE_NAME);
                const cached = await cache.match(event.request);

                if (cached) {
                    if (
                        !isFieldPage ||
                        cached.headers.get("X-Field-Staff-Id")
                    ) {
                        return cached;
                    }
                }

                return new Response(
                    "This page is unavailable offline. Connect to the internet and sign in.",
                    { status: 503 }
                );
            })
    );
});