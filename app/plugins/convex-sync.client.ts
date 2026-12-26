import { retryBootImport } from '~/utils/retry-boot-import';
import { deferPostPaintBootTask, deferSessionBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

/** Load the sync implementation only in deployments that enable it. */
export default defineNuxtPlugin(async () => {
    if (import.meta.server || !useRuntimeConfig().public.sync?.enabled) return;
    const nuxtApp = useNuxtApp();
    const { start: setup, cancel } = retryBootImport(
        () => import('~/core/sync/client-sync-engine'),
        engine => nuxtApp.runWithContext(() => engine.setupSyncEngine()),
        error => console.error('[sync] Failed to start sync engine:', error),
    );
    nuxtApp.vueApp.onUnmount(cancel);
    import.meta.hot?.dispose(cancel);
    if (isSignedOutSsrBoot(nuxtApp)) {
        // Nothing syncs before sign-in, and signing in reloads the app. A
        // restored provider session waits for this setup before it commits.
        void deferSessionBootTask(nuxtApp, 'sync engine', setup);
        return;
    }
    // A signed-in page renders from its local database, which captures edits
    // for sync from the start. The transport connects right after first paint.
    if (deferPostPaintBootTask(nuxtApp, 'sync engine', setup)) return;
    // No post-paint scheduler: start the transport without holding up mount.
    void setup().catch((error: unknown) => console.error('[sync] Failed to start sync engine:', error));
});
