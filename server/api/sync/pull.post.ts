import { checkExplorerPage } from '../../utils/sync/explorer-capability';
import { checkHistory, assertHistoryResponse } from '../../utils/sync/history-incarnation';
import { classifyPullPage } from '../../utils/sync/unavailable-records';
import { defineSyncDataHandler } from '../../sync/gateway/data-handler';
import { hasWorkspaceItemSemantics } from "~~/shared/posts/workspace-item-capability";
import { requireWorkspaceItemCapability } from "../../utils/sync/workspace-item-capability";
/**
 * @module server/api/sync/pull.post
 *
 * Purpose:
 * Retrieves a batch of changes from the server for client-side synchronization.
 *
 * Responsibilities:
 * - Authorizes access (`workspace.read`).
 * - Enforces rate limits (`sync:pull`).
 * - Dispatches to registered SyncGatewayAdapter.
 * - Returns changes + new global cursor (server version).
 */
import { createError } from 'h3';
import {
    PullRequestSchema,
    PullResponseSchema,
    getPullResponseContractError,
} from '~~/shared/sync/schemas';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { recordSyncRequest } from '../../utils/sync/rate-limiter';
import {
    isGenericFileMetaPayload,
    requireFileKindCapability,
} from '../../utils/storage/file-kind-capability';

const MAX_SYNC_PULL_REQUEST_BYTES = 8 * 1024;

/**
 * POST /api/sync/pull
 *
 * Purpose:
 * Client requests "what changed since cursor X?"
 *
 * Behavior:
 * 1. Validates schema and permissions.
 * 2. Checks token bucket rate limiter.
 * 3. Fetches changes via registered SyncGatewayAdapter.
 *
 * Security:
 * - Leaking change logs leaks data; strictly gated by `workspace.read`.
 */
export default defineSyncDataHandler('pull', PullRequestSchema, MAX_SYNC_PULL_REQUEST_BYTES, async (event, request, userId) => {
    recordSyncRequest(userId, 'sync:pull');

    const adapter = getActiveSyncGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Sync adapter not configured' });
    }

    const history = await checkHistory(event, adapter, request, true);
    const page = await adapter.pull(event, request);
    assertHistoryResponse(page.historyIncarnation, history);
    if (request.historyIncarnation !== history &&
        (!page.requiresSnapshot || page.changes.length || page.unavailable?.length || page.hasMore || page.nextCursor !== request.cursor)) {
        throw createError({ statusCode: 502, statusMessage: 'Invalid history discovery envelope' });
    }
    const result = PullResponseSchema.safeParse(
        await classifyPullPage(event, adapter, request, page)
    );
    if (!result.success) {
        throw createError({
            statusCode: 502,
            statusMessage: 'Invalid pull response',
        });
    }

    if (getPullResponseContractError(request, result.data)) {
        throw createError({
            statusCode: 502,
            statusMessage: 'Invalid pull response',
        });
    }

    // Validate the complete page before returning it. An older reader must
    // receive an explicit update boundary instead of a partially applicable
    // change list containing the new generic file kind.
    if (result.data.changes.some((change) =>
        change.op === 'put' &&
        isGenericFileMetaPayload(change.tableName, change.payload)
    )) {
        requireFileKindCapability(request.fileKindCapability);
    }

    if (result.data.changes.some(change =>
        hasWorkspaceItemSemantics(change.tableName, change.payload)
    )) requireWorkspaceItemCapability(request.workspaceItemCapability);

    checkExplorerPage(request.explorerCapability, result.data.changes, result.data.unavailable ?? []);
    return result.data;
});
