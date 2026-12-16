self.addEventListener('fetch', (event) => {
    try {
        const url = new URL(event.request.url);
        if (url.origin === self.location.origin && url.pathname.startsWith('/streamsaver/')) {
            // Let the dedicated StreamSaver worker handle these requests
            event.stopImmediatePropagation?.();
            return;
        }
    } catch (error) {
        // Ignore URL parsing issues; let other handlers manage the request
    }
});

// Retire only the previous runtime pools. Workbox manages the install manifest.
// An interrupted install must leave the active worker's caches untouched.
self.addEventListener('activate', (event) => {
    event.waitUntil(Promise.all([
        'openrouter-callback-pages', 'static-images', 'nuxt-chunks',
        'nuxt-fonts', 'nuxt-icons',
    ].map(name => caches.delete(name))));
});

// Preserve previously read pages across releases when their bytes are unchanged.
self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open('or3-public-docs-v1');
        for (const key of await cache.keys()) {
            const url = new URL(key.url);
            if (url.searchParams.get('revision') !== self.or3PublicDocs[url.pathname]) {
                await cache.delete(key);
            }
        }
    })());
});

// The previous worker can remain active while tabs are open. Remove its
// sensitive keys as soon as the update is discovered, then again on activation
// in case another callback arrived while this worker was waiting.
self.addEventListener('install', (event) => {
    event.waitUntil(caches.delete('openrouter-callback-pages').catch(() => false));
});
