import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getFileBlob } from '~/db/files';
import { Or3DB } from '~/db/client';
import { cacheDownloadedFile, cleanupFileCache, markUploadedFileCached, originCacheBytes, usableFileBlob } from '../file-cache';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';

// Failure inventory: an old done marker can outlive its remote object; queued,
// failed and concurrent uploads can be the only copy; legacy bytes have no
// provenance; expiry must reclaim bytes only, preserving metadata/references.
// Protected or unavailable early rows must not starve later redundant bytes;
// equal access timestamps must still allow the bounded scan to advance.
// Real Dexie transactions own this contract; only the remote object I/O is faked.
let db: Or3DB;
const bytes = new TextEncoder().encode('original');
const hash = 'sha256:0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5';
const provider = { id: 'fs', getPresignedDownloadUrl: vi.fn(async () => ({ url: 'https://storage.test/original', storageId: 'object-1' })) };
beforeEach(async () => {
    vi.stubGlobal('navigator', { locks: { request: (_name: string, run: () => unknown) => run() } });
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
    db = new Or3DB(`or3-cache-test-${crypto.randomUUID()}`);
    await db.open();
    await db.file_meta.put({ hash, name: 'original.txt', mime_type: 'text/plain', kind: 'file', size_bytes: bytes.length, storage_id: 'object-1', storage_provider_id: 'fs', ref_count: 1, created_at: 1, updated_at: 1, clock: 1, deleted: false });
    await db.file_blobs.put({ hash, blob: new NodeBlob([bytes]) as unknown as Blob, cache_accessed_at: 1, cache_workspace_id: 'workspace', cache_provider_id: 'fs', cache_storage_id: 'object-1', cache_bytes: bytes.length });
});
afterEach(async () => { await db.delete(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('returns a cached original without rewriting the IndexedDB blob row', async () => {
    const result = await getFileBlob(hash, db, { localOnly: true });
    expect(await result?.text()).toBe('original');
    expect((await db.file_blobs.get(hash))?.cache_accessed_at).toBe(1);
});

it('does not renew or rewrite an already classified original after a repeated commit', async () => {
    const writes = vi.spyOn(db.file_blobs, 'put');
    await markUploadedFileCached(db, 'workspace', 'fs', hash, undefined, 'object-1');
    expect(writes).not.toHaveBeenCalled();
    expect((await db.file_blobs.get(hash))?.cache_accessed_at).toBe(1);
});

it.each(['queued', 'running', 'failed', 'pending_upload', 'remote_missing'])('retains an expired original with a %s upload', async state => {
    await db.file_transfers.put({ id: 'upload', hash, workspace_id: 'workspace', direction: 'upload', state: state as any, bytes_total: 0, bytes_done: 0, attempts: 0, created_at: 1, updated_at: 1 });
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeDefined();
});
it('retains the local copy when a previously committed remote object is unavailable', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeDefined();
});
it('retains the local copy when remote bytes are corrupt', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('corrupt!'));
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeDefined();
});
it('rechecks a new upload after remote verification and retains its source', async () => {
    vi.mocked(fetch).mockImplementation(async () => {
        await db.file_transfers.put({ id: 'racing-upload', hash, workspace_id: 'workspace', direction: 'upload', state: 'queued', bytes_total: 0, bytes_done: 0, attempts: 0, created_at: 1, updated_at: 1 });
        return new Response(bytes);
    });
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeDefined();
});
it('reclaims only verified redundant bytes and preserves canonical metadata', async () => {
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeUndefined();
    expect((await db.file_meta.get(hash))?.storage_id).toBe('object-1');
});
// Concurrent transfer completions must share one eviction verification. Remote
// I/O is held open to expose duplicate full-original reads before either deletes.
it('joins overlapping cleanup passes for the same workspace and provider', async () => {
    let release!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValue(new Promise(resolve => { release = resolve; }));
    const passes = [cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY),
        cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY)];
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const requests = vi.mocked(fetch).mock.calls.length;
    release(new Response(bytes));
    await Promise.all(passes);
    expect(requests).toBe(1);
    expect(await db.file_blobs.get(hash)).toBeUndefined();
});
it('keeps a v28 legacy original unclassified and protected after upgrade and reopen', async () => {
    const metadata = (await db.file_meta.get(hash))!;
    const name = db.name;
    await db.delete();
    const legacy = new Dexie(name);
    legacy.version(28).stores({ file_meta: 'hash', file_blobs: 'hash' });
    try {
        await legacy.open();
        await legacy.table('file_meta').put(metadata);
        await legacy.table('file_blobs').put({ hash, blob: new NodeBlob([bytes]) });
    } finally { legacy.close(); }

    db = new Or3DB(name);
    await db.open();
    expect(db.verno).toBeGreaterThanOrEqual(32);
    expect(await db.file_blobs.get(hash)).toEqual({ hash, blob: expect.any(NodeBlob) });
    // The new sparse index exists, but migrating must not enroll legacy bytes.
    expect(await db.file_blobs.where('cache_accessed_at').aboveOrEqual(1).count()).toBe(0);
    await cleanupFileCache(db, 'workspace', provider as any, {
        ...DEFAULT_FILE_POLICY, maxCachedFileBytes: 0, maxCacheBytes: 0, retentionDays: 1,
    });
    db.close();
    db = new Or3DB(name);
    await db.open();
    const retained = await db.file_blobs.get(hash);
    expect(retained).toEqual({ hash, blob: expect.any(NodeBlob) });
    expect(Array.from(new Uint8Array(await retained!.blob.arrayBuffer()))).toEqual(Array.from(bytes));
    expect(await db.file_meta.get(hash)).toEqual(metadata);
    expect(await db.pending_ops.count()).toBe(0);
});

it.each(['trash', 'upload', 'unavailable'] as const)('advances past protected %s rows without deleting them', async protection => {
    const protectedHashes = Array.from({ length: 50 }, (_, index) => `sha256:${'0'.repeat(60)}${index.toString(16).padStart(4, '0')}`);
    const meta = (await db.file_meta.get(hash))!;
    const cached = (await db.file_blobs.get(hash))!;
    // Every row has the same access time; advance by both timestamp and hash.
    for (const key of protectedHashes) {
        await db.file_meta.put({ ...meta, hash: key, deleted: protection === 'trash' });
        await db.file_blobs.put({ ...cached, hash: key });
        if (protection === 'upload') await db.file_transfers.put({ id: key, hash: key, workspace_id: 'workspace', direction: 'upload', state: 'queued', bytes_total: bytes.length, bytes_done: 0, attempts: 0, created_at: 1, updated_at: 1 });
    }
    if (protection === 'unavailable') {
        provider.getPresignedDownloadUrl.mockImplementation(async (options?: any) => ({ url: options?.hash === hash ? 'https://storage.test/original' : 'https://storage.test/missing', storageId: 'object-1' }));
        vi.mocked(fetch).mockImplementation(async input => String(input).endsWith('/missing') ? new Response(null, { status: 404 }) : new Response(bytes));
    }
    for (let pass = 0; pass < 12; pass++) await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(await db.file_blobs.get(hash)).toBeUndefined();
    expect(await db.file_blobs.count()).toBe(50);
    expect(await db.file_transfers.count()).toBe(protection === 'upload' ? 50 : 0);
});

// Cache admission must count bytes across workspaces without materializing Blob
// values; the existing eviction cases use a non-origin test DB and cannot catch it.
it.each([bytes.length, undefined, NaN, -1])('counts cache metadata conservatively without reading originals (%s)', async cacheBytes => {
    const inventoryDb = new Or3DB(`or3-db-cache-inventory-${crypto.randomUUID()}`);
    await inventoryDb.open();
    try {
        await inventoryDb.file_blobs.put({ ...(await db.file_blobs.get(hash))!, cache_bytes: cacheBytes });
        const reads = vi.spyOn(IDBIndex.prototype, 'openCursor');
        expect(await originCacheBytes()).toBe(cacheBytes === bytes.length ? bytes.length : Infinity);
        expect(reads).not.toHaveBeenCalled();
        reads.mockRestore();
    } finally { await inventoryDb.delete(); }
});

// Provider-attested checksum/size proves the actual committed object without
// transferring its bytes. A mismatched receipt must never authorize eviction.
it.each([true, false])('uses an exact provider content proof (valid=%s)', async valid => {
    const proofProvider = { ...provider, getPresignedDownloadUrl: vi.fn(async () => ({
        url: 'https://storage.test/original', storageId: 'object-1',
        verifiedContent: { hash: valid ? hash : `sha256:${'0'.repeat(64)}`, sizeBytes: bytes.length },
    })) };
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    await cleanupFileCache(db, 'workspace', proofProvider as any, DEFAULT_FILE_POLICY);
    expect(Boolean(await db.file_blobs.get(hash))).toBe(!valid);
    if (valid) expect(fetch).not.toHaveBeenCalled();
});

// Holds protect their original attachment references, not the whole workspace.
it.each(['theme', 'metadata', 'transfer', 'message', 'pending', 'resolved', 'racing'] as const)(
    'scopes history-held blob protection to referenced hashes (%s)', async kind => {
        const held = { id: 'held', variant: 'history_reset' as const, status: kind === 'resolved' ? 'discarded' as const : 'quarantined' as const,
            source: 'snapshot_apply' as const, sourceIncarnation: 'unknown', tableName: 'kv', pk: 'theme',
            op: kind === 'metadata' || kind === 'resolved' ? { hash }
                : kind === 'transfer' ? { hash, direction: 'upload' }
                : kind === 'message' ? { payload: { file_hashes: JSON.stringify([hash]) } }
                : { name: 'theme_selection', value: 'blank' },
            ...(kind === 'pending' ? { pendingIntent: [{ payload: { file_hashes: JSON.stringify([hash]) } }] as any } : {}),
            diagnostics: [], quarantinedAt: 1 };
        if (kind === 'racing') {
            vi.mocked(fetch).mockImplementation(async () => {
                await db.sync_quarantine.put({ ...held, localRow: { file_hashes: JSON.stringify([hash]) } });
                return new Response(bytes);
            });
        } else await db.sync_quarantine.put(held);
        await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
        expect(Boolean(await db.file_blobs.get(hash))).toBe(!['theme', 'resolved'].includes(kind));
        expect(await db.sync_quarantine.get('held')).toBeDefined();
    });

// Unpublished local references must remain usable offline, even when a remote
// copy happens to exist today. Recheck them after asynchronous remote proof.
it.each(['message-op', 'post-op', 'stream', 'draft', 'version', 'racing-draft', 'unrelated'] as const)(
    'retains cached bytes required by local intent (%s)', async kind => {
        const referencedHash = kind === 'unrelated' ? 'sha256:unrelated' : hash;
        const addReference = async () => {
            if (kind === 'message-op' || kind === 'post-op') {
                await db.pending_ops.put({ id: 'local-reference', tableName: kind === 'message-op' ? 'messages' : 'posts',
                    pk: 'local-row', operation: 'put', payload: { file_hashes: JSON.stringify([referencedHash]) },
                    status: 'failed_permanent', attempts: 1, createdAt: 1, stamp: { clock: 1, hlc: '1:0:device', opId: crypto.randomUUID(), deviceId: 'device' } });
            } else if (kind === 'stream') {
                await db.messages.put({ id: 'stream', thread_id: 'thread', role: 'assistant', index: 0,
                    pending: true, file_hashes: JSON.stringify([hash]), data: { content: 'still generating' },
                    created_at: 1, updated_at: 1, clock: 1, deleted: false });
            } else {
                const draft = { version: 1 as const, text: 'unsent', attachments: [{ hash: referencedHash, name: 'original.pdf', mime: 'application/pdf', kind: 'pdf' as const }], largeTextBlocks: [], updatedAt: 1 };
                if (kind === 'version') await db.workspace_draft_versions.put({ id: 'version', kind: 'version', account_key: 'account', tab_id: 'tab', writer_id: 'writer', sequence: 1, draft, updated_at: 1 });
                else await db.workspace_tab_drafts.put({ id: 'draft', account_key: 'account', tab_id: 'tab', draft, updated_at: 1 });
            }
        };
        if (kind === 'racing-draft') vi.mocked(fetch).mockImplementation(async () => { await addReference(); return new Response(bytes); });
        else await addReference();
        await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
        expect(Boolean(await db.file_blobs.get(hash))).toBe(kind !== 'unrelated');
        vi.mocked(fetch).mockImplementation(async () => new Response(bytes));
        await db.pending_ops.clear(); await db.messages.clear();
        await db.workspace_tab_drafts.clear(); await db.workspace_draft_versions.clear();
        await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
        expect(await db.file_blobs.get(hash)).toBeUndefined();
    });

it.each(['pending message', 'draft', 'version', 'operation', 'quarantine'])('rechecks a new %s reference under the eviction lock', async source => {
    vi.mocked(fetch).mockImplementation(async () => {
        const draft = { attachments: [{ hash }] };
        if (source === 'pending message') await db.messages.put({ id: 'm', pending: true, data: { nested: draft } } as any);
        if (source === 'draft') await db.workspace_tab_drafts.put({ id: 'd', draft } as any);
        if (source === 'version') await db.workspace_draft_versions.put({ id: 'v', kind: 'version', draft } as any);
        if (source === 'operation') await db.pending_ops.put({ id: 'o', status: 'failed_permanent', payload: draft } as any);
        if (source === 'quarantine') await db.sync_quarantine.put({ id: 'q', status: 'quarantined', variant: 'history_reset', localRow: draft } as any);
        return new Response(bytes);
    });
    await cleanupFileCache(db, 'workspace', provider as any, DEFAULT_FILE_POLICY);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await db.file_blobs.get(hash)).toBeDefined();
});

const incoming = 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const pressurePolicy = { ...DEFAULT_FILE_POLICY, maxCacheBytes: 16, maxCachedFileBytes: 16 };
const nextHash = 'sha256:' + 'b'.repeat(64);
async function seedPressure() {
    const meta = (await db.file_meta.get(hash))!;
    const row = (await db.file_blobs.get(hash))!;
    await db.delete();
    db = new Or3DB('or3-db-cache-pressure-' + crypto.randomUUID());
    await db.open();
    await db.file_meta.bulkPut([meta, { ...meta, hash: nextHash, storage_id: 'object-2' },
        { ...meta, hash: incoming, size_bytes: 5, storage_id: 'hello' }]);
    const now = Date.now();
    await db.file_blobs.bulkPut([{ ...row, cache_accessed_at: now - 2000 },
        { ...row, hash: nextHash, cache_storage_id: 'object-2', cache_accessed_at: now - 1000 }]);
}

function admission(onProof?: () => Promise<void>, policy = pressurePolicy) {
    const proof = vi.fn(async ({ hash, storageId }: { hash: string; storageId?: string }) => {
        await onProof?.();
        return { storageId, expiresAt: 0, url: '', verifiedContent: { hash, sizeBytes: bytes.length } };
    });
    return { proof, run: () => cacheDownloadedFile(db, 'workspace', 'fs', incoming, 'hello',
        new NodeBlob(['hello']) as unknown as Blob, policy, undefined, { id: 'fs', getPresignedDownloadUrl: proof }) };
}

it('persists approximate recency across reopen, stops after one proof and preserves hard retention', async () => {
    await seedPressure();
    const writes = vi.spyOn(db.file_blobs, 'put');
    const touches = vi.spyOn(db.file_cache_access, 'put');
    for (let read = 0; read < 3; read++) await usableFileBlob(await db.file_blobs.get(hash), db);
    expect((await db.file_cache_access.get(hash))?.last_used_at).toBeGreaterThan(0);
    expect(writes).not.toHaveBeenCalled();
    expect(touches).toHaveBeenCalledOnce();
    const name = db.name;
    db.close();
    db = new Or3DB(name);
    await db.open();
    const { proof, run } = admission();
    await run();
    expect(proof).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hash: nextHash, verifyContent: true }));
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.file_blobs.get(nextHash)).toBeUndefined();
    expect(await (await db.file_blobs.get(incoming))?.blob.text()).toBe('hello');
    expect(await originCacheBytes()).toBe(13);
    await db.file_blobs.put({ ...(await db.file_blobs.get(hash))!, cache_accessed_at: 1 });
    await cleanupFileCache(db, 'workspace', provider as any, pressurePolicy);
    expect(await db.file_blobs.get(hash)).toBeUndefined();
    expect(await db.file_cache_access.get(hash)).toBeUndefined();
});

it.each(['changed', 'held', 'pressure-gone', 'quota', 'oversized', 'no-lock', 'no-inventory', 'revoked', 'history-reset', 'read-during-proof'] as const)(
    'does not discard originals when admission changes (%s)', async reason => {
        await seedPressure();
        const { proof, run } = admission(async () => {
            if (reason === 'changed') await db.file_meta.update(hash, { clock: 42 });
            if (reason === 'held') await db.sync_quarantine.put({ id: 'held', variant: 'incoming', status: 'quarantined', op: { hash } } as any);
            if (reason === 'pressure-gone') await db.file_blobs.delete(nextHash);
            if (reason === 'revoked') await db.file_meta.update(incoming, { storage_id: 'other' });
            if (reason === 'history-reset') await db.sync_state.put({ id: 'sync_history', phase: 'resetting' } as any);
            if (reason === 'read-during-proof') await usableFileBlob(await db.file_blobs.get(hash), db);
        }, reason === 'oversized' ? { ...pressurePolicy, maxCachedFileBytes: 4 } : pressurePolicy);
        if (reason === 'no-lock') vi.stubGlobal('navigator', {});
        if (reason === 'no-inventory') vi.stubGlobal('indexedDB', {});
        if (reason === 'quota') {
            vi.spyOn(db.file_blobs, 'put').mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'));
            await expect(run()).rejects.toThrow();
        } else await run();
        expect(proof).toHaveBeenCalledTimes(['oversized', 'no-lock', 'no-inventory'].includes(reason) ? 0 : 1);
        expect(await db.file_blobs.get(hash)).toBeDefined();
        expect(Boolean(await db.file_blobs.get(incoming))).toBe(reason === 'pressure-gone');
    });

it('reconciles new workspace usage between proof and commit without discarding a partial victim set', async () => {
    await seedPressure();
    const other = new Or3DB('or3-db-new-' + crypto.randomUUID());
    let locked = false;
    vi.stubGlobal('navigator', { locks: { request: async (_name: string, run: () => Promise<unknown>) => {
        if (locked) throw new Error('nested cache lock');
        locked = true;
        try { return await run(); } finally { locked = false; }
    } } });
    try {
        const { run } = admission(async () => {
            await other.open();
            await other.file_meta.put((await db.file_meta.get(incoming))!);
            await cacheDownloadedFile(other, 'other', 'fs', incoming, 'hello',
                new NodeBlob(['hello']) as unknown as Blob, DEFAULT_FILE_POLICY);
        });
        await run();
        expect(await originCacheBytes()).toBe(21);
        expect(await db.file_blobs.count()).toBe(2);
        expect(await db.file_blobs.get(incoming)).toBeUndefined();
        expect(await other.file_blobs.get(incoming)).toBeDefined();
    } finally { await other.delete(); }
});

it('stops fallback body checks as soon as verified capacity covers the deficit', async () => {
    await seedPressure();
    await cacheDownloadedFile(db, 'workspace', 'fs', incoming, 'hello',
        new NodeBlob(['hello']) as unknown as Blob, pressurePolicy, undefined, provider as any);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await db.file_blobs.get(hash)).toBeUndefined();
    expect(await db.file_blobs.get(nextHash)).toBeDefined();
    expect(await db.file_blobs.get(incoming)).toBeDefined();
});

it('resolves failed upload evidence only for the editor who verified the retry', async () => {
    for (const account_id of ['A', 'B', undefined]) {
        await db.file_transfers.put({ id: account_id ?? 'legacy', account_id, hash, workspace_id: 'workspace', direction: 'upload',
            state: 'failed', bytes_total: 0, bytes_done: 0, attempts: 1, created_at: 1, updated_at: 1 });
    }
    await markUploadedFileCached(db, 'workspace', 'fs', hash, undefined, 'object-1', 'A');
    expect((await db.file_transfers.bulkGet(['A', 'B', 'legacy'])).map(row => row?.state)).toEqual(['done', 'failed', 'failed']);
});
