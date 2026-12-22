import { createError, isError, type H3Event } from 'h3';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import type { PresignUploadRequest, PresignUploadResponse, StorageGatewayAdapter } from '../../storage/gateway/types';
import type { ExternalStorageGenerationUploadIntent } from '../../storage/gateway/generation-upload';
import { requireStorageWorkspaceAccess } from './workspace-access';
import { createVersionedReclaimBatch, createVersionedUploadRecovery } from './versioned-recovery';
import type { VersionedStorageDependencies as Pair } from '../../../packages/versioned-storage/runtime/server/versioned-runtime';

function fail(statusCode: number, statusMessage: string): never {
    throw createError({ statusCode, statusMessage });
}

function digest(hash: string) {
    const match = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(hash);
    if (!match) fail(400, 'Versioned uploads require a SHA-256 hash');
    return match[1]!.toLowerCase();
}

function mime(value: string) {
    const type = value.split(';', 1)[0]?.trim().toLowerCase();
    if (!type || !/^[\w.+-]+\/[\w.+-]+$/.test(type)) fail(400, 'Invalid file type');
    return type;
}

function conflict(): never {
    fail(409, 'Storage generation is unavailable or has changed');
}

// Credentials, object keys, SQL and SDK response bodies never cross this boundary.
async function safe<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
        if (isError(error)) throw error;
        if (error instanceof Error) {
            if (error.message === 'Workspace storage quota exceeded') {
                throw createError({ statusCode: 413, statusMessage: error.message, data: { code: 'storage_quota_exceeded' } });
            }
            if (/^(Legacy storage adoption|Storage generation cannot adopt legacy|Current storage generation|Storage upload already has an active|Storage restore metadata is already live|Foreign generation target|Generation target mismatch)/.test(error.message)) conflict();
        }
        fail(503, 'Versioned storage could not be verified');
    }
}

async function authorize(event: H3Event, workspaceId: string, permission: 'workspace.read' | 'workspace.write' | 'workspace.settings.manage') {
    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user?.id) fail(401, 'Unauthorized');
    requireCan(session, permission, { kind: 'workspace', id: workspaceId });
    return session;
}

type Head = {
    generationId: string;
    storageId: string;
    namespaceId: string;
    readyReceiptId: string;
    sizeBytes: number;
    mimeType: string;
    state: 'verified' | 'claimed' | 'deleted';
    origin: 'materialized' | 'published_pending_metadata' | 'abandon_claimed' | 'abandoned';
};

// The durable head selects the target. Query hints never authorize a write.
// Every mutation still passes through the guarded SQLite coordinator.
function head(pair: Pair, workspaceId: string, hash: string) {
    const row = pair.getRawDb().prepare(`
        SELECT h.generation_id AS generationId, g.storage_id AS storageId,
               g.size_bytes AS sizeBytes, g.state, u.namespace_id AS namespaceId,
               u.mime_type AS mimeType, u.state AS origin, u.ready_receipt_id AS readyReceiptId
          FROM storage_object_heads h
          LEFT JOIN storage_object_generations g ON g.generation_id = h.generation_id
               AND g.workspace_id = h.workspace_id AND g.hash = h.hash AND g.storage_provider_id = 's3'
          LEFT JOIN storage_generation_uploads u ON u.generation_id = g.generation_id
               AND u.purpose = 'upload' AND u.workspace_id = g.workspace_id AND u.hash = g.hash
               AND u.storage_id = g.storage_id AND u.size_bytes = g.size_bytes AND u.storage_provider_id = 's3'
         WHERE h.workspace_id = ? AND h.hash = ?`).get(workspaceId, hash) as Head | undefined;
    if (!row) return;
    const spec = { ...row, workspaceId, hash: 'sha256:' + hash };
    if (!row.readyReceiptId || row.namespaceId !== pair.namespaceId || pair.store.storageId(spec) !== row.storageId) conflict();
    return spec;
}

type Target = NonNullable<ReturnType<typeof head>>;

async function confirmed(pair: Pair, target: Target) {
    const generation = await pair.coordinator.getGeneration(target);
    const current = head(pair, target.workspaceId, digest(target.hash));
    if (generation?.state !== 'verified' || generation.storageId !== target.storageId ||
        generation.sizeBytes !== target.sizeBytes || current?.state !== 'verified' ||
        current.generationId !== target.generationId || current.storageId !== target.storageId ||
        current.readyReceiptId !== target.readyReceiptId) {
        conflict();
    }
}

async function pending(pair: Pair, workspaceId: string, hash: string, userId: string) {
    const key = pair.getRawDb().prepare(`
        SELECT intent_id AS intentId, generation_id AS generationId
          FROM storage_generation_uploads WHERE workspace_id = ? AND hash = ?
           AND state IN ('reserved','ready','published_pending_metadata')`
    ).get(workspaceId, hash) as { intentId: string; generationId: string } | undefined;
    if (!key) return;
    const intent = await pair.coordinator.getGenerationUpload({ ...key, workspaceId, hash, userId });
    if (!intent || intent.storageProviderId !== 's3' || intent.namespaceId !== pair.namespaceId ||
        intent.storageId !== pair.store.storageId(intent)) conflict();
    return intent;
}

async function resume(pair: Pair, intent: ExternalStorageGenerationUploadIntent, input: PresignUploadRequest) {
    const now = () => Math.floor(Date.now() / 1000);
    if (intent.purpose !== 'upload' || intent.expiresAt <= now() || intent.createdAt > now() ||
        input.expectedStorageId !== undefined || intent.sizeBytes !== input.sizeBytes || intent.mimeType !== input.mimeType) conflict();
    const receipt = await pair.store.allocate(intent);
    const ready = await pair.coordinator.markGenerationUploadReady({ ...intent, readyReceiptId: receipt.readyReceiptId });
    if (ready.intent.state !== 'ready' || ready.intent.storageId !== intent.storageId ||
        ready.intent.readyReceiptId !== receipt.readyReceiptId || ready.intent.expiresAt !== intent.expiresAt) conflict();
    const start = now();
    const remaining = Math.min(intent.expiresAt - start, pair.uploadLifetimeSeconds,
        Math.floor((input.expiresInMs ?? Infinity) / 1000));
    if (remaining < 1) conflict();
    const signed = await pair.store.presignUpload(intent, remaining);
    const after = await pair.coordinator.getGenerationUpload(intent);
    if (start + remaining <= now() || after?.state !== 'ready' || after.storageId !== intent.storageId ||
        after.readyReceiptId !== receipt.readyReceiptId) conflict();
    return { ...signed, intentId: intent.intentId, storageId: intent.storageId, method: 'PUT', expiresAt: (start + remaining) * 1000 };
}

async function upload(pair: Pair, event: H3Event, request: PresignUploadRequest): Promise<PresignUploadResponse> {
    const { workspaceId, expectedStorageId, sizeBytes, workspaceQuotaBytes } = request;
    const session = await authorize(event, workspaceId, 'workspace.write');
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > pair.maxUploadBytes) fail(413, 'Invalid upload size');
    if (request.expiresInMs !== undefined && (!Number.isSafeInteger(request.expiresInMs) || request.expiresInMs < 1000)) {
        fail(400, 'Invalid credential lifetime');
    }
    const hash = digest(request.hash);
    const input = { ...request, hash: 'sha256:' + hash, mimeType: mime(request.mimeType) };
    const hold = await pending(pair, workspaceId, hash, session.user!.id);
    if (hold?.state === 'reserved' || hold?.state === 'ready') return resume(pair, hold, input);
    const target = head(pair, workspaceId, hash);
    if (!target || target.state === 'deleted') {
        if (hold || expectedStorageId !== undefined) conflict();
        // The provider rejects legacy retained hashes, unknown references,
        // overlapping writers and unacknowledged claims in one transaction.
        return pair.gateway.adapter.presignUpload(event, input);
    }
    if (target.state !== 'verified' || target.mimeType !== input.mimeType || target.sizeBytes !== sizeBytes ||
        (expectedStorageId !== undefined && target.storageId !== expectedStorageId)) conflict();
    const reused = { reused: true as const, url: '', storageId: target.storageId };
    await confirmed(pair, target);
    if (hold) {
        if (hold.state !== 'published_pending_metadata' || hold.generationId !== target.generationId ||
            hold.storageId !== target.storageId || hold.sizeBytes !== sizeBytes || hold.mimeType !== input.mimeType ||
            (hold.purpose === 'restore' && !expectedStorageId)) conflict();
        const receipt = await pair.store.verifyPublication(target);
        if (receipt.readyReceiptId !== hold.readyReceiptId || receipt.readyReceiptId !== target.readyReceiptId) conflict();
        await confirmed(pair, target);
        return reused;
    }
    if (target.origin !== 'materialized' || !pair.sync.queryCanonicalStorage) conflict();
    const page = await pair.sync.queryCanonicalStorage(event, {
        kind: 'live_metadata', scope: { workspaceId }, hash, limit: 2,
    });
    if (page.hasMore || page.items.length > 1) conflict();
    const live = page.items[0];
    if (live) {
        if (live.kind !== 'metadata' || live.storageId !== target.storageId || digest(live.hash) !== hash ||
            live.sizeBytes !== sizeBytes || live.mimeType !== target.mimeType) conflict();
        const receipt = await pair.store.verifyPublication(target);
        if (receipt.readyReceiptId !== target.readyReceiptId) conflict();
        await confirmed(pair, target);
        return reused;
    }
    // An explicit restore binds the old ID. A guessed digest must not
    // resurrect another workspace member's trashed object.
    if (!expectedStorageId) conflict();
    const reservation = await pair.gateway.reserveRestore(event, { ...target, workspaceQuotaBytes });
    return { ...reused, ...reservation };
}

function managedId(id: string | undefined) {
    return !!id && /(?:^|\/)or3-generations-v1\//.test(id);
}

async function download(pair: Pair, event: H3Event, input: Parameters<StorageGatewayAdapter['presignDownload']>[1]) {
    await authorize(event, input.workspaceId, 'workspace.read');
    const query = pair.sync.queryCanonicalStorage;
    if (!query) fail(503, 'Storage authorization is unavailable');
    const page = await query.call(pair.sync, event, { kind: 'live_metadata', scope: { workspaceId: input.workspaceId }, hash: input.hash, limit: 2 });
    const row = page.items[0];
    if (page.hasMore || page.items.length !== 1 || row?.kind !== 'metadata' || !row.storageId ||
        (input.storageId !== undefined && row.storageId !== input.storageId)) fail(404, 'File not found');
    const canonical = { ...input, storageId: row.storageId };
    if (managedId(row.storageId)) {
        const target = head(pair, input.workspaceId, digest(input.hash));
        if (!target || target.state !== 'verified' || target.origin !== 'materialized' ||
            target.storageId !== row.storageId || target.sizeBytes !== row.sizeBytes || target.mimeType !== row.mimeType) conflict();
        const signed = await pair.gateway.adapter.presignDownload(event, canonical);
        await confirmed(pair, target);
        return signed;
    }
    // Legacy S3 additionally requires the exact workspace/hash key and the
    // provider commit marker. A damaged managed binding never falls back.
    if (/^(?:sha256:)?[0-9a-f]{64}$/i.test(input.hash) && head(pair, input.workspaceId, digest(input.hash))) conflict();
    return pair.legacy.presignDownload(event, canonical);
}

// Workspace exports may include retained Trash. The public signer remains
// live-only. The backup route streams and checks the bytes against its snapshot.
async function backup(pair: Pair, event: H3Event, { signal, ...input }: Parameters<NonNullable<StorageGatewayAdapter['readBackupFile']>>[1]) {
    const session = await authorize(event, input.workspaceId, 'workspace.settings.manage');
    await requireStorageWorkspaceAccess(event, session, input.workspaceId, 'workspace.settings.manage');
    const target = /^(?:sha256:)?[0-9a-f]{64}$/i.test(input.hash)
        ? head(pair, input.workspaceId, digest(input.hash)) : undefined;
    let url: string;
    if (target) {
        if (target.storageId !== input.storageId || target.origin !== 'materialized') conflict();
        await confirmed(pair, target);
        url = await pair.store.presignDownload(target, Math.min(120, pair.uploadLifetimeSeconds));
        await confirmed(pair, target);
    } else {
        if (managedId(input.storageId)) conflict();
        url = (await pair.legacy.presignDownload(event, { ...input, disposition: 'attachment' })).url;
    }
    const response = await fetch(url, { redirect: 'error', signal: signal ?? AbortSignal.timeout(120_000) });
    try {
        await requireStorageWorkspaceAccess(event, session, input.workspaceId, 'workspace.settings.manage');
        if (target) await confirmed(pair, target);
        return response;
    } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
    }
}

export function createVersionedStorageAdapter(pair: Pair): StorageGatewayAdapter {
    // Check the runtime provider contract even when the paired types agree.
    const quotaVersion: unknown = pair.coordinator.retainedGenerationQuotaVersion;
    if (pair.legacy.id !== 's3' || pair.gateway.adapter.id !== 's3' || pair.sync.id !== 'sqlite' ||
        pair.coordinator.storageProviderId !== 's3' || quotaVersion !== 1 ||
        pair.store.namespaceId !== pair.namespaceId || !pair.gateway.adapter.commit) {
        fail(503, 'Versioned storage pair unavailable');
    }
    return {
        id: 's3',
        atomicUploadQuota: 'retained-v1',
        templateMedia: pair.legacy.templateMedia,
        externalStorageGenerations: {
            version: 1, syncProviderId: pair.sync.id,
            ...(pair.cleanupEnabled ? {
                reclaimBatch: createVersionedReclaimBatch(pair),
                recoverUploads: createVersionedUploadRecovery(pair),
            } : {}),
        },
        presignUpload: (event, input) => safe(() => upload(pair, event, input)),
        presignDownload: (event, input) => safe(() => download(pair, event, input)),
        readBackupFile: (event, input) => safe(() => backup(pair, event, input)),
        commit: (event, input) => safe(async () => {
            if (!input || typeof input !== 'object') fail(400, 'Invalid generation commit');
            const body = input as Record<string, unknown>;
            if (typeof body.storage_id !== 'string' || !managedId(body.storage_id) ||
                typeof body.mime_type !== 'string' || typeof body.hash !== 'string') conflict();
            try {
                await pair.gateway.adapter.commit!(event, {
                    ...body, hash: 'sha256:' + digest(body.hash), mime_type: mime(body.mime_type),
                });
            } catch (error) {
                // An interrupted PUT can leave a valid intent with no object.
                // Only this explicit provider signal permits re-fetching bytes.
                if ((error as { code?: unknown } | null)?.code === 'ERR_GENERATION_BYTES_MISSING' ||
                    // Older S3 providers expose only the message.
                    (error instanceof Error && error.message === 'Generation bytes are missing'))
                    fail(404, 'Upload content missing');
                throw error;
            }
        }),
    };
}
