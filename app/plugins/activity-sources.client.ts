import { nextTick } from 'vue';
import { defineNuxtPlugin } from '#app';
import { getActiveWorkspaceId, getDb } from '~/db/client';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { registerDeferredBootTask } from '~/utils/deferred-boot';
import { deferPostPaintBootTask, deferSessionBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

const MAX_RECENT_BACKGROUND_MESSAGES = 250;

export default defineNuxtPlugin((nuxtApp) => {
    const ssrAuthEnabled = useRuntimeConfig().public.ssrAuthEnabled === true;
    let disposed = false;
    let cleanup: (() => void) | undefined;

    const loadAndRegister = async (skipInitialRestore = false) => {
        const { registerBackgroundActivitySource } = await import(
            '~/core/activity/register-background-source'
        );
        if (disposed) return;
        cleanup = registerBackgroundActivitySource({ skipInitialRestore });
        return () => {
            cleanup?.();
            cleanup = undefined;
        };
    };

    // On Cloud (SSR auth), detached background jobs must reattach on startup;
    // start the IndexedDB scan on nextTick in parallel with lazy loading the
    // background-stream module so startup never pulls the 2k-line streaming
    // runtime into the initial bundle. A hydrating page starts both after its
    // first paint (a signed-out page once idle), so they never compete with
    // it. On local/static builds, defer loading until idle or until the
    // Activity registry requests it.
    let cancelDeferred: (() => void) | undefined;
    if (ssrAuthEnabled) {
        const reattach = () => {
            const scan = nextTick().then(async () => {
                if (disposed) return;
                const db = getDb();
                const workspaceId = getActiveWorkspaceId() ?? 'local';
                const userId = getCachedSessionContext()?.user?.id ?? '';
                const rows = await db.messages
                    .orderBy('updated_at')
                    .reverse()
                    .filter((message) => {
                        if (message.role !== 'assistant' || message.pending !== true) return false;
                        const data =
                            message.data &&
                            typeof message.data === 'object' &&
                            !Array.isArray(message.data)
                                ? (message.data as Record<string, unknown>)
                                : undefined;
                        return (
                            typeof data?.background_job_id === 'string' &&
                            data.background_job_status === 'streaming'
                        );
                    })
                    .limit(MAX_RECENT_BACKGROUND_MESSAGES)
                    .toArray();
                return { rows, db, workspaceId, userId };
            }).catch(() => undefined);
            return Promise.all([import('~/core/activity/register-background-source'), scan]).then(([mod, snapshot]) => {
                if (disposed) return;
                const restored = !!snapshot && mod.restoreDetachedBackgroundRows(
                    snapshot.rows, snapshot.db, snapshot.workspaceId, snapshot.userId
                );
                cleanup = mod.registerBackgroundActivitySource({ skipInitialRestore: restored });
            }).catch(() => {
                // The next session/workspace refresh retries durable discovery.
            });
        };
        if (isSignedOutSsrBoot(nuxtApp)) void deferSessionBootTask(nuxtApp, 'activity sources', reattach);
        else if (!deferPostPaintBootTask(nuxtApp, 'activity sources', reattach)) void reattach();
    } else {
        cancelDeferred = registerDeferredBootTask('activity', () => loadAndRegister(false));
    }

    const dispose = () => {
        disposed = true;
        cancelDeferred?.();
        cancelDeferred = undefined;
        cleanup?.();
        cleanup = undefined;
    };
    nuxtApp?.vueApp?.onUnmount?.(dispose);
    import.meta.hot?.dispose(dispose);
});
