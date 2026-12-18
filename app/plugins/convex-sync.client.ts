import { deferPostPaintBootTask, deferSessionBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

/** Load the sync implementation only in deployments that enable it. */
export default defineNuxtPlugin(async () => {
    if (import.meta.server || !useRuntimeConfig().public.sync?.enabled) return;
    const nuxtApp = useNuxtApp();
    const load = () => import('~/core/sync/client-sync-engine');
    const setup = async () => {
        const { setupSyncEngine } = await load();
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
    const { setupSyncEngine } = await load();
    await setupSyncEngine();
});
