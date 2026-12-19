// Nuxt also forwards speculative Vite preload failures. A newer build is
// actionable, but a background fetch must never discard an active draft.
export default defineNuxtPlugin((nuxtApp) => {
    if (import.meta.dev) return;
    const current = useRuntimeConfig().app.buildId;
    const toast = useToast();
    let checking = false;
    let offered: string | undefined;

    async function checkBuild() {
        if (checking || !current) return;
        window.removeEventListener('online', checkBuild);
        if (!navigator.onLine) {
            window.addEventListener('online', checkBuild, { once: true });
            return;
        }
        checking = true;
        try {
            const response = await fetch('/_nuxt/builds/latest.json', {
                cache: 'no-store',
                signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) return;
            const { id } = await response.json() as { id?: unknown };
            if (typeof id !== 'string' || !id || id === current || id === offered) return;
            offered = id;
            toast.add({
                title: 'An update is available',
                description: 'Save your work before reloading to get the latest version.',
                duration: 0,
                actions: [{
                    label: 'Reload',
                    // Reload in place, including URLs with a query or draft hash.
                    onClick: () => location.reload(),
                }],
            });
        } catch {
            // A failed probe during a handoff can precede the offline event.
            window.addEventListener('online', checkBuild, { once: true });
        } finally {
            checking = false;
        }
    }
    nuxtApp.hook('app:chunkError', checkBuild);
});
