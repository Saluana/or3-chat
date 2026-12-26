import { retentionWorkspaces } from '../utils/storage/retention-policy';
import { getShutdownRuntime } from '../utils/shutdown/runtime';
import { defineNitroPlugin } from 'nitropack/runtime';
import { runAutomaticStorageCleanupBatch, runAutomaticUploadRecoveryBatch } from '../utils/storage/reclamation';

/** Opt-in, bounded maintenance. Canonical claims survive process restart; the
 * scan restarts at its beginning without reopening a deleted generation. */
export default defineNitroPlugin(nitro => {
    if (getShutdownRuntime().controller.validationOnly()) return;
    const workspaces = retentionWorkspaces();
    if (!workspaces.length) return;
    const cursors = new Map<string, string>();
    const recoverUploads = process.env.OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED === 'true';
    const uploadCursors = new Map<string, string>();
    let index = 0;
    let stopped = false;
    const isStopped = () => stopped;
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        if (running || isStopped()) return;
        const workspaceId = workspaces[index++ % workspaces.length]!;
        running = (async () => {
            try {
                const result = await runAutomaticStorageCleanupBatch(workspaceId, cursors.get(workspaceId));
                // An unreachable S3 object stays claimed for the next pass
                // without starving later pages. Filesystem retries in place.
                if (recoverUploads || !result.pending) {
                    if (result.nextCursor) cursors.set(workspaceId, result.nextCursor);
                    else cursors.delete(workspaceId);
                }
            } catch (error) {
                console.warn('[storage-retention] Batch incomplete; canonical claims remain recoverable', { workspaceId, statusCode: (error as { statusCode?: number }).statusCode ?? 500 });
            }
            if (!recoverUploads || isStopped()) return;
            try {
                const result = await runAutomaticUploadRecoveryBatch(workspaceId, uploadCursors.get(workspaceId));
                // A persistently unreachable object cannot starve later
                // allocations. Pending intents remain in SQLite for the next pass.
                if (result.nextCursor) uploadCursors.set(workspaceId, result.nextCursor);
                else uploadCursors.delete(workspaceId);
            } catch (error) {
                console.warn('[storage-retention] Upload recovery incomplete', { workspaceId, statusCode: (error as { statusCode?: number }).statusCode ?? 500 });
            }
        })().finally(() => { running = undefined; });
    }, 3_600_000);
    timer.unref();
    nitro.hooks.hook('close', async () => { stopped = true; clearInterval(timer); await running; });
});
