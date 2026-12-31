import { createHash } from 'node:crypto';
import 'fake-indexeddb/auto';
import { MemoryNetwork } from '~~/packages/agent-link/test-kit/memory';
import * as remote from '~/utils/remote-access';
import { workspaceChannel } from '~~/shared/remote-access/workspace';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Or3DB, setActiveWorkspaceDb, type FileBlobRow } from '~/db/client';
import type { FileMeta } from '~/db/schema';
import { getWriteTxTableNames } from '~/db/util';
import type { FileTransfer } from '~~/shared/storage/types';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';
import { createOrRefFile, softDeleteFile } from '~/db/files';
import { transferDeadlineMs } from '../transfer-queue-support';
import * as queues from '../transfer-queue';
import { createGatewayStorageProvider } from '../providers/gateway-storage-provider';
import type { ObjectStorageProvider, PresignedUrlResult } from '../types';
import { deferred, installFaultClock } from './fixtures/transfer-faults';

const policy = vi.hoisted(() => ({ cloud: false, configured: false, totalBytes: 250 * 1024 * 1024, cacheBytes: 10 * 1024 * 1024 }));
vi.mock('../file-policy', () => ({
    isCurrentCachePolicy: () => true,
    isCloudFileStorageEnabled: () => policy.cloud,
    isCloudFileStorageConfigured: () => policy.configured || policy.cloud,
    loadFilePolicy: async () => ({ maxCachedFileBytes: policy.cacheBytes, maxCacheBytes: policy.totalBytes,
        retentionDays: 14, maxUploadBytes: 100 * 1024 * 1024 }),
}));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({
    applyFilters: async (_name: string, value: unknown) => value,
    doAction: async () => undefined,
}) }));

const databases: Or3DB[] = [];
const executors: queues.FileTransferQueue[] = [];
const hash = 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const meta = (): FileMeta => ({ hash, name: 'hello.txt', kind: 'file', mime_type: 'text/plain',
    size_bytes: 5, ref_count: 1, deleted: false, clock: 1, created_at: 1, updated_at: 1 });

async function database(name = `transfer-recovery-${crypto.randomUUID()}`) {
    const db = new Or3DB(name);
    databases.push(db);
    await db.open();
    return db;
}
function provider(): ObjectStorageProvider {
    return { id: 'recovery-provider', displayName: 'Recovery provider',
        supports: { presignedUpload: true, presignedDownload: true },
        getPresignedUploadUrl: vi.fn(async () => ({ url: 'https://storage.example/upload', expiresAt: Date.now() + 60_000, storageId: 'verified-original' })),
        getPresignedDownloadUrl: vi.fn(async () => ({ url: 'https://storage.example/download', expiresAt: Date.now() + 60_000 })),
        commitUpload: vi.fn(async () => undefined),
    };
}
function queue(db: Or3DB, storage = provider(), config: queues.FileTransferQueueConfig = {}) {
    const executor = new queues.FileTransferQueue(db, storage, { concurrency: 1,
        dbResolver: () => db, workspaceDbResolver: () => db, ...config });
    executors.push(executor);
    return executor;
}
async function until(predicate: () => boolean | Promise<boolean>, timeout = 1_500) {
    const deadline = performance.now() + timeout;
    while (!(await predicate())) {
        if (performance.now() >= deadline) throw new Error('Expected durable transfer outcome before deadline');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}
async function original(db: Or3DB) {
    await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.put(meta()));
    await db.file_blobs.put({ hash, blob: new NodeBlob(['hello']) as unknown as Blob });
}
function job(overrides: Partial<FileTransfer> = {}): FileTransfer {
    return { id: crypto.randomUUID(), hash, workspace_id: 'ws', direction: 'upload',
        bytes_total: 0, bytes_done: 0, state: 'queued', attempts: 0, retry_at: 0,
        created_at: 1, updated_at: 1, ...overrides };
}

beforeEach(() => {
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('hello', { headers: { 'content-type': 'text/plain' } })));
    policy.totalBytes = DEFAULT_FILE_POLICY.maxCacheBytes;
    policy.cloud = false;
    policy.configured = false;
    policy.cacheBytes = DEFAULT_FILE_POLICY.maxCachedFileBytes;
});
afterEach(async () => {
    for (const executor of executors.splice(0)) executor.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setActiveWorkspaceDb(null);
    await Promise.all(databases.splice(0).map(db => db.delete()));
});

describe('durable storage recovery contracts', () => {
    it.each(['switch', 'stable', 'fast return', 'cached', 'replacement', 'expired', 'cancel', 'release failure'])(
        'protects the origin claim at download settlement (%s)', async mode => {
            policy.cloud = true;
            policy.cacheBytes = 1;
            const db = await database();
            const other = await database();
            await db.file_meta.put({ ...meta(), storage_id: 'original', storage_provider_id: 'recovery-provider' });
            const transfer = job({ direction: 'download', account_id: 'A', attempts: 1 });
            const sibling = { ...transfer, workspace_id: 'other', state: 'running' as const,
                lease_token: 'other-token', lease_owner: 'other-worker', lease_expires_at: Date.now() + 60_000 };
            await db.file_transfers.put(transfer);
            await other.file_transfers.put(sibling);
            let active = db;
            const executor = queue(db, provider(), { dbResolver: () => active,
                leaseDurationMs: mode === 'release failure' ? 500 : 30_000 });
            const worker = executor as unknown as { running: Set<string>; completedDownloads: Map<string, Blob> };
            const transfers: { get(id: string): Promise<FileTransfer | undefined> } = db.file_transfers;
            const read = transfers.get.bind(transfers);
            let claim: FileTransfer | undefined;
            const releaseError = new DOMException('Database has been closed', 'DatabaseClosedError');
            // Switch after verification, while the worker awaits its last read before committing done.
            vi.spyOn(transfers, 'get').mockImplementation(async key => {
                const row = await read(key);
                if (!claim && row && worker.completedDownloads.has(row.id)) {
                    claim = row;
                    if (mode === 'stable') return row;
                    active = other;
                    executor.setWorkspaceId('other', 'A');
                    if (mode === 'fast return') {
                        active = db;
                        executor.setWorkspaceId('ws', 'A');
                    }
                    if (mode === 'cancel') executor.cancelTransfer(row.id);
                    if (mode === 'replacement') await db.file_transfers.update(row.id, { lease_token: 'new-token' });
                    if (mode === 'expired') await db.file_transfers.update(row.id, { lease_expires_at: 1 });
                    if (mode === 'release failure') vi.spyOn(db.file_transfers, 'update').mockRejectedValueOnce(releaseError);
                }
                return row;
            });
            executor.setWorkspaceId('ws', 'A');
            await until(() => !!claim && !worker.running.size);
            expect(await other.file_transfers.get(transfer.id)).toEqual(sibling);
            const saved = await read(transfer.id);
            if (mode === 'replacement' || mode === 'expired' || mode === 'cancel') {
                expect(saved).toEqual({ ...claim, ...(mode === 'replacement' && { lease_token: 'new-token' }),
                    ...(mode === 'expired' && { lease_expires_at: 1 }) });
                return;
            }
            if (mode === 'stable' || mode === 'fast return') {
                expect(saved?.state).toBe('done');
            } else if (mode === 'release failure') {
                expect(db.file_transfers.update).toHaveBeenCalledExactlyOnceWith(transfer.id, expect.objectContaining({ state: 'queued' }));
                expect(saved).toEqual(claim);
            } else {
                expect(saved).toMatchObject({ state: 'queued', retry_at: 0, attempts: 1 });
                expect(saved?.lease_owner).toBeUndefined();
                expect(saved?.lease_token).toBeUndefined();
                expect(saved?.lease_expires_at).toBeUndefined();
            }
            expect(await db.file_blobs.get(hash)).toBeUndefined();
            if (mode === 'cached') await db.file_blobs.put({ hash, blob: new Blob(['hello']) });
            active = db;
            executor.setWorkspaceId('ws', 'A');
            expect(await (await executor.ensureDownloadedBlob(hash))?.text()).toBe('hello');
            if (mode === 'cached') {
                expect(fetch).toHaveBeenCalledOnce();
                return;
            }
            expect(fetch).toHaveBeenCalledTimes(2);
            if (mode === 'release failure') expect(Date.now()).toBeGreaterThanOrEqual(claim!.lease_expires_at!);
            else expect(Date.now()).toBeLessThan(claim!.lease_expires_at!);
        });

    it('hands verified bytes to the preview while durable readers wait for cache admission', async () => {
        policy.cloud = true;
        const gate = deferred<void>();
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original', storage_provider_id: 'recovery-provider' });
        const executor = queue(db);
        const body = deferred<Response>();
        vi.stubGlobal('fetch', vi.fn(() => body.promise));
        vi.stubGlobal('navigator', { onLine: true, locks: { request: async (_: string, run: () => unknown) => {
            await gate.promise;
            return run();
        } } });
        executor.setWorkspaceId('ws');
        try {
            const preview = executor.ensureDownloadedBlob(hash, undefined, { returnBeforeCache: true });
            let done = false;
            const durable = executor.ensureDownloadedBlob(hash).then(blob => { done = true; return blob; });
            await until(() => vi.mocked(fetch).mock.calls.length === 1);
            body.resolve(new Response('hello'));
            expect(await (await preview)?.text()).toBe('hello');
            expect(done).toBe(false);
            expect(await db.file_blobs.get(hash)).toBeUndefined();
            gate.resolve();
            expect(await (await durable)?.text()).toBe('hello');
            expect(fetch).toHaveBeenCalledOnce();
        } finally { gate.resolve(); }
    });

    it.each(['fs', 's3', 'convex'])('replays only the exact %s commit after a lost response', async id => {
        const db = await database();
        const executor = queue(db, createGatewayStorageProvider({ id }), { concurrency: 0 });
        executor.setWorkspaceId('ws', 'account');
        const commits: string[] = [];
        const put = vi.fn(async () => Response.json({ storageId: 'verified' }));
        vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
            if (url === '/api/storage/presign-upload') return Response.json({
                url: '/upload', intentId: 'intent-one', expiresAt: Date.now() + 60_000,
                ...(id === 'convex' ? {} : { storageId: 'verified' }),
            });
            if (url === '/upload') return put();
            if (url === '/api/storage/commit') {
                commits.push(String(options.body));
                if (commits.length === 1) throw new TypeError('response lost');
                return Response.json({ ok: true });
            }
            throw new Error('unexpected request');
        }));
        await expect(executor.uploadDirect(meta(), new NodeBlob(['hello']) as unknown as Blob,
            { db, workspaceId: 'ws' }, () => {})).resolves.toMatchObject({ storage_id: 'verified' });
        expect(put).toHaveBeenCalledOnce();
        expect(commits).toHaveLength(2);
        expect(commits[0]).toBe(commits[1]);
        expect(JSON.parse(commits[0]!)).toMatchObject({
            intent_id: 'intent-one', storage_id: 'verified', workspace_id: 'ws', hash,
        });
        expect(await db.file_blobs.count()).toBe(0);
    });

    it.each(['unsupported', 'no-intent', 'expired', 'denied', 'backoff', 'replaced', 'switched', 'twice'] as const)(
        'never retries an invalid commit or loops on failure (%s)', async reason => {
            const db = await database();
            const storage = provider();
            storage.supports.replayUploadCommit = reason !== 'unsupported';
            storage.getPresignedUploadUrl = vi.fn(async () => ({
                url: '/upload', storageId: 'original', intentId: reason === 'no-intent' ? undefined : 'i',
                expiresAt: Date.now() + (reason === 'expired' ? -1 : 60_000),
            }));
            const executor = queue(db, storage, { concurrency: 0 });
            executor.setWorkspaceId('ws', 'one');
            storage.commitUpload = vi.fn(async () => {
                if (reason === 'replaced') await db.file_meta.put({ ...meta(), clock: 10 });
                if (reason === 'switched') executor.setWorkspaceId('ws', 'two');
                if (reason === 'denied') throw Object.assign(new Error('Denied'), { status: 403 });
                if (reason === 'backoff') throw Object.assign(new Error('Busy'), { status: 503, retryAfterMs: 1000 });
                throw new TypeError('response lost');
            });
            await expect(executor.uploadDirect(meta(), new NodeBlob(['hello']) as unknown as Blob,
                { db, workspaceId: 'ws' }, () => {})).rejects.toThrow();
            expect(storage.commitUpload).toHaveBeenCalledTimes(reason === 'twice' ? 2 : 1);
            expect(fetch).toHaveBeenCalledOnce();
        });

    it('invalidates first-bind proof before an unfenced upload commit whose response is lost', async () => {
        const db = await database(); const storage = provider();
        const executor = queue(db, storage, { concurrency: 0 }); executor.setWorkspaceId('ws');
        let eligibleAtDispatch: boolean | undefined;
        storage.commitUpload = async () => {
            eligibleAtDispatch = (await db.sync_state.get('sync_history'))?.firstBindEligible;
            throw new Error('commit response lost');
        };
        await expect(executor.uploadDirect(meta(), new NodeBlob(['hello']) as unknown as Blob,
            { db, workspaceId: 'ws' }, () => {})).rejects.toThrow('commit response lost');
        expect(eligibleAtDispatch).toBe(false);
        db.close(); await db.open();
        expect((await db.sync_state.get('sync_history'))?.firstBindEligible).toBe(false);
    });

    it.each(['active', 'other', 'switched'] as const)('displays a 3 MB download before proof and only replaces safe rows in the active workspace (%s)', async scope => {
        policy.cloud = true;
        policy.totalBytes = 10 * 1024 * 1024;
        vi.stubGlobal('navigator', { onLine: true, locks: { request: (_name: string, run: () => unknown) => run() } });
        const db = await database('or3-db-pressure-' + crypto.randomUUID());
        const seed = scope === 'other' ? await database('or3-db-other-' + crypto.randomUUID()) : db;
        const prior = new Uint8Array(8 * 1024 * 1024);
        const incoming = new Uint8Array(3_000_000);
        const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
        const oldHash = digest(prior);
        const nextHash = digest(incoming);
        const storage = provider();
        await seed.file_meta.put({ ...meta(), hash: oldHash, storage_id: 'old', storage_provider_id: storage.id, size_bytes: prior.length });
        await seed.file_blobs.put({ hash: oldHash, blob: new NodeBlob([prior]) as unknown as Blob, cache_accessed_at: Date.now(),
            cache_workspace_id: scope === 'other' ? 'other' : 'ws', cache_provider_id: storage.id,
            cache_storage_id: 'old', cache_bytes: prior.length });
        await db.file_meta.put({ ...meta(), hash: nextHash, storage_id: 'new', storage_provider_id: storage.id, size_bytes: incoming.length });
        const proof = deferred<void>();
        const proofReturned = deferred<void>();
        storage.getPresignedDownloadUrl = vi.fn(async ({ storageId, verifyContent }) => {
            if (verifyContent) {
                await proof.promise;
                proofReturned.resolve();
            }
            return {
                url: 'https://storage.example/' + storageId, expiresAt: Date.now() + 60000, storageId,
                ...(verifyContent && storageId === 'old' && { verifiedContent: { hash: oldHash, sizeBytes: prior.length } }),
            };
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(incoming)));
        const opens = vi.spyOn(indexedDB, 'open');
        try {
            const executor = queue(db, storage);
            executor.setWorkspaceId('ws', 'account');
            expect((await executor.ensureDownloadedBlob(nextHash))?.size).toBe(incoming.length);
            if (scope !== 'other') {
                await until(() => vi.mocked(storage.getPresignedDownloadUrl).mock.calls.length === 2);
                // The viewer can borrow verified bytes without blocking on another
                // file's proof. Neither persistent row may be changed yet.
                expect((await executor.ensureDownloadedBlob(nextHash))?.size).toBe(incoming.length);
                expect(await db.file_blobs.get(nextHash)).toBeUndefined();
                expect(await db.file_blobs.get(oldHash)).toBeDefined();
                if (scope === 'switched') executor.setWorkspaceId('ws', 'second-account');
                proof.resolve();
                await proofReturned.promise;
                if (scope === 'active') await until(async () => Boolean(await db.file_blobs.get(nextHash)));
            }
            expect(fetch).toHaveBeenCalledOnce();
            expect(opens.mock.calls.filter(([name]) => name === db.name)).toHaveLength(1);
            expect(storage.getPresignedDownloadUrl).toHaveBeenCalledTimes(scope === 'other' ? 1 : 2);
            expect(Boolean(await seed.file_blobs.get(oldHash))).toBe(scope !== 'active');
            expect(Boolean(await db.file_blobs.get(nextHash))).toBe(scope === 'active');
        } finally { proof.resolve(); opens.mockRestore(); }
    });

    it.each(['repair', 'draft', 'changed', 'readable'] as const)('shares verified recovery and only repairs unchanged unreadable copies (%s)', async reason => {
        policy.configured = true;
        vi.stubGlobal('navigator', { onLine: true, locks: { request: (_name: string, run: () => unknown) => run() } });
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original', storage_provider_id: 'recovery-provider' });
        const cachedAt = Date.now() - 10000;
        await db.file_blobs.put({ hash, blob: new NodeBlob(['hello']) as unknown as Blob,
            cache_accessed_at: cachedAt, cache_workspace_id: 'ws', cache_provider_id: 'recovery-provider',
            cache_storage_id: 'original', cache_bytes: 5 });
        const failRead = (row: FileBlobRow | undefined) => {
            if (row?.cache_accessed_at === cachedAt) {
                const slice = row.blob.slice.bind(row.blob);
                row.blob.slice = (...args) => {
                    const part = slice(...args);
                    part.arrayBuffer = async () => {
                        throw new DOMException('Synthetic WebKit stale file handle', 'NotFoundError');
                    };
                    return part;
                };
            }
            return row;
        };
        db.file_blobs.hook('reading', failRead);
        const storage = provider();
        const executor = queue(db, storage);
        executor.setWorkspaceId('ws', 'account');
        const writes = vi.spyOn(db.file_blobs, 'put');
        vi.stubGlobal('fetch', vi.fn(async () => {
            if (reason === 'draft') await db.workspace_tab_drafts.put({ id: 'draft', draft: { attachments: [{ hash }] } } as any);
            if (reason === 'changed') await db.file_blobs.bulkPut([{ ...(await db.file_blobs.get(hash))!, cache_accessed_at: cachedAt + 1 }]);
            if (reason === 'readable') db.file_blobs.hook('reading').unsubscribe(failRead);
            return new Response('hello');
        }));
        const reads = await Promise.all(Array.from({ length: 4 }, () => executor.ensureDownloadedBlob(hash)));
        for (const blob of reads) await expect(blob?.text()).resolves.toBe('hello');
        expect(writes).toHaveBeenCalledTimes(reason === 'repair' ? 1 : 0);
        if (reason === 'repair') await expect((await executor.ensureDownloadedBlob(hash))?.text()).resolves.toBe('hello');
        expect(fetch).toHaveBeenCalledOnce();
        expect(storage.getPresignedDownloadUrl).toHaveBeenCalledWith(expect.objectContaining({
            hash, workspaceId: 'ws', storageId: 'original',
        }));
        db.file_blobs.hook('reading').unsubscribe(failRead);
        expect((await db.file_meta.get(hash))?.storage_id).toBe('original');
    });

    it('resumes an interrupted verified download from its last received byte', async () => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const requests: Array<{ range: string | null; validator: string | null }> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            const requestHeaders = new Headers(init.headers);
            requests.push({ range: requestHeaders.get('range'), validator: requestHeaders.get('if-range') });
            if (requests.length === 1) {
                let sent = false;
                return new Response(new ReadableStream({ pull(controller) {
                    if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('he')); }
                    else controller.error(new Error('connection lost'));
                } }), { headers: { 'content-type': 'text/plain', 'content-length': '5',
                    'accept-ranges': 'bytes', etag: '"original-v1"' } });
            }
            return requestHeaders.get('range') === 'bytes=2-'
                ? new Response('llo', { status: 206, headers: { 'content-type': 'text/plain', 'content-length': '3',
                    'content-range': 'bytes 2-4/5', etag: '"original-v1"' } })
                : new Response('hello', { headers: { 'content-type': 'text/plain' } });
        }));
        const storage = provider();
        vi.mocked(storage.getPresignedDownloadUrl).mockResolvedValue({ url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000 });
        const executor = queue(db, storage, { backoffBaseMs: 1 });
        executor.setWorkspaceId('ws', 'account-a');
        expect(await (await executor.ensureDownloadedBlob(hash))?.text()).toBe('hello');
        expect(requests).toEqual([{ range: null, validator: null }, { range: 'bytes=2-', validator: '"original-v1"' }]);
        expect(await (await db.file_blobs.get(hash))?.blob.text()).toBe('hello');
    });

    it.each(['second deadline', 'changed validator', 'lease loss'])('recovers from a download deadline followed by %s', async mode => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const storage = provider();
        let grants = 0;
        vi.mocked(storage.getPresignedDownloadUrl).mockImplementation(async () => ({
            url: `/api/storage/fs/download?token=${++grants}`, expiresAt: Date.now() + 60_000,
        }));
        const deadlines: Array<() => void> = [];
        const schedule = globalThis.setTimeout;
        vi.stubGlobal('setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
            if (ms === transferDeadlineMs(5)) deadlines.push(callback);
            return schedule(callback, ms, ...args);
        });
        const requests: Array<Array<string | null>> = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const headers = new Headers(init.headers);
            requests.push([headers.get('range'), headers.get('if-range')]);
            const offset = Number(headers.get('range')?.slice(6, -1) ?? 0);
            const changed = mode === 'changed validator' && requests.length === 2;
            const body = requests.length < 3 && !changed
                ? new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hello'.slice(offset, offset + 2))); } })
                : 'hello'.slice(offset);
            return new Response(body, { status: offset ? 206 : 200, headers: {
                'content-length': String(5 - offset), 'accept-ranges': 'bytes', etag: changed ? '"v2"' : '"v1"',
                ...(offset ? { 'content-range': `bytes ${offset}-4/5` } : {}),
            } });
        });
        const executor = queue(db, storage, { backoffBaseMs: 1 });
        executor.setWorkspaceId('ws', 'account-a');
        const transfer = await executor.enqueue(hash, 'download');
        const row = () => db.file_transfers.get(transfer!.id);
        await until(async () => (await row())?.bytes_done === 2);
        deadlines[0]!();
        await until(() => requests.length >= 2);
        expect(requests[1]).toEqual(['bytes=2-', '"v1"']);
        if (mode !== 'changed validator') {
            await until(async () => (await row())?.bytes_done === 4);
            expect(await row()).toMatchObject({ attempts: 0, consecutive_deferrals: 1 });
            expect(await db.file_blobs.get(hash)).toBeUndefined();
            if (mode === 'lease loss') {
                // A replacement claims the row before timeout settlement, then its lease expires.
                await db.file_transfers.update(transfer!.id, {
                    lease_owner: 'replacement', lease_token: 'replacement', lease_expires_at: Date.now() + 100,
                });
            }
            deadlines[1]!();
        }
        await until(async () => (await row())?.state === 'done');
        expect(requests.slice(2)).toEqual([mode === 'second deadline' ? ['bytes=4-', '"v1"'] : [null, null]]);
        expect(grants).toBe(3);
        expect(await (await db.file_blobs.get(hash))?.blob.text()).toBe('hello');
    });

    it.each(['retained', 'replaced', 'lost on pause'])('checks deadline prefix reuse across an offline pause (lease %s)', async mode => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const storage = provider();
        vi.mocked(storage.getPresignedDownloadUrl).mockResolvedValue({
            url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000,
        });
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const cleanup = deferred<void>();
        const release = deferred<void>();
        let deadline!: () => void;
        const schedule = globalThis.setTimeout;
        vi.stubGlobal('setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
            if (ms === transferDeadlineMs(5)) deadline = callback;
            return schedule(callback, ms, ...args);
        });
        if (mode === 'replaced') {
            db.file_transfers.hook('updating', patch => {
                if ('bytes_done' in patch && patch.bytes_done === 2) throw new Error('Progress write failed');
            });
        }
        const requests: Array<Array<string | null>> = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const headers = new Headers(init.headers);
            requests.push([headers.get('range'), headers.get('if-range')]);
            if (requests.length === 1) return new Response(new ReadableStream({
                start(controller) { controller.enqueue(new TextEncoder().encode('he')); },
                cancel() { cleanup.resolve(); return release.promise; },
            }), { headers: { 'content-length': '5', 'accept-ranges': 'bytes', etag: '"v1"' } });
            if (requests.length === 2) return new Promise<Response>((_, reject) => {
                init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
            });
            if (headers.has('range')) return new Response('llo', { status: 206, headers: {
                'content-length': '3', 'content-range': 'bytes 2-4/5', etag: '"v1"',
            } });
            return new Response('hello');
        });
        const executor = queue(db, storage, { backoffBaseMs: 1 });
        executor.setWorkspaceId('ws', 'account-a');
        const transfer = await executor.enqueue(hash, 'download');
        const row = () => db.file_transfers.get(transfer!.id);
        if (mode === 'replaced') {
            await cleanup.promise;
            await db.file_transfers.update(transfer!.id, {
                lease_owner: 'other', lease_token: 'other', lease_expires_at: Date.now() + 100,
            });
        } else {
            await until(async () => (await row())?.bytes_done === 2);
        }
        deadline();
        await until(() => requests.length === 2);
        if (mode === 'lost on pause') {
            await db.file_transfers.update(transfer!.id, {
                lease_owner: 'other', lease_token: 'other', lease_expires_at: Date.now() + 100,
            });
        }
        // Let the stream finish cancellation just as the next claim pauses.
        release.resolve();
        await Promise.resolve();
        await Promise.resolve();
        online.mockReturnValue(false);
        window.dispatchEvent(new Event('offline'));
        if (mode === 'lost on pause') {
            const worker = executor as unknown as { running: Set<string> };
            await until(() => !worker.running.size);
            expect(await row()).toMatchObject({ state: 'running', lease_token: 'other' });
        } else {
            await until(async () => (await row())?.state === 'queued');
            expect(await row()).toMatchObject({ attempts: 0, retry_at: 0 });
        }
        expect(await db.file_blobs.get(hash)).toBeUndefined();
        online.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        await until(async () => (await row())?.state === 'done');
        expect(await (await db.file_blobs.get(hash))?.blob.text()).toBe('hello');
        const full = [null, null];
        const resume = ['bytes=2-', '"v1"'];
        expect(requests).toEqual([full, mode === 'replaced' ? full : resume, mode === 'retained' ? resume : full]);
    });

    it.each(['full', 'bad-range'] as const)('safely restarts when the server returns %s after a partial download', async mode => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const ranges: Array<string | null> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            const range = new Headers(init.headers).get('range');
            ranges.push(range);
            if (ranges.length === 1) {
                let sent = false;
                return new Response(new ReadableStream({ pull(controller) {
                    if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('he')); }
                    else controller.error(new Error('connection lost'));
                } }), { headers: { 'content-length': '5', 'accept-ranges': 'bytes', etag: '"v1"' } });
            }
            if (ranges.length === 2 && mode === 'bad-range') return new Response('xxx', { status: 206,
                headers: { 'content-length': '3', 'content-range': 'bytes 2-4/5', etag: '"v2"' } });
            return new Response('hello', { headers: { 'content-type': 'text/plain' } });
        }));
        const storage = provider();
        vi.mocked(storage.getPresignedDownloadUrl).mockResolvedValue({ url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000 });
        const executor = queue(db, storage, { backoffBaseMs: 1 });
        executor.setWorkspaceId('ws', 'account-a');
        expect(await (await executor.ensureDownloadedBlob(hash))?.text()).toBe('hello');
        expect(ranges).toEqual(mode === 'full' ? [null, 'bytes=2-'] : [null, 'bytes=2-', null]);
        expect(await (await db.file_blobs.get(hash))?.blob.text()).toBe('hello');
    });

    it('discards interrupted bytes when the account changes in the same workspace', async () => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const ranges: Array<string | null> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            ranges.push(new Headers(init.headers).get('range'));
            if (ranges.length === 1) {
                let sent = false;
                return new Response(new ReadableStream({ pull(controller) {
                    if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('he')); }
                    else controller.error(new Error('connection lost'));
                } }), { headers: { 'content-length': '5', 'accept-ranges': 'bytes', etag: '"v1"' } });
            }
            return new Response('hello', { headers: { 'content-type': 'text/plain' } });
        }));
        const storage = provider();
        vi.mocked(storage.getPresignedDownloadUrl).mockResolvedValue({ url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000 });
        const executor = queue(db, storage, { backoffBaseMs: 200 });
        executor.setWorkspaceId('ws', 'account-a');
        const transfer = await executor.enqueue(hash, 'download');
        await until(async () => (await db.file_transfers.get(transfer!.id))?.attempts === 1);
        executor.setWorkspaceId('ws', 'account-b');
        const second = await executor.enqueue(hash, 'download');
        expect(second?.id).not.toBe(transfer!.id);
        await until(async () => (await db.file_transfers.get(second!.id))?.state === 'done');
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ account_id: 'account-a', state: 'queued' });
        expect(ranges).toEqual([null, null]);
    });

    it.each(['revoked', 'corrupt'] as const)('never caches a resumed download that is %s', async failure => {
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        let calls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            if (++calls === 1) {
                let sent = false;
                return new Response(new ReadableStream({ pull(controller) {
                    if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('he')); }
                    else controller.error(new Error('connection lost'));
                } }), { headers: { 'content-length': '5', 'accept-ranges': 'bytes', etag: '"v1"' } });
            }
            return failure === 'revoked' ? new Response('', { status: 403 })
                : new Response('bad', { status: 206, headers: { 'content-length': '3',
                    'content-range': 'bytes 2-4/5', etag: '"v1"' } });
        }));
        const storage = provider();
        vi.mocked(storage.getPresignedDownloadUrl).mockResolvedValue({ url: '/api/storage/fs/download?token=test', expiresAt: Date.now() + 60_000 });
        const executor = queue(db, storage, { backoffBaseMs: 1, maxAttempts: 2 });
        executor.setWorkspaceId('ws', 'account-a');
        const transfer = await executor.enqueue(hash, 'download');
        await until(async () => (await db.file_transfers.get(transfer!.id))?.state === 'failed');
        expect(calls).toBe(2);
        expect(await db.file_blobs.get(hash)).toBeUndefined();
    });

    it('downloads previously stored files above the local cap after expiry without pinning them', async () => {
        policy.configured = true;
        policy.cacheBytes = 1; // Cloud cache rejects this original, but download still succeeds.
        const db = await database();
        await db.file_meta.put({ ...meta(), storage_id: 'original' });
        const executor = queue(db, provider(), { maxDownloadBytes: 1 });
        executor.setUploadsEnabled(false);
        executor.setWorkspaceId('ws');
        expect(await (await executor.ensureDownloadedBlob(hash))?.text()).toBe('hello');
        expect(await db.file_blobs.get(hash)).toBeUndefined();
    });

    it.each([402, 413])('defers recoverable %s upload admission without exhausting attempts, then resumes', async status => {
        const db = await database(); await original(db);
        const storage = provider();
        let allowed = false;
        vi.mocked(storage.getPresignedUploadUrl).mockImplementation(async () => {
            if (!allowed) throw Object.assign(new Error('Cloud admission paused'), { status, retryable: false,
                code: status === 413 ? 'ERR_STORAGE_QUOTA_EXCEEDED' : 'ERR_PAYMENT_REQUIRED' });
            return { url: 'https://storage.example/upload', expiresAt: Date.now() + 60_000, storageId: 'original' };
        });
        const executor = queue(db, storage, { maxAttempts: 1 });
        executor.setWorkspaceId('ws');
        const upload = await executor.enqueue(hash, 'upload');
        await until(async () => Boolean((await db.file_transfers.get(upload!.id))?.last_error));
        expect(await db.file_transfers.get(upload!.id)).toMatchObject({ state: 'queued', attempts: 0 });
        executor.setUploadsEnabled(false);
        allowed = true;
        executor.setUploadsEnabled(true);
        await until(async () => (await db.file_transfers.get(upload!.id))?.state === 'done');
        expect(storage.commitUpload).toHaveBeenCalledOnce();
    });

    it('keeps uploads durable while Cloud is paused, permits downloads, and resumes on upgrade', async () => {
        const db = await database(); await original(db);
        const storage = provider();
        const executor = queue(db, storage);
        executor.setUploadsEnabled(false);
        executor.setWorkspaceId('ws');
        const upload = await executor.enqueue(hash, 'upload');
        // A download for an existing Cloud file can still recover its original bytes.
        await db.file_meta.update(hash, { storage_id: 'original' });
        const download = await executor.enqueue(hash, 'download');
        await until(async () => (await db.file_transfers.get(download!.id))?.state === 'done');
        expect(storage.getPresignedUploadUrl).not.toHaveBeenCalled();
        expect(storage.getPresignedDownloadUrl).toHaveBeenCalled();
        expect(await db.file_transfers.get(upload!.id)).toMatchObject({ state: 'queued', attempts: 0 });
        expect(await db.file_blobs.get(hash)).toBeDefined();
        await db.file_meta.update(hash, { storage_id: undefined });
        executor.setUploadsEnabled(true);
        await until(async () => (await db.file_transfers.get(upload!.id))?.state === 'done');
        expect(storage.commitUpload).toHaveBeenCalledOnce();
        expect((await db.file_meta.get(hash))?.storage_id).toBe('verified-original');
    });

    it.each([
        { connection: '4g', configured: 1, expected: 1 },
        { connection: '4g', configured: undefined, expected: 4 },
        { connection: '3g', configured: undefined, expected: 2 },
        { connection: '2g', configured: undefined, expected: 1 },
        { connection: null, configured: undefined, expected: 2 },
    ])('bounds overlapping recovery wakeups at $expected transfers (network $connection, override $configured)', async ({ connection, configured, expected }) => {
        policy.cloud = true;
        vi.stubGlobal('navigator', connection ? { onLine: true, connection: { effectiveType: connection } } : undefined);
        const db = await database();
        const { createHash } = await import('node:crypto');
        for (let index = 0; index < expected + 2; index++) {
            const bytes = `concurrent-original-${index}`;
            const fileHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
            await db.file_meta.put({ ...meta(), hash: fileHash, size_bytes: bytes.length });
            await db.file_blobs.put({ hash: fileHash, blob: new NodeBlob([bytes]) as unknown as Blob });
        }
        const presign = deferred<PresignedUrlResult>();
        const storage = provider(); storage.getPresignedUploadUrl = vi.fn(() => presign.promise);
        const executor = queue(db, storage, { concurrency: configured });
        executor.setWorkspaceId('ws');
        try {
            await until(() => vi.mocked(storage.getPresignedUploadUrl).mock.calls.length >= expected);
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(storage.getPresignedUploadUrl).toHaveBeenCalledTimes(expected);
        } finally {
            presign.resolve({ url: 'https://storage.example/upload', expiresAt: Date.now() + 60_000, storageId: 'uploaded' });
            executor.dispose();
        }
    });

    it('coalesces streamed download progress while persisting the final byte count and verified original', async () => {
        const db = await database();
        const { createHash } = await import('node:crypto');
        const content = 'a'.repeat(1_000);
        const fileHash = `sha256:${createHash('sha256').update(content).digest('hex')}`;
        await db.file_meta.put({ ...meta(), hash: fileHash, size_bytes: 1_000,
            storage_id: 'remote-original', storage_provider_id: 'recovery-provider' });
        const progress: number[] = [];
        db.file_transfers.hook('updating', function (mods, _id, previous) {
            const bytes = (mods as Partial<FileTransfer>).bytes_done;
            if (typeof bytes === 'number' && bytes > previous.bytes_done) {
                this.onsuccess = () => { progress.push(bytes); };
            }
        });
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const finish = deferred<void>();
        let chunks = 0;
        const response = new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
                if (chunks === 10) {
                    await finish.promise;
                    controller.close();
                    return;
                }
                chunks += 1;
                now += 10;
                controller.enqueue(new TextEncoder().encode('a'.repeat(100)));
            },
        }), { headers: { 'content-type': 'text/plain', 'content-length': '1000' } });
        vi.stubGlobal('fetch', vi.fn(async () => response));
        const executor = queue(db); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(fileHash, 'download');
        try {
            await until(() => chunks === 10);
            expect(progress).toHaveLength(1);
            expect(progress[0]).toBeGreaterThan(0);
            expect(progress[0]).toBeLessThan(1_000);
        } finally { finish.resolve(); }
        await until(async () => (await db.file_transfers.get(transfer!.id))?.state === 'done');
        expect(progress).toHaveLength(2);
        expect(progress[1]).toBe(1_000);
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ bytes_done: 1_000, bytes_total: 1_000 });
        expect(await (await db.file_blobs.get(fileHash))?.blob.text()).toBe(content);
    });

    it('deduplicates concurrent enqueue from independent tabs, preferring active work over failed history', async () => {
        const db = await database();
        const otherDb = await database(db.name);
        await db.file_transfers.put(job({ id: 'old-failure', state: 'failed' }));
        const first = queue(db, provider(), { concurrency: 0 });
        const second = queue(otherDb, provider(), { concurrency: 0 });
        first.setWorkspaceId('ws'); second.setWorkspaceId('ws');
        const [a, b] = await Promise.all([first.enqueue(hash, 'upload'), second.enqueue(hash, 'upload')]);
        expect(a?.id).toBe(b?.id);
        expect((await db.file_transfers.toArray()).filter(row => row.state === 'queued')).toHaveLength(1);
        expect((await second.enqueue(hash, 'upload'))?.id).toBe(a?.id);
    });

    it('executes a retry due at exactly the current millisecond', async () => {
        const db = await database(); await original(db);
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const transfer = job({ retry_at: now }); await db.file_transfers.put(transfer);
        const executor = queue(db); executor.setWorkspaceId('ws');
        await until(async () => (await db.file_transfers.get(transfer.id))?.state === 'done', 500);
        expect((await db.file_meta.get(hash))?.storage_id).toBe('verified-original');
    });

    it('wakes at a crashed worker lease expiry even when startup precedes expiry', async () => {
        const db = await database(); await original(db);
        const transfer = job({ state: 'running', lease_owner: 'crashed-tab', lease_expires_at: Date.now() + 120 });
        await db.file_transfers.put(transfer);
        const executor = queue(db, provider(), { leaseDurationMs: 300 }); executor.setWorkspaceId('ws');
        await until(async () => (await db.file_transfers.get(transfer.id))?.state === 'done', 700);
    });

    it('preserves retry budget offline and resumes on reconnect without a user retry', async () => {
        const db = await database(); await original(db);
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const storage = provider();
        const executor = queue(db, storage, { maxAttempts: 1 }); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(storage.getPresignedUploadUrl).not.toHaveBeenCalled();
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ state: 'queued', attempts: 0 });
        online.mockReturnValue(true); window.dispatchEvent(new Event('online'));
        await until(async () => (await db.file_transfers.get(transfer!.id))?.state === 'done');
    });

    it.each(['before', 'during'])('wakes a queued upload on Mac verification after losing the route %s upload', async timing => {
        const db = await database(); await original(db);
        const storage = provider();
        let paused = timing === 'before';
        vi.spyOn(remote, 'isRemoteWorkspacePaused').mockImplementation(() => paused);
        const upload = vi.fn(async () => {
            if (paused) throw new TypeError('The Mac is unavailable.');
            return new Response(null);
        });
        if (!paused) upload.mockImplementationOnce(async () => {
            paused = true;
            throw new DOMException('The Mac connection was interrupted.', 'NetworkError');
        });
        vi.stubGlobal('fetch', upload);
        const executor = queue(db, storage, { backoffBaseMs: 60_000 });
        executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        const read = () => db.file_transfers.get(transfer!.id);
        if (timing === 'during') await until(async () => paused && (await read())?.state === 'queued');
        window.dispatchEvent(new Event('online'));
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(storage.getPresignedUploadUrl).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
        expect(await read()).toMatchObject({ state: 'queued', attempts: 0, retry_at: 0 });
        paused = false;
        window.dispatchEvent(new Event('or3:remote-workspace-reconnected'));
        await until(async () => (await read())?.state === 'done');
        expect(storage.commitUpload).toHaveBeenCalledOnce();
        expect(await db.file_meta.get(hash)).toMatchObject({ storage_id: 'verified-original' });
    });

    it('preserves the upload retry budget when the Mac pipe drops while the browser is online', async () => {
        const db = await database(); await original(db);
        const storage = provider();
        const network = new MemoryNetwork();
        const host = await network.host().start();
        const device = await network.device.connect(host.route, new AbortController().signal);
        const server = (await host.pipes[Symbol.asyncIterator]().next()).value;
        const channel = workspaceChannel(device);
        const remote = workspaceChannel(server, async (_op, body) => {
            await new Response(body).arrayBuffer();
            network.cut();
            return new Response(null);
        });
        const upload = vi.fn()
            .mockImplementationOnce((_url: string, init: RequestInit) => channel.request('file.upload', init.body, init.signal ?? undefined))
            .mockResolvedValue(new Response(null));
        vi.stubGlobal('fetch', upload);
        const executor = queue(db, storage, { maxAttempts: 1, backoffBaseMs: 1 });
        executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        const readTransfer = () => db.file_transfers.get(transfer!.id);
        await until(async () => ['done', 'failed'].includes((await readTransfer())?.state ?? ''));
        await remote.done;
        expect(await readTransfer()).toMatchObject({ state: 'done', attempts: 0 });
        expect(upload).toHaveBeenCalledTimes(2);
        expect(storage.getPresignedUploadUrl).toHaveBeenCalledTimes(2);
        expect(storage.commitUpload).toHaveBeenCalledOnce();
        expect(await db.file_meta.get(hash)).toMatchObject({ storage_id: 'verified-original' });
    });

    it('retries a storage upload aborted outside the queue and commits the original', async () => {
        const db = await database(); await original(db);
        const storage = provider();
        const upload = vi.fn()
            .mockImplementationOnce(async (_url: string, init: RequestInit) => {
                expect(init.signal?.aborted).toBe(false);
                throw new DOMException('The upload request was interrupted', 'AbortError');
            })
            .mockResolvedValue(new Response('', { status: 200 }));
        vi.stubGlobal('fetch', upload);
        const executor = queue(db, storage, { maxAttempts: 1, backoffBaseMs: 1 });
        executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        const readTransfer = () => db.file_transfers.get(transfer!.id);
        await until(async () => ['done', 'failed'].includes((await readTransfer())?.state ?? ''));
        expect(await readTransfer()).toMatchObject({ state: 'done', attempts: 0 });
        expect(upload).toHaveBeenCalledTimes(2);
        expect(storage.getPresignedUploadUrl).toHaveBeenCalledTimes(2);
        expect(storage.commitUpload).toHaveBeenCalledOnce();
        expect(await db.file_meta.get(hash)).toMatchObject({ storage_id: 'verified-original' });
    });

    it('does not retry a storage upload explicitly cancelled through the queue', async () => {
        const db = await database(); await original(db);
        const storage = provider();
        const upload = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        }));
        vi.stubGlobal('fetch', upload);
        const executor = queue(db, storage, { backoffBaseMs: 1 });
        executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(() => upload.mock.calls.length === 1);
        executor.cancelTransfer(transfer!.id);
        await until(async () => (await db.file_transfers.get(transfer!.id))?.state === 'failed');
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ last_error: 'Transfer cancelled' });
        expect(upload).toHaveBeenCalledOnce();
        expect(storage.commitUpload).not.toHaveBeenCalled();
        expect((await db.file_meta.get(hash))?.storage_id).toBeUndefined();
    });

    it.each(['online event', 'queue restart'] as const)('promptly resumes an upload deferred by a failed offline fetch on %s', async resume => {
        const db = await database(); await original(db);
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const upload = vi.fn()
            .mockImplementationOnce(async () => {
                // Connectivity can change before the browser delivers its offline event.
                online.mockReturnValue(false);
                throw new TypeError('Failed to fetch');
            })
            .mockResolvedValue(new Response('', { status: 200 }));
        vi.stubGlobal('fetch', upload);
        const config = { maxAttempts: 1, backoffBaseMs: 60_000, backoffMaxMs: 60_000 };
        const executor = queue(db, provider(), config); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        const readTransfer = () => db.file_transfers.get(transfer!.id);
        await until(async () => {
            const current = await readTransfer();
            return current?.state === 'queued' && Boolean(current.last_error);
        });
        expect(await readTransfer()).toMatchObject({ attempts: 0 });
        expect(upload).toHaveBeenCalledOnce();

        online.mockReturnValue(true);
        if (resume === 'queue restart') {
            executor.dispose();
            queue(db, provider(), config).setWorkspaceId('ws');
        } else {
            window.dispatchEvent(new Event('online'));
        }
        await until(async () => (await readTransfer())?.state === 'done');
        expect(await readTransfer()).toMatchObject({ attempts: 0, consecutive_deferrals: 0 });
        expect(upload).toHaveBeenCalledTimes(2);
    });

    it.each([
        { reason: 'server retry deadline', retryAfter: 120_000 },
        { reason: 'online transport backoff', retryAfter: 0 },
    ])('honors a $reason across reconnect', async ({ retryAfter }) => {
        const db = await database(); await original(db);
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const clock = installFaultClock(Date.now());
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const upload = vi.fn()
            .mockImplementationOnce(async () => {
                if (!retryAfter) throw new TypeError('Failed to fetch');
                online.mockReturnValue(false);
                return new Response('', { status: 429, headers: { 'Retry-After': String(retryAfter / 1000) } });
            })
            .mockResolvedValue(new Response('', { status: 200 }));
        vi.stubGlobal('fetch', upload);
        const backoff = 60_000;
        const executor = queue(db, provider(), { backoffBaseMs: backoff }); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        const readTransfer = () => db.file_transfers.get(transfer!.id);
        await until(async () => Boolean((await readTransfer())?.last_error));
        const retryAt = clock.now() + (retryAfter || backoff);
        online.mockReturnValue(false);
        window.dispatchEvent(new Event('offline'));
        online.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(await readTransfer()).toMatchObject({ state: 'queued', attempts: 0, retry_at: retryAt });
        expect(upload).toHaveBeenCalledOnce();

        clock.set(retryAt);
        executor.dispose();
        queue(db).setWorkspaceId('ws');
        await until(async () => (await readTransfer())?.state === 'done');
        expect(upload).toHaveBeenCalledTimes(2);
    });

    it('retries within five minutes when storage asks for a much longer wait', async () => {
        const db = await database(); await original(db);
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        const clock = installFaultClock(Date.now());
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '86400' } })));
        const executor = queue(db, provider()); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(async () => Boolean((await db.file_transfers.get(transfer!.id))?.last_error));
        expect((await db.file_transfers.get(transfer!.id))!.retry_at! - clock.now()).toBeLessThanOrEqual(300_000);
    });

    it('fences a delayed former owner before network, metadata, progress and settlement', async () => {
        const db = await database(); await original(db);
        const presign = deferred<PresignedUrlResult>();
        const storage = provider(); storage.getPresignedUploadUrl = vi.fn(() => presign.promise);
        const executor = queue(db, storage, { leaseDurationMs: 90 }); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(() => vi.mocked(storage.getPresignedUploadUrl).mock.calls.length === 1);
        const claimed = await db.file_transfers.get(transfer!.id);
        await db.file_transfers.put({ ...claimed!, lease_owner: 'replacement', lease_expires_at: Date.now() + 60_000,
            bytes_done: 2, bytes_total: 5, last_attempt_at: (claimed!.last_attempt_at ?? 0) + 1 });
        presign.resolve({ url: 'https://storage.example/late', expiresAt: Date.now() + 60_000, storageId: 'stale-storage' });
        await new Promise(resolve => setTimeout(resolve, 160));
        expect(fetch).not.toHaveBeenCalled();
        expect(storage.commitUpload).not.toHaveBeenCalled();
        expect((await db.file_meta.get(hash))?.storage_id).toBeUndefined();
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ state: 'running', lease_owner: 'replacement', bytes_done: 2 });
    });

    it('does not publish metadata or completion after ownership is lost during commit', async () => {
        const db = await database(); await original(db);
        const commit = deferred<void>(); const storage = provider();
        storage.commitUpload = vi.fn(() => commit.promise);
        const executor = queue(db, storage, { leaseDurationMs: 90 }); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(() => vi.mocked(storage.commitUpload!).mock.calls.length === 1);
        const claimed = await db.file_transfers.get(transfer!.id);
        await db.file_transfers.put({ ...claimed!, lease_owner: 'replacement', lease_expires_at: Date.now() + 60_000,
            bytes_done: 2, last_attempt_at: (claimed!.last_attempt_at ?? 0) + 1 });
        commit.resolve();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect((await db.file_meta.get(hash))?.storage_id).toBeUndefined();
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ state: 'running', lease_owner: 'replacement', bytes_done: 2 });
    });

    it.each(['trash', 'purge'])('preserves only retained originals when %s wins while uploading', async action => {
        const db = setActiveWorkspaceDb(`delete-during-upload-${crypto.randomUUID()}`);
        databases.push(db); await db.open(); await original(db);
        const bytes = deferred<Response>(); vi.stubGlobal('fetch', vi.fn(() => bytes.promise));
        const storage = provider(); const executor = queue(db, storage); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(() => vi.mocked(fetch).mock.calls.length === 1);

        if (action === 'trash') await softDeleteFile(hash);
        else await db.transaction('rw', getWriteTxTableNames(db, 'file_meta', { include: ['file_blobs'] }), async () => {
            await db.file_meta.delete(hash);
            await db.file_blobs.delete(hash);
        });
        bytes.resolve(new Response('', { status: 200 }));
        await until(async () => ['done', 'failed'].includes((await db.file_transfers.get(transfer!.id))?.state ?? ''));

        if (action === 'purge') {
            expect(storage.commitUpload).not.toHaveBeenCalled();
            expect(await db.file_meta.get(hash)).toBeUndefined();
            expect(await db.file_blobs.get(hash)).toBeUndefined();
        } else {
            expect(storage.commitUpload).toHaveBeenCalledOnce();
            expect(await db.file_meta.get(hash)).toMatchObject({ deleted: true, storage_id: 'verified-original' });
            expect((await db.file_blobs.get(hash))?.blob.size).toBe(5);
        }
    });

    it('aborts an outstanding request when lease renewal discovers replacement ownership', async () => {
        const db = await database(); await original(db);
        let byteSignal: AbortSignal | undefined;
        vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
            byteSignal = init.signal ?? undefined;
            return new Promise((_resolve, reject) => byteSignal?.addEventListener('abort',
                () => reject(byteSignal?.reason), { once: true }));
        }));
        const executor = queue(db, provider(), { leaseDurationMs: 90 }); executor.setWorkspaceId('ws');
        const transfer = await executor.enqueue(hash, 'upload');
        await until(() => Boolean(byteSignal));
        await db.file_transfers.update(transfer!.id, { lease_owner: 'replacement', lease_expires_at: Date.now() + 60_000 });
        await until(() => byteSignal?.aborted === true, 700);
        expect(await db.file_transfers.get(transfer!.id)).toMatchObject({ state: 'running', lease_owner: 'replacement', attempts: 0 });
    });

    it('settles a different tab waiter from persisted completion', async () => {
        const db = await database(); const otherDb = await database(db.name); await original(db);
        const owner = queue(db, provider(), { concurrency: 0 });
        const observer = queue(otherDb, provider(), { concurrency: 0 });
        owner.setWorkspaceId('ws'); observer.setWorkspaceId('ws');
        const transfer = await owner.enqueue(hash, 'upload');
        const result = observer.waitForTransfer(transfer!.id, 900, otherDb).then(() => 'done', () => 'timeout');
        await db.file_transfers.update(transfer!.id, { state: 'done' });
        expect(await result).toBe('done');
    });

    it('delivers verified bytes to the requesting tab when another tab owns an uncached download', async () => {
        policy.cloud = true; policy.cacheBytes = 0;
        const db = await database(); const otherDb = await database(db.name);
        await db.file_meta.put({ ...meta(), storage_id: 'remote-original', storage_provider_id: 'recovery-provider' });
        const body = deferred<Response>(); vi.stubGlobal('fetch', vi.fn(async () => (await body.promise).clone()));
        const owner = queue(db); const requester = queue(otherDb);
        owner.setWorkspaceId('ws'); requester.setWorkspaceId('ws');
        const transfer = await owner.enqueue(hash, 'download');
        await until(() => vi.mocked(fetch).mock.calls.length === 1);
        const received = requester.ensureDownloadedBlob(hash);
        body.resolve(new Response('hello', { headers: { 'content-type': 'text/plain' } }));
        const outcome = await Promise.race([received, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 1_000))]);
        expect(await outcome?.text()).toBe('hello');
        expect(await db.file_blobs.get(hash)).toBeUndefined();
        expect((await db.file_transfers.get(transfer!.id))?.state).toBe('done');
    });

    it('recovers an original with no upload intent left by a previous interrupted intake', async () => {
        policy.cloud = true;
        const db = await database(); await original(db);
        const executor = queue(db); executor.setWorkspaceId('ws');
        await until(async () => (await db.file_transfers.toArray()).some(row => row.hash === hash && row.state === 'done'), 700);
        expect((await db.file_meta.get(hash))?.storage_id).toBe('verified-original');
        expect((await db.file_transfers.toArray()).filter(row => row.hash === hash && row.state === 'done')).toHaveLength(1);
    });

    it('recovers the new workspace originals when an old recovery scan finishes after a switch', async () => {
        policy.cloud = true;
        const previousDb = await database();
        const nextDb = await database();
        await original(previousDb);
        await previousDb.file_meta.update(hash, { deleted: true });
        await original(nextDb);
        let activeDb = previousDb;
        const storage = provider();
        // An orphan must be attributable without relying on the active session.
        await nextDb.pending_ops.put({ id: crypto.randomUUID(), accountId: 'account', tableName: 'file_meta', pk: hash,
            operation: 'put', payload: meta(), attempts: 0, status: 'pending', createdAt: 1,
            stamp: { opId: crypto.randomUUID(), deviceId: 'local', clock: 1, hlc: '1:0:local' } });
        const executor = queue(previousDb, storage, { dbResolver: () => activeDb, requireSyncHistory: false });
        // Complete the real IndexedDB read after changing the queue's binding.
        previousDb.file_meta.hook('reading', row => {
            activeDb = nextDb;
            executor.setWorkspaceId('next', 'account');
            return row;
        });

        executor.setWorkspaceId('previous', 'account');
        await until(async () => (await nextDb.file_meta.get(hash))?.storage_id === 'verified-original');
        expect(storage.getPresignedUploadUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: 'next' }));
        expect(await previousDb.file_transfers.count()).toBe(0);
    });

    it('rolls back original intake if its durable upload intent cannot be persisted', async () => {
        policy.cloud = true;
        const db = setActiveWorkspaceDb(`atomic-intake-${crypto.randomUUID()}`); databases.push(db); await db.open();
        const executor = queue(db, provider(), { concurrency: 0 }); executor.setWorkspaceId('ws');
        vi.spyOn(queues, 'getStorageTransferQueue').mockReturnValue(executor);
        vi.spyOn(db.file_transfers, 'put').mockRejectedValue(new Error('intent disk failure'));
        await expect(createOrRefFile(new NodeBlob(['hello'], { type: 'text/plain' }) as unknown as Blob, 'hello.txt'))
            .rejects.toThrow('intent disk failure');
        expect(await db.file_meta.get(hash)).toBeUndefined();
        expect(await db.file_blobs.get(hash)).toBeUndefined();
    });
});
