import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { createError, type H3Event } from 'h3';
import { z } from 'zod';
import { SyncScopeSchema } from '~~/shared/sync/schemas';
import { resolveSessionContext } from '../../auth/session';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireCan } from '../../auth/can';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { isSyncEnabled } from '../../utils/sync/is-sync-enabled';
import { getActiveSyncGatewayAdapter } from './registry';
import {
    canRunSyncHistoryGc,
    MAX_SYNC_RETENTION_SECONDS,
    MIN_SYNC_RETENTION_SECONDS,
    SYNC_HISTORY_GC_POLICY,
    supportsSyncHistoryRetention,
} from '~~/shared/sync/history-gc-policy';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';

const GcRequestSchema = z.object({
    scope: SyncScopeSchema,
    retentionSeconds: z.number().int()
        .min(MIN_SYNC_RETENTION_SECONDS)
        .max(MAX_SYNC_RETENTION_SECONDS),
});

export async function runSyncHistoryGc(
    event: H3Event,
    operation: 'gcChangeLog' | 'gcTombstones'
) {
    if (!isSsrAuthEnabled(event) || !isSyncEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }

    requireCloudMutation(event);

    const body: unknown = await readLimitedJsonBody(event, 8 * 1024);
    const parsed = GcRequestSchema.safeParse(body);
    if (!parsed.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid GC request' });
    }

    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user || !session.workspace) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    requireCan(session, 'workspace.settings.manage', {
        kind: 'workspace',
        id: parsed.data.scope.workspaceId,
    });

    if (!canRunSyncHistoryGc()) {
        throw createError({
            statusCode: 503,
            statusMessage: SYNC_HISTORY_GC_POLICY.reason,
        });
    }

    const { checkSyncRateLimit, recordSyncRequest } = await import('../../utils/sync/rate-limiter');
    const rateLimitResult = checkSyncRateLimit(session.user.id, 'sync:gc');
    enforceRateLimit(
        event,
        rateLimitResult,
        'Too many GC requests. Please wait before retrying.'
    );

    const adapter = getActiveSyncGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Sync adapter not configured' });
    }

    if (!supportsSyncHistoryRetention(adapter.capabilities)) {
        throw createError({ statusCode: 503, statusMessage: SYNC_HISTORY_GC_POLICY.reason });
    }

    if (!adapter[operation]) {
        const target = operation === 'gcChangeLog' ? 'change log' : 'tombstones';
        throw createError({ statusCode: 501, statusMessage: `GC ${target} not supported by adapter` });
    }

    recordSyncRequest(session.user.id, 'sync:gc');
    await requireStorageWorkspaceAccess(event, session, parsed.data.scope.workspaceId, 'workspace.settings.manage');
    return adapter[operation](event, parsed.data);
}
