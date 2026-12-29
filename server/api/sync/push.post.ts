import { hasExplorerSemantics } from '~~/shared/explorer/sync-contract';
import { requireExplorerCapability, validateExplorerOperation } from '../../utils/sync/explorer-capability';
import { EXPLORER_CAPABILITY } from '~~/shared/explorer/sync-contract';
import { HistoryRequestFields } from '~~/shared/sync/schemas';
import { checkHistory, assertHistoryResponse } from '../../utils/sync/history-incarnation';
import { prepareSyncWrite, SyncWriteError } from '~~/shared/sync/prepare-sync-write';
import { defineSyncDataHandler } from '../../sync/gateway/data-handler';
import { WORKSPACE_ITEM_CAPABILITY } from "~~/shared/posts/workspace-item-capability";
import { hasWorkspaceItemSemantics } from '~~/shared/posts/workspace-item-capability';
import { requireWorkspaceItemCapability } from '../../utils/sync/workspace-item-capability';
/**
 * @module server/api/sync/push.post
 *
 * Purpose:
 * Receives a batch of local mutations (ops) and pushes them to the server.
 *
 * Responsibilities:
 * - Bounds the request body before parsing.
 * - Authorizes write access (`workspace.write`).
 * - Records rate limits on admission.
 * - Validates each operation independently and returns mixed HTTP 200 results.
 * - Dispatches valid ops to the registered SyncGatewayAdapter.
 */
import { createError } from 'h3';
import { z } from 'zod';
import {
    PendingOpSchema,
    PushResultSchema,
    SyncScopeSchema,
    MAX_SYNC_PUSH_BATCH_BYTES,
    MAX_SYNC_PUSH_BATCH_OPS,
    getPushResultContractError,
} from '~~/shared/sync/schemas';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { recordSyncRequest } from '../../utils/sync/rate-limiter';
import {
    isGenericFileMetaPayload,
    requireFileKindCapability,
} from '../../utils/storage/file-kind-capability';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';

type PendingOp = z.infer<typeof PendingOpSchema>;
type PushResultItem = z.infer<typeof PushResultSchema>['results'][number];

const PushEnvelopeSchema = z.object({
    ...HistoryRequestFields,
    storedRecordCapability: z.literal('stored-record-v1').optional(),
    scope: SyncScopeSchema,
    ops: z.array(z.unknown()).max(MAX_SYNC_PUSH_BATCH_OPS),
    fileKindCapability: z.literal(FILE_KIND_CAPABILITY).optional(),
    workspaceItemCapability: z.literal(WORKSPACE_ITEM_CAPABILITY).optional(),
    explorerCapability: z.literal(EXPLORER_CAPABILITY).optional(),
});

function opIdFromUnknown(op: unknown, index: number): string {
    if (
        op &&
        typeof op === 'object' &&
        'stamp' in op &&
        op.stamp &&
        typeof op.stamp === 'object' &&
        'opId' in op.stamp &&
        typeof op.stamp.opId === 'string' &&
        op.stamp.opId.length > 0
    ) {
        return op.stamp.opId;
    }
    return `invalid-op-${index}`;
}

function validationFailure(opId: string, error: string): PushResultItem {
    return {
        opId,
        success: false,
        error,
        errorCode: 'VALIDATION_ERROR',
    };
}

function validateOneOp(
    raw: unknown,
    index: number
): { op?: PendingOp; result?: PushResultItem } {
    const parsed = PendingOpSchema.safeParse(raw);
    if (!parsed.success) {
        return {
            result: validationFailure(
                opIdFromUnknown(raw, index),
                parsed.error.message
            ),
        };
    }

    try {
        return { op: { ...parsed.data, ...prepareSyncWrite(parsed.data) } };
    } catch (error) {
        if (!(error instanceof SyncWriteError)) throw error;
        return { result: { opId: parsed.data.stamp.opId, success: false, error: error.message, errorCode: error.code } };
    }
}

/**
 * POST /api/sync/push
 *
 * Behavior:
 * 1. Bounds JSON body.
 * 2. Authenticates and authorizes workspace.write.
 * 3. Records the request against the push rate limit.
 * 4. Validates each op; invalid ops become mixed 200 results.
 * 5. Rechecks live membership, then forwards valid ops to the adapter.
 */
export default defineSyncDataHandler('push', PushEnvelopeSchema, MAX_SYNC_PUSH_BATCH_BYTES, async (event, request, userId, authorize) => {
    recordSyncRequest(userId, 'sync:push');

    const adapter = getActiveSyncGatewayAdapter();
    const history = await checkHistory(event, adapter, request);

    // A UUID denotes one immutable intent. Reject aliases before validating
    // or dispatching any op; correspondence cannot represent duplicates.
    const seenOpIds = new Set<string>();
    for (const raw of request.ops) {
        if (!raw || typeof raw !== 'object' || !('stamp' in raw)) continue;
        const stamp = raw.stamp;
        if (!stamp || typeof stamp !== 'object' || !('opId' in stamp) || typeof stamp.opId !== 'string') continue;
        if (seenOpIds.has(stamp.opId)) {
            throw createError({ statusCode: 400, statusMessage: 'Duplicate push operation ID' });
        }
        seenOpIds.add(stamp.opId);
    }

    const merged = new Array<PushResultItem>(request.ops.length);
    const validOps: PendingOp[] = [];
    const validIndexes: number[] = [];

    for (const [index, raw] of request.ops.entries()) {
        const { op, result } = validateOneOp(raw, index);
        if (result) {
            merged[index] = result;
            continue;
        }
        validOps.push(op!);
        validIndexes.push(index);
    }

    if (validOps.length === 0) {
        return {
            historyIncarnation: history,
            results: merged,
            serverVersion: 0,
        };
    }

    if (validOps.some((op) =>
        op.operation === 'put' &&
        isGenericFileMetaPayload(op.tableName, op.payload)
    )) {
        requireFileKindCapability(request.fileKindCapability);
    }

    if (validOps.some(op => hasWorkspaceItemSemantics(op.tableName, op.payload))) {
        requireWorkspaceItemCapability(request.workspaceItemCapability);
    }
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Sync adapter not configured' });
    }
    if (validOps.some(op => hasWorkspaceItemSemantics(op.tableName, op.payload)) && adapter.capabilities?.workspaceItems !== 'v1') {
        throw createError({ statusCode: 503, statusMessage: 'The selected sync provider needs workspace Files support' });
    }

    const explorerOps = validOps.filter(op => hasExplorerSemantics(op.tableName, op.pk, op.payload));
    if (explorerOps.length) {
        requireExplorerCapability(request.explorerCapability);
        const capability = adapter.getExplorerCapability
            ? await adapter.getExplorerCapability(event, request.scope)
            : adapter.capabilities?.explorer;
        if (capability !== EXPLORER_CAPABILITY) {
            throw createError({ statusCode: 503, statusMessage: 'The selected sync provider needs Explorer support' });
        }
        for (const op of explorerOps) validateExplorerOperation(op);
    }
    const normalizedBatch = {
        historyIncarnation: history,
        historyIncarnationCapability: 'incarnation-v1' as const,
        scope: request.scope,
        ops: validOps,
        ...(request.explorerCapability ? { explorerCapability: request.explorerCapability } : {}),
        ...(request.storedRecordCapability ? { storedRecordCapability: request.storedRecordCapability } : {}),
        ...(request.workspaceItemCapability ? { workspaceItemCapability: request.workspaceItemCapability } : {}),
    };

    await authorize();
    const adapterResult = PushResultSchema.safeParse(
        await adapter.push(event, normalizedBatch)
    );
    if (
        !adapterResult.success ||
        getPushResultContractError(normalizedBatch, adapterResult.data)
    ) {
        throw createError({
            statusCode: 502,
            statusMessage: 'Invalid push response',
        });
    }

    if (request.storedRecordCapability !== 'stored-record-v1' &&
        adapterResult.data.results.some(item => item.errorCode === 'STORED_RECORD_UNAVAILABLE')) {
        throw createError({ statusCode: 426, statusMessage: 'Update OR3 Chat to recover unavailable stored records',
            data: { code: 'OR3_SYNC_UPDATE_REQUIRED', requiredCapability: 'stored-record-v1' } });
    }
    assertHistoryResponse(adapterResult.data.historyIncarnation, history);
    const adapterByOpId = new Map(
        adapterResult.data.results.map((item) => [item.opId, item])
    );
    for (let i = 0; i < validIndexes.length; i++) {
        const index = validIndexes[i]!;
        const op = validOps[i]!;
        const item = adapterByOpId.get(op.stamp.opId);
        if (item) merged[index] = item;
    }

    return {
        historyIncarnation: history,
        results: merged,
        serverVersion: adapterResult.data.serverVersion,
    };
});
