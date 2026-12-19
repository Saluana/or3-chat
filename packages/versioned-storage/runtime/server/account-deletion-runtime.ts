import { getShutdownRuntime } from '../../../../server/utils/shutdown/runtime';
import { registerDeletionService } from '../../../../server/utils/account-deletion/registry';
import { createDeletionService, installDeletionSchema } from '../../../../server/utils/account-deletion/service';
import { runDeletionTurn, type WorkerContext } from './account-deletion-worker';

/** Receipts and identity tombstones outlive the intake flag. Disabling the
 * UI cannot abandon a previously confirmed closure or un-fence the account. */
export function installAccountDeletion(context: WorkerContext) {
    const db = context.getDb();
    installDeletionSchema(db);
    context.journal.install();
    const { controller } = getShutdownRuntime();
    let running: Promise<void> | undefined;
    let stopped = false;
    const canRun = () => !stopped && controller.canStartWork();
    const wake = () => {
        if (running || !canRun()) return;
        running = controller.track((async () => {
            // Leave a turn for other workers. Multiple processes coordinate
            // through the durable SQLite lease, never a shared JS timer.
            for (let n = 0; n < 4 && canRun(); n++) {
                if (!await runDeletionTurn(context)) break;
            }
        })()).catch(() => {
            console.warn('[account-deletion] Worker paused until the next recovery check');
        }).finally(() => { running = undefined; });
    };
    const release = registerDeletionService(createDeletionService(context, wake));
    const timer = setInterval(wake, 15_000);
    timer.unref();
    // Nitro still has provider registrations to finish synchronously.
    const startup = setTimeout(wake, 1000);
    startup.unref();
    return async () => {
        stopped = true;
        clearInterval(timer);
        clearTimeout(startup);
        await running;
        release();
    };
}
