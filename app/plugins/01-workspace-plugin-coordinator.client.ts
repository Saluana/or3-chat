import { pluginApi } from '~/utils/remote-plugin-api';
import type { PluginRuntimeManifestResponse } from '~~/shared/plugins/runtime-manifest';
import { watch } from 'vue';
import { useOfflineWorkspace } from '~/composables/auth/offline-workspace';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { eligibleWorkspacePluginDescriptors, WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';
import { loadPortableClientModules } from '~/composables/plugins/portable-client-sources';
import { installWorkspacePluginCoordinator, WORKSPACE_PLUGIN_RECONCILE_EVENT } from '~/composables/plugins/workspace-plugin-coordinator';

export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig();
    if (config.public.ssrAuthEnabled !== true || config.public.admin?.pluginRuntimeLoaderEnabled === false) return;
    const session = useSessionContext();
    const offline = useOfflineWorkspace();
    const requestManifest = (signal?: AbortSignal) =>
        pluginApi($fetch)<PluginRuntimeManifestResponse, '/api/plugins/runtime-manifest'>('/api/plugins/runtime-manifest', { cache: 'no-store', query: { scope: 'enabled' }, signal });
    // A hydrating workspace page already knows its verified session. Request
    // the first manifest now, while the remaining plugins load. Reconciliation
    // still starts at app:mounted, after every adapter has registered.
    let earlyManifest: { controller: AbortController; request: Promise<unknown> } | undefined;
    const discardEarlyManifest = () => {
        earlyManifest?.controller.abort();
        earlyManifest = undefined;
    };
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: (signal) => {
            const early = earlyManifest;
            earlyManifest = undefined;
            if (!early) return requestManifest(signal);
            const abort = () => early.controller.abort(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
            return early.request.finally(() => signal.removeEventListener('abort', abort));
        },
        onError: (error) => console.error('[workspace-plugins] reconciliation failed', error),
    });
    installWorkspacePluginCoordinator(coordinator);
    // A failed boot check preserves the SSR snapshot for recovery. It cannot
    // authorize startup. A successful refresh supplies a new session object.
    const unchecked = session.error?.value ? session.data.value?.session : null;
    const context = () => {
        const disconnected = offline.value;
        if (disconnected) return { workspaceId: disconnected.workspaceId, sessionKey: disconnected.userId, offline: true };
        const payload = session.data.value;
        const current = payload?.appAccessAllowed === true ? payload.session : null;
        if (!current?.authenticated || current === unchecked || !current.user?.id || !current.workspace?.id) {
            return { workspaceId: null, sessionKey: null };
        }
        return {
            workspaceId: current.workspace.id,
            sessionKey: current.user.id,
        };
    };
    let mounted = false;
    let suspended = false;
    let pending: Promise<void> | undefined;
    // Access changes are observed synchronously below. Only a passive wake-up
    // may join the current check. Recovery, policy and reconnect supersede it.
    const refresh = () => {
        if (!mounted || suspended) return;
        const request = pending = coordinator.refresh(context());
        const settle = () => { if (pending === request) pending = undefined; };
        void request.then(settle, settle);
    };
    const invalidate = () => {
        discardEarlyManifest();
        refresh();
    };
    const resume = () => { if (!pending) refresh(); };
    const show = () => { suspended = false; resume(); };
    const stop = () => {
        suspended = true;
        discardEarlyManifest();
        pending = undefined;
        if (mounted) void coordinator.refresh({ workspaceId: null, sessionKey: null });
    };
    // Observe access from the start of the request, including changes that
    // revert before mount. A same-user role change also invalidates grants.
    const stopWatcher = watch([
        () => context().workspaceId,
        () => context().sessionKey,
        () => context().offline,
        () => session.data.value?.session?.role,
        () => session.data.value?.session?.authorizationRevision,
        () => session.data.value?.secretStoreEnabled,
        () => JSON.stringify([...(session.data.value?.session?.entitlements ?? [])].sort()),
    ], invalidate, { flush: 'sync' });
    const initial = context();
    if (nuxtApp.isHydrating && nuxtApp.payload?.serverRendered && !initial.offline && initial.workspaceId && initial.sessionKey) {
        const controller = new AbortController();
        const request = requestManifest(controller.signal);
        earlyManifest = { controller, request };
        const workspaceId = initial.workspaceId;
        // Overlap host downloads with hydration. Package bytes and registration
        // still wait for the coordinator's normal checks and adapter lifecycle.
        void request.then(manifest => {
            if (earlyManifest?.request !== request) return;
            const eligible = eligibleWorkspacePluginDescriptors(manifest, workspaceId);
            if (eligible.some(descriptor => descriptor.trust === 'isolated-client')) return loadPortableClientModules();
        }).catch(() => { /* The coordinator reports errors and adapters retry imports at mount. */ });
    }
    // Window events during setup cannot start reconciliation with partial adapters.
    const removeMountedHook = nuxtApp.hook('app:mounted', () => {
        mounted = true;
        refresh();
    });
    window.addEventListener('focus', resume);
    window.addEventListener('online', invalidate);
    window.addEventListener('or3:remote-workspace-reconnected', invalidate);
    window.addEventListener('pageshow', show);
    window.addEventListener('pagehide', stop);
    window.addEventListener(WORKSPACE_PLUGIN_RECONCILE_EVENT, invalidate);
    let disposed = false;
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        discardEarlyManifest();
        removeMountedHook();
        stopWatcher();
        window.removeEventListener('focus', resume);
        window.removeEventListener('online', invalidate);
        window.removeEventListener('or3:remote-workspace-reconnected', invalidate);
        window.removeEventListener('pageshow', show);
        window.removeEventListener('pagehide', stop);
        window.removeEventListener(WORKSPACE_PLUGIN_RECONCILE_EVENT, invalidate);
        installWorkspacePluginCoordinator(null);
        void coordinator.dispose().catch((error) => console.error('[workspace-plugins] teardown failed', error));
    };
    nuxtApp.vueApp?.onUnmount(dispose);
    import.meta.hot?.dispose(dispose);
});
