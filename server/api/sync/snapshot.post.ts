import { checkExplorerPage } from '../../utils/sync/explorer-capability';
import { checkHistory, assertHistoryResponse } from '../../utils/sync/history-incarnation';
import { classifySnapshotPage } from '../../utils/sync/unavailable-records';
import { defineSyncDataHandler } from '../../sync/gateway/data-handler';
import { hasWorkspaceItemSemantics } from "~~/shared/posts/workspace-item-capability";
import { requireWorkspaceItemCapability } from "../../utils/sync/workspace-item-capability";
/**
 * @module server/api/sync/snapshot.post
 *
 * Returns one bounded page from a provider's consistent materialized snapshot.
 * Fresh clients atomically install the full page chain before replaying changes
 * strictly after its high-watermark.
 */
import { createError } from 'h3';
import {
    MAX_SYNC_SNAPSHOT_REQUEST_BYTES,
    SnapshotRequestSchema,
    SnapshotResponseSchema,
    getSnapshotResponseContractError,
} from '~~/shared/sync/schemas';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { recordSyncRequest } from '../../utils/sync/rate-limiter';
import {
    isGenericFileMetaPayload,
    requireFileKindCapability,
} from '../../utils/storage/file-kind-capability';

export default defineSyncDataHandler('snapshot', SnapshotRequestSchema, MAX_SYNC_SNAPSHOT_REQUEST_BYTES, async (event, request, userId) => {
    const adapter = getActiveSyncGatewayAdapter();
    if (!adapter?.snapshot) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Snapshot bootstrap unavailable for active sync adapter',
        });
    }

    recordSyncRequest(userId, 'sync:snapshot');

    const history = await checkHistory(event, adapter, request, request.historyIncarnation === null && !request.pageToken);
    const page = await adapter.snapshot(event, request);
    assertHistoryResponse(page.historyIncarnation, history);
    const response = SnapshotResponseSchema.safeParse(
        await classifySnapshotPage(event, adapter, request, page)
    );
    if (!response.success) {
        throw createError({ statusCode: 502, statusMessage: 'Invalid snapshot response' });
    }
    if (getSnapshotResponseContractError(request, response.data)) {
        throw createError({ statusCode: 502, statusMessage: 'Invalid snapshot response' });
    }

    // Snapshot pages are collected before installation, so reject the whole
    // page before any caller can apply a partial generic-file record.
    if (response.data.items.some((item) =>
        item.kind === 'row' &&
        isGenericFileMetaPayload(item.tableName, item.payload)
    )) {
        requireFileKindCapability(request.fileKindCapability);
    }

    checkExplorerPage(request.explorerCapability, response.data.items, response.data.unavailable ?? []);
    if (response.data.items.some(item => item.kind === "row" && hasWorkspaceItemSemantics(item.tableName, item.payload))) requireWorkspaceItemCapability(request.workspaceItemCapability);
    return response.data;
});
