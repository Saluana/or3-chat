import { checkHistory } from '../../utils/sync/history-incarnation';
import { defineSyncDataHandler } from '../../sync/gateway/data-handler';
/**
 * @module server/api/sync/update-cursor.post
 *
 * Purpose:
 * Updates the "last seen" version for a specific device.
 * Used for calculating change log retention (don't GC data a device hasn't seen yet).
 */
import { createError } from 'h3';
import { z } from 'zod';
import { HistoryRequestFields, SyncScopeSchema } from '~~/shared/sync/schemas';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { recordSyncRequest } from '../../utils/sync/rate-limiter';

const UpdateCursorSchema = z.object({
    ...HistoryRequestFields,
    scope: SyncScopeSchema,
    deviceId: z.string().trim().min(1).max(256),
    version: z.number().int().nonnegative().safe(),
});

/**
 * POST /api/sync/update-cursor
 *
 * Purpose:
 * Heartbeat/Checkpoint mechanism.
 *
 * Behavior:
 * - Updates device cursors via registered SyncGatewayAdapter.
 * - Allows backend to safely trim oplog.
 */
export default defineSyncDataHandler('cursor', UpdateCursorSchema, 8 * 1024, async (event, request, userId, authorize) => {
    const adapter = getActiveSyncGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Sync adapter not configured' });
    }

    const history = await checkHistory(event, adapter, request);
    recordSyncRequest(userId, 'sync:cursor');

    await authorize();
    await adapter.updateCursor(event, request);

    return { ok: true, historyIncarnation: history };
});
