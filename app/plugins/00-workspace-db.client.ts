import { cleanupSyncCircuitBreakers } from '~~/shared/sync/circuit-breaker';
import { watch } from 'vue';
import { liveQuery } from 'dexie';
import { getDb, setActiveWorkspaceDb, subscribeActiveWorkspaceDb } from '~/db/client';
import { clearClientWorkspaceSession, useSessionContext } from '~/composables/auth/useSessionContext';
import { confirmClientSignedOut, confirmSsrSignedOut, DEFAULT_SIGNED_OUT_CONFIRM_MS } from '~/composables/auth/confirmClientSignedOut';
import { clearPersistedUserApiKey } from '~/core/auth/useUserApiKey';
import { clearDevicePluginSecrets } from '~/utils/plugins/device-secrets';
import { stopWorkspacePluginsAndAwait } from '~/composables/plugins/workspace-plugin-coordinator';
import {
    bindOfflineWorkspaceDb,
    invalidateOfflineWorkspace,
    ownsOfflineWorkspaceDb,
    releaseOfflineWorkspaceDb,
    OFFLINE_WORKSPACE_KEY,
    OFFLINE_WORKSPACE_OWNER_PREFIX,
    parseOfflineWorkspace,
    readOfflineWorkspaceRecord,
    useOfflineWorkspace,
} from '~/composables/auth/offline-workspace';
import { flushWorkspaceTabDrafts } from '~/composables/core/useWorkspaceTabDrafts';
import { rememberWorkspaceCacheAccount, resumePendingWorkspaceLogout } from '~/utils/workspace-db-logout';
// Small, and already part of the startup graph through the database client:
// binding a signed-in workspace never waits on another download.
import { cleanupCursorManager } from '~/core/sync/cursor-manager';
import { cleanupHookBridge } from '~/core/sync/hook-bridge';
import { cleanupSubscriptionManagersByWorkspace } from '~/core/sync/subscription-registry';
import { useWorkspaceManager } from '~/composables/workspace/useWorkspaceManager';
import {
    deferBootTask,
    deferPostPaintBootTask,
    deferSessionBootTask,
    isSignedOutSsrBoot,
    settleDeferredBootTasks,
    startSessionBootTasks,
    waitForSsrSessionAge,
} from '~/utils/boot-session';

type LogoutCleanupModule = typeof import('~/utils/logout-cleanup');

export default defineNuxtPlugin(async () => {
    if (import.meta.server) return;

    const runtimeConfig = useRuntimeConfig();
    if (!runtimeConfig.public.ssrAuthEnabled) {
        setActiveWorkspaceDb(null);
        return;
    }

    await resumePendingWorkspaceLogout();
    // This plugin validates the session itself below, so skip the automatic load.
    const { data, pending, refresh } = useSessionContext({ autoLoad: false });
    const nuxtApp = useNuxtApp();

    // Only an actual logout needs the full teardown graph, which includes
    // the portable runtime. A failed download must never prevent DB binding.
    let logoutModule: LogoutCleanupModule | undefined;
    let logoutRequest: Promise<LogoutCleanupModule> | undefined;
    const loadLogoutCleanup = () => logoutRequest ??= import('~/utils/logout-cleanup').then(
        (module) => (logoutModule = module),
        (error: unknown) => {
            logoutRequest = undefined;
            throw error;
        },
    );

    const offline = useOfflineWorkspace();
    const enterOfflineWorkspace = () => {
        if (navigator.onLine || offline.value) return;
        const verified = data.value;
        const saved = parseOfflineWorkspace(readOfflineWorkspaceRecord());
        if (!saved || (verified && (
            !verified.appAccessAllowed || !verified.offlineWorkspaceAccess ||
            verified.session?.user?.id !== saved.userId || verified.session.workspace?.id !== saved.workspaceId ||
            verified.session.role !== saved.role
        ))) return;
        if (!bindOfflineWorkspaceDb(saved)) return;
        offline.value = saved;
        clearClientWorkspaceSession();
    };
    enterOfflineWorkspace();

    // Observe the first client check too. It may already belong to a different
    // account than the server render. Fence credentials in the same turn as
    // the change, before the workspace binding or any plugin can observe it.
    let credentialOwner = data.value?.session?.user?.id ?? offline.value?.userId;
    const stopCredentials = watch(
        () => data.value?.session?.authenticated ? data.value.session.user?.id ?? null : offline.value?.userId,
        (userId) => {
            // Keep the last owner across transient signed-out states.
            if (userId === undefined) return;
            if (credentialOwner && credentialOwner !== userId) {
                clearDevicePluginSecrets();
                void clearPersistedUserApiKey().catch(() => {
                    // Best-effort. Memory and pending hydration are cleared first.
                });
            }
            credentialOwner = userId ?? undefined;
        },
        { flush: 'sync' },
    );
    nuxtApp.vueApp.onUnmount(stopCredentials);
    import.meta.hot?.dispose(stopCredentials);

    // Clear session resources an earlier visit may have left behind, while
    // preserving workspace edits and device plugin secrets.
    const cleanupAnonymousStartup = async ({ logoutCleanup }: LogoutCleanupModule) => {
        const cleanupOptions: {
            preservePluginSecrets: boolean;
            preserveWorkspaceCaches: boolean;
            preserveOpenRouterPkce?: boolean;
        } = { preservePluginSecrets: true, preserveWorkspaceCaches: true };
        // This page must retain the verifier created before the redirect, even
        // when the workspace session is unauthenticated. It is cleared as soon
        // as the OpenRouter exchange completes.
        if (window.location.pathname === '/openrouter-callback') {
            cleanupOptions.preserveOpenRouterPkce = true;
        }
        const cleanup = logoutCleanup(
            nuxtApp as Parameters<typeof logoutCleanup>[0],
            cleanupOptions
        );
        await stopWorkspacePluginsAndAwait();
        await cleanup;
    };

    if (!offline.value && isSignedOutSsrBoot(nuxtApp)) {
        // The server rendered this page signed out moments ago, so the sign-in
        // page needs nothing from this plugin to render. The workspace binding
        // and the session services (sync, transfers, activity) start, and
        // download, only once the background check restores a provider
        // session (committed after they have started and settled) or an
        // offline workspace opens. Signing in otherwise reloads the app.
        // Registered first, so the database binds before the services start.
        const initialPayload = data.value;
        let disposed = false;
        void deferSessionBootTask(nuxtApp, 'workspace database', () => {
            if (disposed) return;
            window.removeEventListener('offline', enterOfflineWorkspace);
            startWorkspaceDb();
        });
        window.addEventListener('offline', enterOfflineWorkspace);
        // A session committed outside the check below, or an offline workspace
        // opened after a failed check, still needs its services.
        const stopRestoreWatch = watch(
            () => data.value?.session?.authenticated === true || Boolean(offline.value),
            (restored) => {
                if (!restored) return;
                stopRestoreWatch();
                startSessionBootTasks(nuxtApp);
            },
        );
        const disposeBoot = () => {
            disposed = true;
            stopRestoreWatch();
            window.removeEventListener('offline', enterOfflineWorkspace);
        };
        nuxtApp.vueApp.onUnmount(disposeBoot);
        import.meta.hot?.dispose(disposeBoot);
        const isCurrent = () => !disposed && !offline.value && data.value === initialPayload;
        // Untracked: this check settles the deferred work itself before it
        // commits a restored session.
        void deferBootTask(nuxtApp, 'session validation', async () => {
            // Basic Auth confirms sign-out with two spaced host checks; the
            // server render is the first and this validation the second.
            if (runtimeConfig.public.authProvider === 'basic-auth') {
                await waitForSsrSessionAge(DEFAULT_SIGNED_OUT_CONFIRM_MS);
            }
            // A newer identity signal owns its commit guard and reload. Starting
            // another explicit refresh here would supersede that request.
            if (!isCurrent() || pending.value) return;
            const validated = await refresh({
                async shouldCommit(payload) {
                    if (!isCurrent()) return false;
                    if (payload.session?.authenticated) await settleDeferredBootTasks(nuxtApp);
                    return isCurrent();
                },
            }).catch(() => { if (isCurrent()) enterOfflineWorkspace(); return undefined; });
            const canCleanUp = () => !disposed && !pending.value && !offline.value && data.value === validated;
            if (
                validated &&
                canCleanUp() &&
                !validated.session?.authenticated &&
                (await confirmSsrSignedOut()) &&
                canCleanUp()
            ) {
                // Clearing an earlier visit's leftovers only matters before the
                // next sign-in. Wait for an idle moment after the sign-in form
                // has rendered, then load the cleanup.
                await deferBootTask(nuxtApp, 'anonymous cleanup', async () => {
                    if (!canCleanUp()) return;
                    const cleanup = await loadLogoutCleanup();
                    if (canCleanUp()) await cleanupAnonymousStartup(cleanup);
                }, { tracked: false });
            }
        }, { tracked: false });
        return;
    }

    // The server validated this signed-in page moments ago. Bind its workspace
    // as soon as the boot session check confirms it; logout cleanup is loaded
    // after the first paint.
    // A failed session check is not evidence that local data needs cleanup.
    const validated = await refresh({ dedupe: 'defer' }).catch(() => { enterOfflineWorkspace(); return undefined; });
    if (!offline.value && data.value?.session?.authenticated) {
        void deferPostPaintBootTask(nuxtApp, 'workspace logout cleanup', loadLogoutCleanup);
    }
    if (
        validated &&
        validated === data.value &&
        !data.value?.session?.authenticated &&
        (await confirmClientSignedOut()) &&
        data.value === validated
    ) {
        const cleanup = await loadLogoutCleanup();
        if (data.value === validated && !offline.value) await cleanupAnonymousStartup(cleanup);
    }
    startWorkspaceDb();

    function startWorkspaceDb(): void {
        // Attribute a verified workspace before management can open its browser database.
        const stopCacheAccountWatch = watch(
            data,
            (payload) => {
                const session = payload?.session;
                if (payload?.appAccessAllowed && session?.authenticated && session.workspace?.id && session.user?.id) {
                    rememberWorkspaceCacheAccount(session.workspace.id, session.user.id);
                }
            },
            { immediate: true, flush: 'sync' },
        );

        const { activeWorkspaceId, bindWorkspaceDb } = useWorkspaceManager();
        // A missing workspace in a session can be transient. Keep capturing edits
        // until the binding actually leaves the database, even during revalidation.
        const stopDeparture = subscribeActiveWorkspaceDb(({ oldWorkspaceId, newWorkspaceId }) => {
            if (!oldWorkspaceId || oldWorkspaceId === newWorkspaceId) return;
            // A direct switch already releases these resources in setActiveWorkspaceDb.
            if (!newWorkspaceId) {
                const dbName = `or3-db-${oldWorkspaceId}`;
                cleanupCursorManager(dbName);
                cleanupHookBridge(dbName);
                cleanupSubscriptionManagersByWorkspace(oldWorkspaceId);
                cleanupSyncCircuitBreakers(oldWorkspaceId);
            }
            void import('~/utils/chat/useAi-internal/backgroundJobs').then(({ abortBackgroundClientToolDispatchesForWorkspace }) => {
                abortBackgroundClientToolDispatchesForWorkspace(oldWorkspaceId);
            }).catch(() => console.warn('[workspace] Could not stop background tool dispatches after leaving.'));
        });
        const stopBinding = bindWorkspaceDb();

        // Keep ownership across a restart or reauthentication until the owner's
        // pending operations and transfers have drained. Scope the observation to
        // that account's verified session, and stop it when the tab goes offline.
        const stopOwnerWatch = watch(
            () => [data.value?.session, activeWorkspaceId.value, offline.value] as const,
            ([session, workspaceId, disconnected], _previous, onCleanup) => {
                const userId = session?.user?.id;
                if (disconnected || !userId || !workspaceId || session.workspace?.id !== workspaceId ||
                    !ownsOfflineWorkspaceDb(workspaceId, userId)) return;
                const db = getDb();
                const pending = liveQuery(async () =>
                    await db.pending_ops.filter(row => row.status !== 'applied' && row.status !== 'discarded').limit(1).count() > 0 ||
                    await db.file_transfers.filter(row => row.direction === 'upload' && row.state !== 'done').limit(1).count() > 0
                ).subscribe({
                    next(hasPending) {
                        if (!hasPending && navigator.onLine && !offline.value && data.value?.session?.user?.id === userId &&
                            activeWorkspaceId.value === workspaceId && getDb() === db) {
                            releaseOfflineWorkspaceDb(workspaceId, userId);
                        }
                    },
                    error() { /* indexeddb-resilience: Keep ownership if the local state cannot be read. */ },
                });
                onCleanup(() => pending.unsubscribe());
            },
            { immediate: true },
        );

        // Reopen the same DB locally while disconnected. Network clients still
        // see an empty session until a fresh server check succeeds.
        let revalidating = false;
        const revalidate = async () => {
            const previous = offline.value;
            if (!previous || !navigator.onLine || revalidating) return;
            revalidating = true;
            try {
                const checked = await refresh({
                    revalidateOfflineWorkspace: true,
                    shouldCommit: async (payload) => {
                        if (offline.value !== previous || !navigator.onLine) return false;
                        if (!payload.appAccessAllowed || payload.session?.user?.id !== previous.userId ||
                            payload.session.workspace?.id !== previous.workspaceId) {
                            await flushWorkspaceTabDrafts();
                        }
                        return offline.value === previous && navigator.onLine;
                    },
                });
                if (checked && data.value === checked && (!checked.appAccessAllowed || checked.session?.user?.id !== previous.userId ||
                    checked.session.workspace?.id !== previous.workspaceId)) {
                    reloadNuxtApp({ ttl: 500 });
                }
            } catch {
                if (!offline.value) reloadNuxtApp({ ttl: 500 });
            } finally {
                revalidating = false;
            }
        };
        const stopOfflineAccess = () => {
            if (!offline.value) return;
            offline.value = null;
            clearClientWorkspaceSession();
            reloadNuxtApp({ ttl: 500 });
        };
        const handleStorage = (event: StorageEvent) => {
            if (event.key?.startsWith(OFFLINE_WORKSPACE_OWNER_PREFIX) && !offline.value) {
                const session = data.value?.session;
                if (session?.workspace?.id === event.key.slice(OFFLINE_WORKSPACE_OWNER_PREFIX.length) &&
                    event.newValue && event.newValue !== session.user?.id) {
                    clearClientWorkspaceSession();
                    reloadNuxtApp({ ttl: 500 });
                }
                return;
            }
            if (event.key === 'or3:auth-session-changed') {
                stopOfflineAccess();
                return;
            }
            if ((event.key !== OFFLINE_WORKSPACE_KEY && event.key !== null) || !offline.value) return;
            const saved = parseOfflineWorkspace(readOfflineWorkspaceRecord());
            const current = offline.value;
            if (!saved || saved.userId !== current.userId || saved.workspaceId !== current.workspaceId ||
                saved.role !== current.role) stopOfflineAccess();
        };
        const handleProviderChange = () => {
            if (readOfflineWorkspaceRecord()) invalidateOfflineWorkspace();
            stopOfflineAccess();
        };
        window.addEventListener('offline', enterOfflineWorkspace);
        window.addEventListener('online', revalidate);
        window.addEventListener('focus', revalidate);
        window.addEventListener('storage', handleStorage);
        window.addEventListener('or3:auth-session-changed', handleProviderChange);
        if (offline.value && navigator.onLine) void revalidate();
        // Watch for logout to clean up
        const stopLogout = watch(
            data,
            async (next, previous) => {
                if (
                    previous?.session?.authenticated &&
                    next &&
                    !next.session?.authenticated
                ) {
                    try {
                        const { cleanupConfirmedLogout } = logoutModule ?? await loadLogoutCleanup();
                        await cleanupConfirmedLogout(next, nuxtApp, previous.session.user?.id,
                            async () => (await confirmClientSignedOut()) && data.value === next);
                    } catch (error) {
                        console.error('[workspace] Logout cleanup failed.', error);
                    }
                }
            }
        );

        const dispose = () => {
            stopBinding();
            stopDeparture();
            stopLogout();
            stopCacheAccountWatch();
            stopOwnerWatch();
            window.removeEventListener('offline', enterOfflineWorkspace);
            window.removeEventListener('online', revalidate);
            window.removeEventListener('focus', revalidate);
            window.removeEventListener('storage', handleStorage);
            window.removeEventListener('or3:auth-session-changed', handleProviderChange);
        };
        nuxtApp.vueApp.onUnmount(dispose);
        import.meta.hot?.dispose(dispose);
    }
});
