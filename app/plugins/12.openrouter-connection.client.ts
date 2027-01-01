import { watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { clearPersistedUserApiKey, findLegacyOpenRouterKey, migrateLegacyOpenRouterKey, refreshOpenRouterConnection, useUserApiKey } from '~/core/auth/useUserApiKey';

/** One metadata request per account/reconnect; no credentials in hydration state. */
export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig().public;
    if (config.ssrAuthEnabled !== true) return;
    const session = useSessionContext();
    const toast = useToast();
    // Reset before page mount. The callback starts its status request in
    // onMounted, before app:mounted, and the initial refresh must share it.
    void clearPersistedUserApiKey();
    const { connected } = useUserApiKey();
    const offered = new Set<string>();
    const refresh = async () => {
        const policy = useRuntimeConfig().public.openRouter;
        if (policy.allowUserOverride === false && policy.requireUserKey !== true) return;
        const userId = session.data.value?.session?.authenticated ? session.data.value.session.user?.id : undefined;
        if (!userId) return;
        let legacyKeyAvailable: boolean;
        try {
            await refreshOpenRouterConnection();
            legacyKeyAvailable = !connected.value && !offered.has(userId) && await findLegacyOpenRouterKey();
        } catch {
            // Passive checks can fail offline or during startup. Explicit connect
            // and save actions report their own errors without a toast on every load.
            return;
        }
        if (!legacyKeyAvailable || offered.has(userId) || session.data.value?.session?.user?.id !== userId) return;
        offered.add(userId);
        if (!window.confirm('Move your existing OpenRouter key into secure account storage? It will work across devices. The browser copy is removed only after it is saved.')) return;
        try {
            await migrateLegacyOpenRouterKey();
        } catch {
            if (session.data.value?.session?.user?.id === userId) toast.add({ title: 'OpenRouter key migration failed', description: 'Your existing browser key has been retained. Reconnect or contact the administrator.', color: 'warning' });
        }
    };
    let stop = () => {};
    // A lost save reply leaves the old metadata on screen. Reconcile it on
    // the verified Mac connection without replaying a save or prompting to migrate.
    const reconnected = () => { void refreshOpenRouterConnection().catch(() => {}); };
    const removeReconnect = () => window.removeEventListener('or3:remote-workspace-reconnected', reconnected);
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    // Metadata and migration UI must not change the SSR tree during hydration.
    const removeMountedHook = nuxtApp.hook('app:mounted', () => {
        stop = watch([
            () => session.data.value?.session?.provider,
            () => session.data.value?.session?.authenticated ? session.data.value.session.user?.id : undefined,
        ], () => {
            void clearPersistedUserApiKey();
            void refresh();
        });
        void refresh();
        if (config.authProvider === 'mac-remote') {
            window.addEventListener('or3:remote-workspace-reconnected', reconnected);
            nuxtApp.vueApp.onUnmount(removeReconnect);
        }
        window.addEventListener('online', refresh);
        document.addEventListener('visibilitychange', visible);
    });
    if (import.meta.hot) import.meta.hot.dispose(() => { removeMountedHook(); stop(); removeReconnect(); window.removeEventListener('online', refresh); document.removeEventListener('visibilitychange', visible); });
});
