import { createError } from 'h3';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { requireExternalStorageGenerationPair } from './generation-coordination';
import { cleanupAllowed, STORAGE_BATCH_LIMIT, storageRetentionSeconds } from './retention-policy';
import { withAdminJournal } from '../../admin/activity/journal';
import type { StorageGenerationCandidatePage } from '../../admin/stores/types';

function qualified(workspaceId: string) {
    const storage = getActiveStorageGatewayAdapter();
    const coordinator = requireExternalStorageGenerationPair(getActiveSyncGatewayAdapter(), storage);
    const reclaimBatch = storage?.externalStorageGenerations?.reclaimBatch;
    if (!storage || typeof reclaimBatch !== 'function' || !cleanupAllowed(storage.id, workspaceId)) throw createError({ statusCode: 503, statusMessage: 'Storage cleanup is not qualified' });
    return {
        coordinator, reclaimBatch, recoverUploads: storage.externalStorageGenerations?.recoverUploads,
        retentionSeconds: storageRetentionSeconds(storage.id),
    };
}

type Selection = { workspaceId: string; cursor?: string; generationIds: string[] };

function executeBatch(actor: string, input: Selection, { coordinator, reclaimBatch, retentionSeconds }: ReturnType<typeof qualified>) {
    return withAdminJournal({ actor, action: 'storage.cleanup', target: { kind: 'workspace', id: input.workspaceId }, before: { cursor: input.cursor ?? null, selected: input.generationIds.length } },
        () => reclaimBatch({ ...input, retentionSeconds, limit: STORAGE_BATCH_LIMIT }, coordinator),
        result => ({ ...result }));
}

export async function runStorageCleanupBatch(actor: string, input: Selection) {
    return executeBatch(actor, input, qualified(input.workspaceId));
}

export async function runAutomaticStorageCleanupBatch(workspaceId: string, cursor?: string) {
    const pair = qualified(workspaceId);
    const { coordinator, retentionSeconds } = pair;
    const inspector = coordinator as typeof coordinator & { inspectCandidates?(input: { workspaceId: string; cursor?: string; retentionSeconds: number; limit: number }): Promise<StorageGenerationCandidatePage> };
    if (!inspector.inspectCandidates) throw createError({ statusCode: 503, statusMessage: 'Storage retention inspection is unavailable' });
    const page = await inspector.inspectCandidates({ workspaceId, cursor, retentionSeconds, limit: STORAGE_BATCH_LIMIT });
    // Provider responses still need runtime validation at the trust boundary.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (page.workspaceId !== workspaceId || page.legacyIncluded !== false || page.retentionSeconds !== retentionSeconds || page.items.length > STORAGE_BATCH_LIMIT) throw new Error('Invalid retention scope');
    const generationIds = page.items.filter(item => item.status === 'eligible' || item.status === 'claimed').map(item => item.generation.generationId);
    if (!generationIds.length) return { nextCursor: page.nextCursor, pending: 0 };
    return executeBatch('system:storage-retention', { workspaceId, cursor, generationIds }, pair);
}

/** The scheduler's explicit workspace allowlist is the only dispatch path.
 * Manual selection of a generation never authorizes unrelated upload cleanup. */
export async function runAutomaticUploadRecoveryBatch(workspaceId: string, cursor?: string) {
    const { coordinator, recoverUploads, retentionSeconds } = qualified(workspaceId);
    if (coordinator.storageProviderId !== 's3' || typeof recoverUploads !== 'function') {
        throw createError({ statusCode: 503, statusMessage: 'Storage upload recovery is not qualified' });
    }
    return withAdminJournal({
        actor: 'system:storage-retention', action: 'storage.upload-recovery',
        target: { kind: 'workspace', id: workspaceId }, before: { retentionSeconds, limit: STORAGE_BATCH_LIMIT },
    }, () => recoverUploads({ workspaceId, cursor, retentionSeconds, limit: STORAGE_BATCH_LIMIT }, coordinator),
    ({ examined, completed, blocked, pending, complete }) => ({ examined, completed, blocked, pending, complete }));
}
