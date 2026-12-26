import { randomUUID } from 'node:crypto';
import { createError } from 'h3';
import type { StorageGatewayAdapter, StorageReclamationProgress } from '../../storage/gateway/types';
import type { ExternalStorageGenerationRecord } from '../../storage/gateway/generation-lifecycle';
import type { VersionedStorageDependencies } from '../../../packages/versioned-storage/runtime/server/versioned-runtime';
import { assertVersionedJournalGuard } from './versioned-journal';
import { cleanupAllowed, S3_RETENTION_SECONDS, STORAGE_BATCH_LIMIT } from './retention-policy';

type Methods = NonNullable<StorageGatewayAdapter['externalStorageGenerations']>;
type Reclaim = NonNullable<Methods['reclaimBatch']>;
type Recover = NonNullable<Methods['recoverUploads']>;

function guard(deps: VersionedStorageDependencies, input: Parameters<Recover>[0], coordinator: Parameters<Recover>[1]) {
    if (!deps.cleanupEnabled || !cleanupAllowed('s3', input.workspaceId) || deps.coordinator !== coordinator || coordinator.storageProviderId !== 's3'
        || deps.store.namespaceId !== deps.namespaceId) {
        throw createError({ statusCode: 503, statusMessage: 'Versioned recovery is unavailable' });
    }
    assertVersionedJournalGuard(coordinator);
    if (input.retentionSeconds !== S3_RETENTION_SECONDS || !Number.isSafeInteger(input.limit)
        || input.limit < 1 || input.limit > STORAGE_BATCH_LIMIT || !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid recovery bounds' });
    }
}

function progress(examined: number, nextCursor: string | null): StorageReclamationProgress {
    return { examined, completed: 0, blocked: 0, pending: 0, complete: nextCursor === null, nextCursor };
}

/** Recover MIME from the original immutable allocation and verify its ledger
 * projection. Abandonment claims belong exclusively to upload recovery. */
async function materializedSpec(deps: VersionedStorageDependencies, generation: ExternalStorageGenerationRecord) {
    const row = deps.getRawDb().prepare(`SELECT intent_id, user_id FROM storage_generation_uploads
        WHERE workspace_id = ? AND generation_id = ? AND storage_provider_id = 's3'
          AND namespace_id = ? AND purpose = 'upload' AND state = 'materialized'
          AND published_generation_id = generation_id
          AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads pending
              WHERE pending.generation_id = ? AND pending.state IN ('published_pending_metadata','abandon_claimed'))`)
        .get(generation.workspaceId, generation.generationId, deps.namespaceId, generation.generationId) as
            { intent_id: string; user_id: string } | undefined;
    if (!row) return null;
    const intent = await deps.coordinator.getGenerationUpload({
        ...generation, intentId: row.intent_id, userId: row.user_id,
    });
    if (intent?.purpose !== 'upload' || intent.state !== 'materialized' || intent.storageProviderId !== 's3'
        || intent.namespaceId !== deps.namespaceId || intent.generationId !== generation.generationId
        || intent.workspaceId !== generation.workspaceId || intent.hash !== generation.hash
        || intent.sizeBytes !== generation.sizeBytes || intent.storageId !== generation.storageId
        || deps.store.storageId(intent) !== generation.storageId) return null;
    return {
        workspaceId: intent.workspaceId, hash: intent.hash, generationId: intent.generationId,
        sizeBytes: intent.sizeBytes, mimeType: intent.mimeType,
    };
}

function isManagedPage(page: { scope: unknown; legacyIncluded: unknown }) {
    return page.scope === 'managed_generations_only' && page.legacyIncluded === false;
}

export function createVersionedReclaimBatch(deps: VersionedStorageDependencies): Reclaim {
    return async (input, coordinator) => {
        guard(deps, input, coordinator);
        const { workspaceId, cursor, retentionSeconds, limit, generationIds } = input;
        if (!generationIds.length || generationIds.length > limit || new Set(generationIds).size !== generationIds.length) {
            throw createError({ statusCode: 400, statusMessage: 'Invalid generation selection' });
        }
        const page = await deps.coordinator.inspectCandidates({ workspaceId, cursor, retentionSeconds, limit });
        const current = new Map(page.items.map(item => [item.generation.generationId, item]));
        if (page.workspaceId !== workspaceId || page.retentionSeconds !== retentionSeconds
            || !isManagedPage(page)
            || page.items.length > limit || current.size !== page.items.length
            || page.items.some(item => item.generation.workspaceId !== workspaceId)
            || generationIds.some(id => !current.has(id))) {
            throw createError({ statusCode: 409, statusMessage: 'Storage selection changed. Inspect again.' });
        }

        const result = progress(generationIds.length, page.nextCursor);
        for (const id of generationIds) {
            const { status, generation } = current.get(id)!;
            const eligible = status === 'eligible' && generation.state === 'verified' && !generation.claimId;
            const resume = status === 'claimed' && generation.state === 'claimed' && generation.claimId;
            if ((!eligible && !resume) || !Number.isSafeInteger(page.observedAt) ||
                !Number.isSafeInteger(generation.lastActivityAt) || page.observedAt - generation.lastActivityAt < retentionSeconds) {
                result.blocked++;
                continue;
            }
            try {
                const spec = await materializedSpec(deps, generation);
                if (!spec) { result.blocked++; continue; }
                // The gateway repeats eligibility inside SQLite's write lock
                // and verifies physical removal before releasing quota.
                const claimId = generation.claimId ?? randomUUID();
                const outcome = await deps.gateway.reclaim(spec, { retentionSeconds, claimId });
                if (outcome.status === 'blocked') result.blocked++;
                else if (outcome.generation.state === 'deleted' && outcome.generation.claimId === claimId
                    && outcome.generation.generationId === id && outcome.generation.workspaceId === workspaceId
                    && outcome.generation.storageId === generation.storageId) result.completed++;
                else result.pending++;
            } catch {
                // A transport failure says nothing about removal. Resume the
                // same durable claim on retry, including after a restart.
                result.pending++;
            }
        }
        return result;
    };
}

/** Scheduler only. This independent cursor covers workspaces where no
 * generation was published, including failed initial allocation. */
export function createVersionedUploadRecovery(deps: VersionedStorageDependencies): Recover {
    return async (input, coordinator) => {
        guard(deps, input, coordinator);
        const { workspaceId, limit, cursor } = input;
        const page = await deps.coordinator.listGenerationUploadRecovery({ workspaceId, limit, cursor });
        if (page.items.length > limit || (page.hasMore && !page.nextCursor)) {
            throw createError({ statusCode: 502, statusMessage: 'Invalid upload recovery scope' });
        }
        for (const observed of page.items) {
            if (observed.state !== 'reserved') continue;
            // A crash before writing .ready.json must not hold this hash
            // forever. Reconcile only the exact expired SQLite reservation.
            // No upload URL is signed or extended.
            if (observed.workspaceId !== workspaceId || observed.namespaceId !== deps.namespaceId
                || observed.storageProviderId !== 's3' || observed.purpose !== 'upload') continue;
            try {
                const current = await deps.coordinator.getGenerationUpload(observed);
                if (current?.state !== 'reserved' || current.purpose !== 'upload'
                    || current.namespaceId !== deps.namespaceId || current.storageProviderId !== 's3'
                    || current.workspaceId !== workspaceId || current.expiresAt !== observed.expiresAt
                    || current.storageId !== observed.storageId || deps.store.storageId(current) !== current.storageId) continue;
                await deps.store.allocate(current);
            } catch {
                // The authoritative recovery below re-inspects durable
                // readiness. Missing or contradictory receipts stay held.
            }
        }
        const recovered = await deps.gateway.recover(input);
        if (recovered.items.length > limit || (recovered.hasMore && !recovered.nextCursor)) {
            throw createError({ statusCode: 502, statusMessage: 'Invalid upload recovery result' });
        }
        const result = progress(recovered.items.length, recovered.nextCursor ?? null);
        for (const item of recovered.items) {
            if (item.status === 'abandoned') result.completed++;
            else if (item.status === 'retained' && item.reason !== 'readiness_unverified') result.blocked++;
            else result.pending++;
        }
        return result;
    };
}
