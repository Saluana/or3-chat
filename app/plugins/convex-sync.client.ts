import { deferPostPaintBootTask, deferSessionBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

/** Load the sync implementation only in deployments that enable it. */
export default defineNuxtPlugin(async () => {
    if (import.meta.server || !useRuntimeConfig().public.sync?.enabled) return;
    const nuxtApp = useNuxtApp();
    // A deferred import may finish after the app or plugin was replaced.
    let disposed = false;
    const cancelStartup = () => { disposed = true; };
    nuxtApp.vueApp.onUnmount(cancelStartup);
    import.meta.hot?.dispose(cancelStartup);
    const load = () => import('~/core/sync/client-sync-engine');
    const setup = async () => {
        if (disposed) return;
        const { setupSyncEngine } = await load();
        if (disposed) return;
        await nuxtApp.runWithContext(() => setupSyncEngine());
    };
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
    void load()
        .then(({ setupSyncEngine }) => (disposed ? undefined : setupSyncEngine()))
        .catch((error: unknown) => console.error('[sync] Failed to start sync engine:', error));
});
