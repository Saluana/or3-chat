import type { PluginRuntimeManifestResponse } from '~~/shared/plugins/runtime-manifest';
import { watch } from 'vue';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';
import { installWorkspacePluginCoordinator } from '~/composables/plugins/workspace-plugin-coordinator';
import { WORKSPACE_PLUGIN_RECONCILE_EVENT } from '~/composables/plugins/workspace-plugin-coordinator';

export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig();
    if (config.public.ssrAuthEnabled !== true || config.public.admin?.pluginRuntimeLoaderEnabled === false) return;
    const session = useSessionContext();
    const offline = useOfflineWorkspace();
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: (signal) => $fetch<PluginRuntimeManifestResponse, '/api/plugins/runtime-manifest'>('/api/plugins/runtime-manifest', { cache: 'no-store', query: { scope: 'enabled' }, signal }),
        onError: (error) => console.error('[workspace-plugins] reconciliation failed', error),
    });
    installWorkspacePluginCoordinator(coordinator);
    const context = () => {
        const disconnected = offline.value;
        if (disconnected) return { workspaceId: disconnected.workspaceId, sessionKey: disconnected.userId, offline: true };
        const current = session.data.value?.session;
        return {
            workspaceId: current?.authenticated ? current.workspace?.id ?? null : null,
            sessionKey: current?.authenticated ? current.user?.id ?? null : null,
        };
    };
    let pending: Promise<void> | undefined;
    // Access changes are observed synchronously below. Only a passive wake-up
    // may join the current check. Recovery, policy and reconnect supersede it.
    const refresh = () => {
        const request = pending = coordinator.refresh(context());
        const settle = () => { if (pending === request) pending = undefined; };
        void request.then(settle, settle);
    };
    const resume = () => { if (!pending) refresh(); };
    const stop = () => {
        pending = undefined;
        void coordinator.refresh({ workspaceId: null, sessionKey: null });
    };
    let stopWatcher = () => {};
    // All execution adapters register during plugin setup, before the boot fetch.
    const removeMountedHook = nuxtApp.hook('app:mounted', () => {
        // Revalidating the same session can replace its object without changing plugin access.
        stopWatcher = watch([
            () => context().workspaceId,
            () => context().sessionKey,
            () => context().offline,
            () => session.data.value?.session?.role,
            () => session.data.value?.session?.authorizationRevision,
            () => JSON.stringify([...(session.data.value?.session?.entitlements ?? [])].sort()),
        ], refresh, { immediate: true, flush: 'sync' });
    });
    window.addEventListener('focus', resume);
    window.addEventListener('online', refresh);
    window.addEventListener('pageshow', resume);
    window.addEventListener('pagehide', stop);
    window.addEventListener(WORKSPACE_PLUGIN_RECONCILE_EVENT, refresh);
    if (import.meta.hot) {
        import.meta.hot.dispose(() => {
            removeMountedHook();
            stopWatcher();
            window.removeEventListener('focus', resume);
            window.removeEventListener('online', refresh);
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('pagehide', stop);
            window.removeEventListener(WORKSPACE_PLUGIN_RECONCILE_EVENT, refresh);
            installWorkspacePluginCoordinator(null);
            void coordinator.dispose().catch((error) => console.error('[workspace-plugins] teardown failed', error));
        });
    }
});
