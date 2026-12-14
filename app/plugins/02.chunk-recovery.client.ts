// Nuxt forwards vite:preloadError to this hook. Its built-in router recovery
// handles failed navigation, but a lazy editor import can fail in place.
export default defineNuxtPlugin((nuxtApp) => {
    if (import.meta.dev) return;
    const current = useRuntimeConfig().app.buildId;
    let checking = false;
    nuxtApp.hook('app:chunkError', async () => {
        if (checking || !navigator.onLine || !current) return;
        checking = true;
        try {
            const response = await fetch('/_nuxt/builds/latest.json', {
                cache: 'no-store',
                signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) return;
            const { id } = await response.json();
            if (typeof id !== 'string' || !id || id === current) return;
            const key = 'or3:chunk-recovery';
            if (sessionStorage.getItem(key) === id) return;
            sessionStorage.setItem(key, id);
            reloadNuxtApp({
                path: location.pathname + location.search + location.hash,
                ttl: 60_000,
            });
        } catch {
            // A network failure or blocked session storage must not cause a loop.
        } finally {
            checking = false;
        }
    });
});
