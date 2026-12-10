import { recordBackgroundRecovery } from '../utils/background-jobs/recovery';
import { randomUUID } from 'node:crypto';
import { defineNitroPlugin } from 'nitropack/runtime';
import {
    getBackgroundJobEncryptionKey,
    getJobConfig,
    getJobProvider,
    isBackgroundStreamingEnabled,
} from '../utils/background-jobs/store';
import { reconcileBackgroundJobs } from '../utils/background-jobs/lifecycle';
import { executeBackgroundJob } from '../utils/background-jobs/stream-handler';
import { reconcilePendingBackgroundHistory } from '../utils/background-jobs/history';
import { reconcileDueDelegationWaits } from '../utils/background-jobs/delegation-coordinator';
import { getShutdownRuntime } from '../utils/shutdown/runtime';

const RECONCILE_INTERVAL_MS = 5_000;
const MAX_IDLE_INTERVAL_MS = 60_000;
const CLEANUP_INTERVAL_MS = 60_000;
let stopActive: (() => void) | undefined;

export default defineNitroPlugin((nitroApp) => {
    if (getShutdownRuntime().controller.validationOnly()) return;
    stopActive?.();
    if (!isBackgroundStreamingEnabled()) return;
    const encryptionKey = getBackgroundJobEncryptionKey();
    if (encryptionKey.length < 32) {
        throw new Error(
            '[background-jobs] OR3_BACKGROUND_ENCRYPTION_KEY must contain at least 32 characters when background streaming is enabled'
        );
    }

    const workerId = randomUUID();
    const { controller } = getShutdownRuntime();
    let stopped = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    // Claim scans and housekeeping are independent. Slow delivery or cleanup
    // must not extend another worker's lease.
    function schedule(work: () => Promise<number>, delay: number) {
        const timer = setTimeout(async () => {
            timers.delete(timer);
            let next = RECONCILE_INTERVAL_MS;
            try {
                if (controller.phase() !== 'draining' && controller.phase() !== 'closed')
                    next = await controller.track(work());
            } catch {
                recordBackgroundRecovery('failure');
                console.warn('[background-jobs] Recovery scan failed; recovery will retry.');
            } finally {
                if (!stopped) schedule(work, next);
            }
        }, delay);
        timers.add(timer);
        timer.unref();
    }
    schedule(async () => {
        if (controller.canStartWork()) {
            await reconcileBackgroundJobs({
                provider: await getJobProvider(), encryptionKey, execute: executeBackgroundJob, workerId,
            }, getJobConfig().maxConcurrentJobs);
            recordBackgroundRecovery('success');
        }
        return RECONCILE_INTERVAL_MS;
    }, 1_000);

    let delay = RECONCILE_INTERVAL_MS;
    let nextCleanupAt = 0;
    schedule(async () => {
        const provider = await getJobProvider();
        const recovery = { failed: false };
        const phase = async (label: string, work: () => Promise<number>) => {
            try { return await work(); }
            catch {
                recovery.failed = true;
                recordBackgroundRecovery('failure');
                console.warn(`[background-jobs] ${label} failed; recovery will retry.`);
                return 0;
            }
        };
        if (controller.canStartWork() && Date.now() >= nextCleanupAt) {
            await phase('Cleanup', async () => {
                await provider.cleanupExpired();
                nextCleanupAt = Date.now() + CLEANUP_INTERVAL_MS;
                return 0;
            });
        }
        const limit = getJobConfig().maxConcurrentJobs;
        const delivered = await phase('History recovery', () => reconcilePendingBackgroundHistory(provider, limit));
        const coordinated = await phase('Delegation recovery', () => reconcileDueDelegationWaits(provider, limit));
        delay = recovery.failed || delivered || coordinated || !controller.canStartWork() ? RECONCILE_INTERVAL_MS
            : Math.min(delay * 2, MAX_IDLE_INTERVAL_MS);
        return delay;
    }, 1_000);

    const stop = () => {
        stopped = true;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        if (stopActive === stop) stopActive = undefined;
    };
    stopActive = stop;
    nitroApp.hooks.hook('close', stop);
});
