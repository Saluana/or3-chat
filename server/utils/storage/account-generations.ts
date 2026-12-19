import { randomUUID } from 'node:crypto';
import type { ExternalStorageGenerationUploadKey } from '../../storage/gateway/generation-upload';
import type { VersionedStorageDependencies } from '../../../packages/versioned-storage/runtime/server/versioned-runtime';
import { assertVersionedJournalGuard } from './versioned-journal';
import { STORAGE_BATCH_LIMIT } from './retention-policy';

interface Input {
    workspaceId: string;
    fencedAt: number;
    assertFenced: () => void | boolean | Promise<void | boolean>;
    deps: VersionedStorageDependencies;
}
type Progress = { state: 'waiting' | 'pending' | 'complete' };
type Item = ExternalStorageGenerationUploadKey & { claimId: string | null; kind: 'abandon' | 'retire' };

function requireProof(value: unknown): asserts value {
    if (!value) throw new Error('Account storage proof unavailable');
}

/** Closed personal workspaces only. The normal retention worker cannot call
 * this path. Its replacement for the 30-day Trash policy is a durable closure
 * decision, complete write fence, and drain of all possible signed grants.
 * No SQL mutation, raw S3 delete or synthetic generation is permitted here.
 */
export async function eraseAccountGenerationBatch(input: Input): Promise<Progress> {
    const { workspaceId, fencedAt, deps, assertFenced } = input;
    const { coordinator, store, namespaceId } = deps;
    const now = Math.floor(Date.now() / 1000);
    const quotaVersion: unknown = coordinator.retainedGenerationQuotaVersion;
    requireProof(/^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId) && Number.isSafeInteger(fencedAt)
        && fencedAt > 0 && fencedAt <= now && deps.cleanupEnabled && deps.sync.id === 'sqlite'
        && coordinator.storageProviderId === 's3' && quotaVersion === 1
        && store.namespaceId === namespaceId);
    const db = deps.getRawDb();
    async function authorize() {
        const result = await assertFenced();
        requireProof((result === undefined || result === true) && db === deps.getRawDb());
        assertVersionedJournalGuard(coordinator);
    }
    await authorize();
    // The maximum managed grant lasts 900 seconds. Drain both it and a
    // second interval for in-flight transfers before touching any payload.
    if (now - fencedAt < 1800) return { state: 'waiting' };
    requireProof(!db.prepare("SELECT 1 FROM storage_generation_uploads WHERE workspace_id=? AND (storage_provider_id IS NOT 's3' OR namespace_id IS NOT ?) LIMIT 1")
        .get(workspaceId, namespaceId));
    requireProof(!db.prepare("SELECT 1 FROM storage_object_generations WHERE workspace_id=? AND storage_provider_id IS NOT 's3' LIMIT 1")
        .get(workspaceId));

    // Scan unfinished rows directly. The provider's general recovery cursor
    // also walks terminal history and cannot be used as a completion proof.
    // Restore holds and unpublished allocations must use their own claim.
    const pending = db.prepare("SELECT 1 FROM storage_generation_uploads WHERE workspace_id=? AND state NOT IN ('materialized','abandoned') LIMIT 1");
    const unfinished = db.prepare("SELECT 1 FROM storage_object_generations WHERE workspace_id=? AND state<>'deleted' LIMIT 1");
    const page = db.prepare(
        "SELECT workspace_id workspaceId, hash, generation_id generationId, user_id userId, intent_id intentId, claim_id claimId, 'abandon' kind " +
        "FROM storage_generation_uploads WHERE workspace_id=? AND state NOT IN ('materialized','abandoned') " +
        "UNION ALL SELECT g.workspace_id, g.hash, g.generation_id, u.user_id, u.intent_id, g.claim_id, 'retire' " +
        "FROM storage_object_generations g JOIN storage_generation_uploads u ON u.generation_id=g.generation_id " +
        "AND u.workspace_id=g.workspace_id AND u.storage_id=g.storage_id AND u.hash=g.hash AND u.size_bytes=g.size_bytes " +
        "AND u.purpose='upload' AND u.state='materialized' AND u.published_generation_id=g.generation_id " +
        "WHERE g.workspace_id=? AND g.state<>'deleted' AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads h " +
        "WHERE h.generation_id=g.generation_id AND h.state NOT IN ('materialized','abandoned')) LIMIT ?",
    ).all(workspaceId, workspaceId, STORAGE_BATCH_LIMIT) as Item[];

    for (const row of page) {
        await authorize();
        let intent = await coordinator.getGenerationUpload(row);
        requireProof(intent && intent.workspaceId === workspaceId && intent.namespaceId === namespaceId
            && intent.storageProviderId === 's3' && intent.storageId === store.storageId(intent)
            && intent.intentId === row.intentId && intent.generationId === row.generationId && intent.hash === row.hash);
        const claimId = row.claimId ?? randomUUID();
        if (row.kind === 'retire') {
            requireProof(intent.state === 'materialized' && intent.purpose === 'upload');
            await authorize();
            // The journal-backed provider repeats canonical reference, quota,
            // immutable identity, and claim checks before remote removal.
            await deps.gateway.reclaim(intent, { retentionSeconds: 0, claimId });
            continue;
        }
        if (intent.expiresAt > now && intent.state !== 'abandon_claimed') continue;
        if (intent.state === 'reserved') {
            requireProof(intent.purpose === 'upload');
            // A crash can occur between reservation and writing the readiness
            // object. Allocate only that exact binding. Never mint a new URL.
            await authorize();
            const ready = await store.allocate(intent);
            requireProof(ready.storageId === intent.storageId && ready.namespaceId === namespaceId);
            await authorize();
            intent = (await coordinator.markGenerationUploadReady({ ...intent, readyReceiptId: ready.readyReceiptId })).intent;
        }
        const key = { ...intent, claimId };
        await authorize();
        const claim = await coordinator.claimAbandonedGenerationUpload({ ...key, retentionSeconds: 0 });
        if (claim.status === 'blocked') continue;
        await authorize();
        await store.removeAbandoned(intent, key, coordinator);
        await authorize();
        await coordinator.completeGenerationUploadAbandonment(key);
    }
    await authorize();
    if (pending.get(workspaceId) || unfinished.get(workspaceId)) return { state: 'pending' };
    // Refuse to finish on missing or mismatched terminal acknowledgments.
    requireProof(!db.prepare(
        "SELECT 1 FROM storage_generation_uploads u LEFT JOIN storage_object_generations g ON g.generation_id=u.generation_id " +
        "WHERE u.workspace_id=? AND ((u.state='abandoned' AND (u.claim_id IS NULL OR u.deleted_at IS NULL)) " +
        "OR ((u.state='materialized' OR u.published_generation_id IS NOT NULL) AND (g.state IS NOT 'deleted' OR g.deleted_at IS NULL " +
        "OR g.claim_id IS NULL OR g.workspace_id IS NOT u.workspace_id OR g.storage_id IS NOT u.storage_id OR g.hash IS NOT u.hash))) LIMIT 1",
    ).get(workspaceId));
    return { state: 'complete' };
}
