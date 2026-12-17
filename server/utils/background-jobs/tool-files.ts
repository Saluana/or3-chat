import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

import { backgroundWorkspaceEvent } from '../../auth/session';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { prepareSyncWrite } from '~~/shared/sync/prepare-sync-write';
import { FILE_CATALOG_POST_TYPE, WORKSPACE_ITEM_META_KEY, isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { classifyFileKind } from '~~/shared/files/file-kind';
import { getChatJobExecution, type BackgroundJob } from './types';
import type { DurableStep } from './durable-tools';
import type { H3Event } from 'h3';
import type { PendingOp } from '~~/shared/sync/types';

export async function liveMetadata(event: H3Event, workspaceId: string, hash: string) {
    const sync = getActiveSyncGatewayAdapter()!;
    const page = await sync.queryCanonicalStorage!(event, { scope: { workspaceId }, kind: 'live_metadata', hash, limit: 2 });
    if (page.hasMore || page.items.length > 1) throw new Error('Ambiguous file identity.');
    const row = page.items[0];
    if (!row) return;
    if (row.kind !== 'metadata' || row.hash.replace(/^sha256:/, '') !== hash.replace(/^sha256:/, '') || !row.storageId)
        throw new Error('Invalid file identity.');
    return row;
}

// A blob can outlive its Files entry (e.g. another message uses the same
// hash). Only visible catalog posts authorize references. Share an in-flight
// posts-only snapshot among siblings, never reuse it across operations.
const reading = new WeakMap<BackgroundJob, Promise<Map<string, boolean>>>();
async function catalog(job: BackgroundJob, event: H3Event, signal: AbortSignal) {
    const { workspaceId, media } = getChatJobExecution(job)!;
    const sync = getActiveSyncGatewayAdapter()!;
    const entries = new Map<string, boolean>();
    let pageToken: string | undefined;
    let snapshotId: string | undefined;
    do {
        signal.throwIfAborted();
        const page = await sync.snapshot!(event, {
            scope: { workspaceId }, tables: ['posts'], pageSize: 256, pageToken,
            historyIncarnation: media!.incarnation, historyIncarnationCapability: 'incarnation-v1',
            workspaceItemCapability: 'v1', fileKindCapability: 'v1', explorerCapability: 'v1',
        });
        if (page.workspaceId !== workspaceId || page.historyIncarnation !== media!.incarnation ||
            (snapshotId && snapshotId !== page.snapshotId) || page.unavailable?.length ||
            (page.nextPageToken && page.nextPageToken === pageToken)) throw new Error('Files snapshot unavailable.');
        snapshotId = page.snapshotId;
        for (const item of page.items) {
            if (item.tableName !== 'posts' || !item.pk.startsWith('workspace-file-sha256-')) continue;
            const post = item.kind === 'row' ? item.payload as {
                id?: string; post_type?: string; file_hashes?: string; meta?: unknown; deleted?: boolean;
            } : undefined;
            const hash = 'sha256:' + item.pk.slice('workspace-file-sha256-'.length);
            entries.set(item.pk, post?.id === item.pk && post.post_type === FILE_CATALOG_POST_TYPE &&
                post.file_hashes === JSON.stringify([hash]) && isVisibleWorkspaceItem(post));
        }
        pageToken = page.nextPageToken ?? undefined;
    } while (pageToken);
    return entries;
}

export async function fileCatalog(job: BackgroundJob, event: H3Event, signal: AbortSignal) {
    let pending = reading.get(job);
    if (!pending) {
        pending = catalog(job, event, signal).finally(() => reading.delete(job));
        reading.set(job, pending);
    }
    return pending;
}

type Upload = { storageId: string; metadataId: string; postId: string; hash: string; reused: boolean };

export function fileWrites(upload: Upload, provider: string, name: string, type: string, size: number, time: number) {
    const { hash, storageId, postId, metadataId } = upload;
    const fileId = 'workspace-file-' + hash.replace(':', '-');
    const at = Math.floor(time / 1000);
    function put(tableName: string, pk: string, opId: string, fields: Record<string, unknown>): PendingOp {
        const stamp = { clock: 1, hlc: String(time) + '-0000-background', opId, deviceId: 'background-files' };
        const payload = { ...fields, deleted: false, created_at: at, updated_at: at, clock: 1, op_id: opId };
        return { ...prepareSyncWrite({ tableName, pk, operation: 'put', payload, stamp }),
            id: opId, createdAt: time, attempts: 0, status: 'pending' };
    }
    const ops = upload.reused ? [] : [put('file_meta', hash, metadataId, {
        hash, name, mime_type: type, size_bytes: size, kind: classifyFileKind(type),
        storage_id: storageId, storage_provider_id: provider,
    })];
    ops.push(put('posts', fileId, postId, { id: fileId, title: name, post_type: FILE_CATALOG_POST_TYPE,
        content: '', file_hashes: JSON.stringify([hash]), meta: { [WORKSPACE_ITEM_META_KEY]: {
            version: 1, trashed_at: null, text: { coverage: 'none', indexed_bytes: 0 },
        } } }));
    return { ops, fileId };
}

async function uploadBytes(job: BackgroundJob, signed: { url: string; storageId?: string; method?: string; headers?: Record<string, string> },
    bytes: Buffer, type: string, signal: AbortSignal) {
    if (signed.url.startsWith('/')) {
        // Only the filesystem provider's own signed byte endpoints are callable.
        if (!/^\/api\/storage\/fs\/(generations\/)?upload\?token=[a-zA-Z0-9_.%~-]+$/.test(signed.url) || !signed.storageId)
            throw new Error('Unsupported private upload endpoint.');
        const { event } = await backgroundWorkspaceEvent(job, { url: signed.url, bytes, type, method: 'PUT' });
        const { useNitroApp } = await import('nitropack/runtime');
        await useNitroApp().h3App.handler(event);
        if (event.node.res.statusCode >= 300) throw Object.assign(new Error('Workspace upload failed.'), { statusCode: event.node.res.statusCode });
        return signed.storageId;
    }
    if (new URL(signed.url).protocol !== 'https:') throw new Error('Insecure storage endpoint.');
    // Fetch joins differently cased object keys into one comma-separated
    // value. Storage verifies the uploaded Content-Type against the intent.
    const headers = new Headers(signed.headers);
    if (!headers.has('content-type')) headers.set('content-type', type);
    const response = await fetch(signed.url, { method: signed.method ?? 'POST', body: new Uint8Array(bytes),
        headers, signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]), redirect: 'error', credentials: 'omit' });
    if (!response.ok) throw Object.assign(new Error('Workspace upload failed.'), { statusCode: response.status });
    const id = signed.storageId ?? (await response.json() as { storageId?: string }).storageId;
    if (!id) throw new Error('Storage did not identify the upload.');
    return id;
}

type FileCheckpoint = Omit<Upload, 'storageId'> & {
    storageId?: string;
    intentId?: string;
    type: string;
    size: number;
    name: string;
    stage: 'pending' | 'uploaded' | 'committed';
};

type GeneratedFile = { bytes: Buffer; type: string; name: string };

// Only retry a single storage operation. Checkpoint failures must stop the
// worker immediately, and no storage retry may reach a generation endpoint.
async function retryStorage<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try { return await operation(); }
        catch (error) {
            const status = Number((error as { statusCode?: number })?.statusCode);
            if (attempt >= 2 || signal.aborted || (status >= 400 && status < 500 && status !== 408)) throw error;
            await delay(500 * (attempt + 1), undefined, { signal });
        }
    }
}

// With no input, finish the saved upload before considering another video
// download. A missing object can only be replaced from the original video job.
export async function saveToolFile(job: BackgroundJob, step: DurableStep,
    check: () => Promise<H3Event>, input?: GeneratedFile): Promise<string | undefined> {
    const { workspaceId, media } = getChatJobExecution(job)!;
    const sync = getActiveSyncGatewayAdapter()!;
    const storage = getActiveStorageGatewayAdapter()!;
    if (!media || media.storage !== storage.id) throw new Error('Upload identity changed.');
    const control = async (url: string, body: object) => (await backgroundWorkspaceEvent(job,
        { method: 'POST', url, bytes: Buffer.from(JSON.stringify(body)), type: 'application/json' })).event;
    const retry = <T>(op: (event: H3Event) => Promise<T>) => retryStorage(step.signal, async () => op(await check()));
    const saved = step.receipt.state.upload as FileCheckpoint | undefined;
    if (!input && !saved) return;
    const hash = input ? 'sha256:' + createHash('sha256').update(input.bytes).digest('hex') : saved!.hash;
    if (saved && saved.hash !== hash) throw new Error('Recovered file content changed.');
    let file: FileCheckpoint = input ? {
        hash, type: input.type, size: input.bytes.length, name: input.name, stage: 'pending', reused: false,
        metadataId: saved?.metadataId ?? randomUUID(), postId: saved?.postId ?? randomUUID(),
    } : saved!;
    const body = { workspace_id: workspaceId, hash, mime_type: file.type, size_bytes: file.size, file_kind_capability: 'v1' };

    let reusedStorage = false;
    if (file.stage !== 'committed') {
        const existing = await retry(event => liveMetadata(event, workspaceId, hash));
        if (existing) {
            if (existing.sizeBytes !== file.size || (file.storageId && file.storageId !== existing.storageId))
                throw new Error('Stored file identity changed.');
            file = { ...file, storageId: existing.storageId, reused: true, stage: 'committed' };
        } else if (input) {
            const { default: presign } = await import('../../api/storage/presign-upload.post');
            const signed = await retry(async () => presign(await control('/api/storage/presign-upload', body)));
            if (signed.reused) {
                reusedStorage = true;
                file = { ...file, storageId: signed.storageId, stage: 'committed' };
            } else {
                // Persist the target and exact intent before PUT. Signed URLs,
                // request headers and media bytes stay out of the job journal.
                file = { ...file, storageId: signed.storageId, intentId: signed.intentId };
                await step.checkpoint({ upload: file });
                let storageId: string | undefined;
                try {
                    storageId = await retry(() => uploadBytes(job, signed, input.bytes, file.type, step.signal));
                } catch (error) {
                    // A one-use PUT may already have succeeded when the retry
                    // sees a conflict. Let the provider verify the exact target.
                    const status = Number((error as { statusCode?: number })?.statusCode);
                    if (step.signal.aborted || !signed.storageId || !storage.commit ||
                        (status < 500 && ![408, 409, 412].includes(status))) throw error;
                }
                if (storageId) {
                    file = { ...file, storageId, stage: 'uploaded' };
                    await step.checkpoint({ upload: file });
                }
            }
        }
        if (file.stage !== 'committed') {
            if (!file.storageId) return;
            if (file.stage === 'pending' && !storage.commit) {
                // A provider with atomic uploads must prove that PUT completed.
                const signed = await retry(event => storage.presignDownload(event,
                    { workspaceId, hash, storageId: file.storageId, verifyContent: true }));
                if (signed.storageId !== file.storageId || signed.verifiedContent?.hash !== hash ||
                    signed.verifiedContent.sizeBytes !== file.size) return;
            }
            // Commit validates the upload intent and actual object. Replaying
            // the same tuple also handles a lost acknowledgement after commit.
            const { default: commit } = await import('../../api/storage/commit.post');
            const request = { ...body, name: file.name, storage_id: file.storageId, intent_id: file.intentId,
                storage_provider_id: storage.id, kind: classifyFileKind(file.type) };
            try {
                await retry(async () => commit(await control('/api/storage/commit', request)));
            } catch (error) {
                const status = Number((error as { statusCode?: number })?.statusCode);
                if (!input && [404, 410].includes(status)) return;
                throw error;
            }
            file = { ...file, stage: 'committed', intentId: undefined };
        }
        if (!file.storageId) throw new Error('Missing storage ID.');
        await step.checkpoint({ upload: { ...file, intentId: undefined } });
    }
    if (!file.storageId) throw new Error('Missing storage ID.');
    const upload = { ...file, storageId: file.storageId };
    const { ops, fileId } = fileWrites(upload, storage.id, file.name, file.type, file.size, step.receipt.startedAt);
    // Preserve the original title, indexing and Trash state on deduplication.
    // Metadata alone is also possible (e.g. an attachment or an interrupted push).
    if (file.reused || saved || reusedStorage) {
        const visible = (await fileCatalog(job, await check(), step.signal)).get(fileId);
        if (visible === false) throw new Error('Existing file is unavailable.');
        if (visible) return fileId;
    }
    for (const op of ops) {
        await retry(async event => {
            const result = await sync.push(event, { scope: { workspaceId }, historyIncarnation: media.incarnation,
                historyIncarnationCapability: 'incarnation-v1', fileKindCapability: 'v1', workspaceItemCapability: 'v1',
                storedRecordCapability: 'stored-record-v1', ops: [op] });
            const row = result.results[0];
            if (!row?.success || row.opId !== op.stamp.opId) throw new Error('Workspace file write rejected.');
            if (row.applied === false && (!row.replayed || row.winner)) {
                const winner = row.winner?.kind === 'put' && row.winner.payload;
                const same = winner && !winner.deleted && (op.tableName === 'file_meta'
                    ? winner.hash === hash && winner.storage_id === upload.storageId
                    : winner.id === fileId && winner.post_type === FILE_CATALOG_POST_TYPE &&
                        winner.file_hashes === JSON.stringify([hash]) && isVisibleWorkspaceItem({ meta: winner.meta }));
                if (!same) throw new Error('Workspace file changed during save.');
            }
        });
    }
    return fileId;
}
