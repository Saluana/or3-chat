import { cancelFilePolicyRequests, subscribeVerifiedFilePolicy } from '~/core/storage/file-policy';
import {
    registerStorageProvider,
    listStorageProviderIds,
} from '~/core/storage/provider-registry';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { watch, effectScope } from 'vue';
import { canUseOfflineWorkspaceDb } from '~/composables/auth/offline-workspace';
import { useCloudAccess } from '~/core/cloud/access';
import { getActiveWorkspaceId, getDb, subscribeActiveWorkspaceDb } from '~/db/client';
import { trimImagePreviews } from '~/db/image-previews';
import { deferPostPaintBootTask, deferSessionBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

export default defineNuxtPlugin(async (nuxtApp) => {
    if (import.meta.server) return;

    const runtimeConfig = useRuntimeConfig();
    if (!runtimeConfig.public.ssrAuthEnabled || !runtimeConfig.public.storage?.enabled) {
        if (import.meta.dev) {
            console.log('[storage] Storage disabled, storage queue paused');
        }
        return;
    }

    // A deferred import may finish after the app or plugin was replaced.
    let disposed = false;
    const cancelStartup = () => { disposed = true; };
    nuxtApp.vueApp.onUnmount(cancelStartup);
    import.meta.hot?.dispose(cancelStartup);
    // Both modules load together.
    const loadStorageModules = () => Promise.all([
        import('~/core/storage/providers/gateway-storage-provider'),
        import('~/core/storage/transfer-queue'),
    ]);
    const loadedStorageModules = () => loadStorageModules().catch((error: unknown) => {
        console.error('[storage] Failed to register storage provider:', error);
        return null;
    });
    // Transfers render nothing on the first paint. A signed-out page starts
    // them when idle; a signed-in page right after its first paint.
    const startDeferred = async () => {
        if (disposed) return;
        const modules = await loadedStorageModules();
        if (!disposed && modules) nuxtApp.runWithContext(() => startStorageTransfers(modules));
    };
    if (isSignedOutSsrBoot(nuxtApp)) {
        void deferSessionBootTask(nuxtApp, 'storage transfers', startDeferred);
        return;
    }
    if (deferPostPaintBootTask(nuxtApp, 'storage transfers', startDeferred)) return;
    // No post-paint scheduler: transfers still render nothing on first paint,
    // so they start without holding up mount.
    void startDeferred().catch((error: unknown) => {
        console.error('[storage] Failed to start storage transfers:', error);
    });

    function startStorageTransfers([{ createGatewayStorageProvider }, { getStorageTransferQueue }]:
        Awaited<ReturnType<typeof loadStorageModules>>): void {
        try {
            const providerId = runtimeConfig.public.storage?.provider ?? 'gateway';
            if (!listStorageProviderIds().includes(providerId)) {
                registerStorageProvider({
                    id: providerId,
                    create: () =>
                        createGatewayStorageProvider({
                            id: providerId,
                            displayName: `Gateway (${providerId})`,
                        }),
                });
            }
        } catch (error) {
            console.error('[storage] Failed to register storage provider:', error);
            return;
        }

        const queue = getStorageTransferQueue();
        const accessScope = effectScope();
        const cloudEnabled = accessScope.run(() => useCloudAccess())!;
        const { data: sessionData } = useSessionContext();
        const stopPolicy = subscribeVerifiedFilePolicy((id, policy) => {
            if (id === getActiveWorkspaceId()) void trimImagePreviews(getDb(), policy).catch(() => {});
        });

        let generation = 0;
        let previousScope: string | undefined;
        const stop = watch(
            () => ({ session: sessionData.value?.appAccessAllowed === false ? null : sessionData.value?.session, enabled: cloudEnabled.value }),
            ({ session, enabled }) => {
                const workspaceId = session?.authenticated && session.workspace && canUseOfflineWorkspaceDb(session.workspace.id, session.user?.id)
                    ? session.workspace?.id ?? null
                    : null;
                const scope = JSON.stringify([workspaceId, session?.user?.id, enabled]);
                if (scope === previousScope) return;
                if (previousScope !== undefined) cancelFilePolicyRequests();
                previousScope = scope;
                const current = ++generation;
                // Bind first: re-enabling uploads requeues deferred admissions in
                // the queue's current workspace, which access and session often
                // change together.
                queue?.setWorkspaceId(workspaceId, session?.authenticated ? session.user?.id ?? null : null);
                queue?.setUploadsEnabled(enabled);
                if (workspaceId && queue && enabled) {
                    void (async () => {
                        const [{ getDb }, { getActiveStorageProvider }, { loadFilePolicy }, { cleanupFileCache }] = await Promise.all([
                            import('~/db/client'), import('~/core/storage/provider-registry'),
                            import('~/core/storage/file-policy'), import('~/core/storage/file-cache'),
                        ]);
                        if (generation !== current) return;
                        const db = getDb();
                        const policy = await loadFilePolicy(workspaceId);
                        const provider = getActiveStorageProvider();
                        const guard = () => {
                            if (generation !== current || !cloudEnabled.value || queue.getWorkspaceId() !== workspaceId ||
                                getDb() !== db || provider !== getActiveStorageProvider()) throw new Error('Storage scope changed');
                        };
                        if (provider) await cleanupFileCache(db, workspaceId, provider, policy, guard);
                    })().catch(() => {}); // Offline/settings failure preserves every local copy.
                }
            },
            { immediate: true }
        );
        const stopDb = subscribeActiveWorkspaceDb(() => {
            const session = sessionData.value?.appAccessAllowed === false ? null : sessionData.value?.session;
            queue?.setWorkspaceId(session?.authenticated && session.workspace && canUseOfflineWorkspaceDb(session.workspace.id, session.user?.id)
                ? session.workspace.id : null,
                session?.authenticated ? session.user?.id ?? null : null);
        });
        const dispose = () => { generation++; cancelFilePolicyRequests(); stopPolicy(); stop(); stopDb(); accessScope.stop(); queue?.dispose(); };
        nuxtApp.vueApp.onUnmount(dispose);
        import.meta.hot?.dispose(dispose);
    }
});
