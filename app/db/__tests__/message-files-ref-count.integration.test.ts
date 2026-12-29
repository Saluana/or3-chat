import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { Blob as NativeBlob, File as NativeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    evictWorkspaceDb,
    getDb,
    setActiveWorkspaceDb,
} from '../client';
import type { FileMeta, Message } from '../schema';
import {
    addFilesToMessage,
    removeFileFromMessage,
    filesForMessage,
} from '../message-files';
import { createOrRefFile, softDeleteFile, restoreMany } from '../files';
import { parseFileHashes } from '../files-util';
import { HookBridge } from '~/core/sync/hook-bridge';
import { saveConnectorImages } from '~/utils/connectors/chat-files';

const hooks = vi.hoisted(() => {
    const filters = new Map<
        string,
        Array<(value: unknown) => unknown | Promise<unknown>>
    >();
    return {
        addFilter(
            name: string,
            filter: (value: unknown) => unknown | Promise<unknown>
        ) {
            const registered = filters.get(name) ?? [];
            registered.push(filter);
            filters.set(name, registered);
        },
        clear() {
            filters.clear();
        },
        async applyFilters(name: string, initial: unknown) {
            let value = initial;
            for (const filter of filters.get(name) ?? []) {
                value = await filter(value);
            }
            return value;
        },
        doAction: vi.fn(async (_name: string) => {}),
    };
});

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => hooks,
}));

const TEST_HASH = `sha256:${'a'.repeat(64)}`;

const computeFileHashMock = vi.hoisted(() => vi.fn());

vi.mock('~/utils/hash', async (importOriginal) => {
    const actual = await importOriginal<typeof import('~/utils/hash')>();
    return {
        ...actual,
        computeFileHash: computeFileHashMock,
    };
});

let workspaceId = '';

function message(id: string, fileHashes?: string[]): Message {
    return {
        id,
        thread_id: 'thread-1',
        role: 'user',
        index: 0,
        created_at: 1,
        updated_at: 1,
        deleted: false,
        clock: 0,
        file_hashes: fileHashes ? JSON.stringify(fileHashes) : undefined,
    };
}

function fileMeta(
    hash = TEST_HASH,
    refCount = 0
): FileMeta {
    return {
        hash,
        name: 'attachment.txt',
        mime_type: 'text/plain',
        kind: 'image',
        size_bytes: 4,
        ref_count: refCount,
        created_at: 1,
        updated_at: 1,
        deleted: false,
        clock: 0,
    };
}

async function storedHashes(messageId: string): Promise<string[]> {
    const stored = await getDb().messages.get(messageId);
    return parseFileHashes(stored?.file_hashes);
}

beforeEach(async () => {
    vi.stubGlobal('Blob', NativeBlob);
    hooks.clear();
    hooks.doAction.mockReset();
    hooks.doAction.mockImplementation(async () => {});
    computeFileHashMock.mockReset();
    computeFileHashMock.mockResolvedValue(TEST_HASH);
    workspaceId = `file-ref-count-${crypto.randomUUID()}`;
    const db = setActiveWorkspaceDb(workspaceId);
    await db.open();
});

afterEach(async () => {
    vi.unstubAllGlobals();
    const dbName = `or3-db-${workspaceId}`;
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspaceId);
    await Dexie.delete(dbName);
});

describe('message file ref_count integrity', () => {
    it.each([false, true])('restores direct-upload coordinates in one write (concurrent %s)', async concurrent => {
        const db = getDb();
        vi.stubGlobal('File', NativeFile);
        const policy = await import('~/core/storage/file-policy');
        const queue = await import('~/core/storage/transfer-queue');
        const { DEFAULT_FILE_POLICY } = await import('~~/shared/storage/file-policy');
        const deleted = { ...fileMeta(), deleted: true, deleted_at: 1, storage_id: 'stale', clock: 41 };
        if (!concurrent) await db.file_meta.put(deleted);
        const coordinates = { storage_id: 'uploaded', storage_provider_id: 'current' };
        const uploadDirect = async (meta: FileMeta) => {
            if (concurrent) await db.file_meta.put(deleted);
            return { ...meta, ...coordinates };
        };
        const spies = [
            vi.spyOn(policy, 'isCloudFileStorageEnabled').mockReturnValue(true),
            vi.spyOn(policy, 'loadFilePolicy').mockResolvedValue({ ...DEFAULT_FILE_POLICY, maxCachedFileBytes: 0 }),
            vi.spyOn(queue, 'getStorageTransferQueue').mockReturnValue({ getWorkspaceId: () => workspaceId, uploadDirect } as unknown as ReturnType<typeof queue.getStorageTransferQueue>),
        ];
        try {
            const changes = vi.fn();
            db.file_meta.hook('updating', changes);
            const result = await createOrRefFile(new File(['same'], 'same.txt', { type: 'text/plain' }), 'same.txt');
            expect(changes).toHaveBeenCalledOnce();
            expect(result).toMatchObject({ ...coordinates, deleted: false, ref_count: 1 });
            expect(result.deleted_at).toBeUndefined();
            expect(result.clock).toBeGreaterThan(41);
            expect(await db.file_meta.get(TEST_HASH)).toEqual(result);
            expect(await db.file_blobs.get(TEST_HASH)).toBeUndefined();
        } finally { for (const spy of spies) spy.mockRestore(); }
    });

    it.each(['content', 'conflict', 'intake'])('protects %s in a recovery journal from file deletion', async kind => {
        const db = getDb();
        const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
        const { hardDeleteMany } = await import('../files');
        const scope = documentRecoveryScope(db.name);
        const key = kind === 'conflict' ? `or3:document:v1:${scope}:legacy` : documentDraftKey(scope, 'doc', 'writer');
        const content = { type: 'doc', content: [{ type: 'or3Image', attrs: { hash: TEST_HASH } }] };
        await db.file_meta.put(fileMeta());
        localStorage.setItem(key, JSON.stringify(kind === 'content' ? { content } : kind === 'conflict'
            ? { conflicts: [['pane', { content }]] } : { provisionalRefs: { [TEST_HASH]: 1 } }));
        try {
            await expect(softDeleteFile(TEST_HASH)).rejects.toThrow(/document draft/);
            await expect(hardDeleteMany([TEST_HASH])).rejects.toThrow(/document draft/);
            expect((await db.file_meta.get(TEST_HASH))?.deleted).toBe(false);
        } finally { localStorage.removeItem(key); }
    });

    it.each(['intake', 'concurrent', 'attach', 'import', 'restore'])('revives deleted metadata past its tombstone on %s', async path => {
        const db = getDb();
        const deleted = { ...fileMeta(), deleted: true, deleted_at: 1 };
        if (path === 'concurrent') {
            hooks.addFilter('db.files.create:filter:input', async value => {
                await db.file_meta.put(deleted);
                return value;
            });
        } else await db.file_meta.put(deleted);
        await db.tombstones.put({ id: `file_meta:${TEST_HASH}`, tableName: 'file_meta', pk: TEST_HASH, clock: 900, deletedAt: 1 });
        const blob = new Blob(['same'], { type: 'text/plain' });
        if (path === 'attach') {
            await db.messages.put(message('reattach'));
            await addFilesToMessage('reattach', [{ type: 'blob', blob, name: 'same.txt' }]);
            expect(await storedHashes('reattach')).toEqual([TEST_HASH]);
        } else if (path === 'import') {
            const { importWorkspaceFile } = await import('../workspace-files');
            const saved = await importWorkspaceFile({ db, workspaceId, generation: 0, subject: null,
                signal: new AbortController().signal, writable: true, assertCurrent: () => {} }, blob, 'same.txt');
            expect(saved.post.file_hashes).toContain(TEST_HASH);
        } else if (path === 'restore') await restoreMany([TEST_HASH]);
        else await createOrRefFile(blob, 'same.txt');
        const meta = await db.file_meta.get(TEST_HASH);
        expect(meta?.deleted).toBe(false);
        expect(meta?.deleted_at).toBeUndefined();
        expect(meta?.clock).toBeGreaterThan(900);
        expect(meta?.ref_count).toBe(path === 'restore' ? 0 : 1);
    });

    it('protects referenced hashes across principals and unattributed holds', async () => {
        const db = getDb();
        const other = `sha256:${'b'.repeat(64)}`;
        await db.file_meta.bulkPut([fileMeta(), fileMeta(other)]);
        const auth = await import('~/composables/auth/useSessionContext');
        const session = vi.spyOn(auth, 'getCachedSessionContext');
        try {
            const hold = { id: 'hold', variant: 'history_reset', status: 'quarantined', tableName: 'messages',
                localRow: { file_hashes: JSON.stringify([TEST_HASH]) }, accountId: 'A' };
            await db.sync_quarantine.put(hold as any);
            session.mockReturnValue({ user: { id: 'A' } } as any);
            await expect(softDeleteFile(TEST_HASH)).rejects.toThrow(/recovery/);
            session.mockReturnValue({ user: { id: 'B' } } as any);
            await softDeleteFile(other);
            await db.sync_quarantine.put({ ...hold, accountId: undefined } as any);
            await expect(softDeleteFile(TEST_HASH)).rejects.toThrow(/recovery/);
            await db.sync_quarantine.put(hold as any);
            await expect(softDeleteFile(TEST_HASH)).rejects.toThrow(/recovery/);
            expect((await db.file_meta.get(TEST_HASH))?.deleted).toBe(false);
        } finally { session.mockRestore(); }
    });

    it('does not save late connector previews in the workspace switched to during a batch', async () => {
        const origin = getDb();
        const otherId = workspaceId + '-other';
        vi.stubGlobal('Image', undefined);
        const image = { hash: TEST_HASH, mime: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=' };
        hooks.doAction.mockImplementation(async name => {
            if (name === 'db.files.create:action:after') setActiveWorkspaceDb(otherId);
        });
        try {
            await saveConnectorImages([image, image], () => {
                if (getDb() !== origin) throw new Error('Preview owner changed');
            });
            expect(await getDb().file_meta.get(TEST_HASH)).toBeUndefined();
            expect(getDb().name).toBe('or3-db-' + otherId);
        } finally {
            setActiveWorkspaceDb(workspaceId);
            evictWorkspaceDb(otherId);
            await Dexie.delete('or3-db-' + otherId);
        }
    });
    it('reads attachment metadata from the same workspace as the message', async () => {
        const db = getDb();
        await db.messages.put(message('read-owner', [TEST_HASH]));
        await db.file_meta.put(fileMeta());
        const original = db.messages.get.bind(db.messages);
        const read = vi.spyOn(db.messages, 'get').mockImplementationOnce((...args) => {
            return original(...args).then(row => {
                setActiveWorkspaceDb(null);
                return row;
            });
        });
        try { expect(await filesForMessage('read-owner')).toMatchObject([{ hash: TEST_HASH }]); }
        finally { read.mockRestore(); }
    });

    it('releases the intake reference if its owner expires during the create notification', async () => {
        const db = getDb();
        let current = true;
        hooks.doAction.mockImplementation(async name => { if (name === 'db.files.create:action:after') current = false; });
        await expect(createOrRefFile(new Blob(['data']), 'file.bin', {
            assertCurrent() { if (!current) throw new Error('Owner expired'); },
        })).rejects.toThrow('Owner expired');
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(0);
        expect(await db.file_blobs.get(TEST_HASH)).toBeDefined();
    });
    // Failure inventory: timed hooks expire catalog/message/batch transactions;
    // failed notifications cannot undo committed ownership or invite a retry.
    it.each(['new-file', 'duplicate', 'attach', 'detach', 'catalog', 'remove', 'batch'] as const)('commits %s before asynchronous file notifications', async path => {
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        if (path !== 'new-file') await db.file_meta.put(fileMeta(TEST_HASH, path === 'detach' || path === 'remove' ? 1 : 0));
        await db.messages.put(message('notify-message', path === 'detach' ? [TEST_HASH] : []));
        const observed: boolean[] = [];
        hooks.doAction.mockImplementation(async name => {
            if (!name.startsWith('db.files.')) return;
            await new Promise(resolve => setTimeout(resolve, 10));
            observed.push(Boolean(Dexie.currentTransaction));
            if (name.endsWith(':after')) throw new Error('Notification failed');
        });
        const { catalogWorkspaceFile, removeWorkspaceFile } = await import('../workspace-files');
        const { commitPreparedPostBatch } = await import('../posts');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const { mergeWorkspaceItemMetadata } = await import('~~/shared/posts/workspace-item');
        if (path === 'new-file' || path === 'duplicate') await createOrRefFile(new Blob(['test'], { type: 'text/plain' }), 'test.txt');
        else if (path === 'attach') await addFilesToMessage('notify-message', [{ type: 'hash', hash: TEST_HASH }]);
        else if (path === 'detach') await removeFileFromMessage('notify-message', TEST_HASH);
        else if (path === 'catalog') await catalogWorkspaceFile(scope, TEST_HASH);
        else {
            const row = { id: 'notify-post', title: 'File', postType: 'doc', content: '',
                file_hashes: JSON.stringify([TEST_HASH]), deleted: false, clock: 1, created_at: 1, updated_at: 1,
                meta: mergeWorkspaceItemMetadata(undefined, { version: 1, trashed_at: 1 }) };
            if (path === 'remove') {
                await db.posts.put(row);
                await removeWorkspaceFile(scope, row.id, await workspaceRevision(row));
            } else await commitPreparedPostBatch({ db, assertCurrent: () => {}, expected: { id: row.id, content: null }, posts: [row], immutableIds: [] });
        }
        expect(observed.length).toBeGreaterThan(0);
        expect(observed.every(transaction => !transaction)).toBe(true);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(path === 'detach' || path === 'remove' ? 0 : 1);
        if (path === 'attach') expect(await storedHashes('notify-message')).toEqual([TEST_HASH]);
        if (path === 'detach') expect(await storedHashes('notify-message')).toEqual([]);
    });
    it.each([false, true])('restores supplied local bytes on duplicate intake (Trash: %s)', async trashed => {
        const { importWorkspaceFile, updateWorkspaceFile } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        const observed: number[] = [];
        hooks.doAction.mockImplementation(async name => {
            if (name === 'workspace.files:action:after') observed.push((await db.file_meta.get(TEST_HASH))!.ref_count);
        });
        const original = new Blob(['offline original'], { type: 'text/plain' });
        const first = await importWorkspaceFile(scope, original, 'notes.txt');
        if (trashed) await updateWorkspaceFile(scope, first.post.id, await workspaceRevision(first.post), { trashed: true });
        await db.file_blobs.delete(TEST_HASH);
        const duplicate = await importWorkspaceFile(scope, original, 'uploaded-again.txt');
        expect(duplicate.post.id).toBe(first.post.id);
        expect(duplicate.restored).toBe(trashed);
        // Closing at the commit notification must not strand a second reference.
        expect(observed).toEqual(trashed ? [1, 1, 1] : [1]);
        expect(await (await db.file_blobs.get(TEST_HASH))?.blob.text()).toBe('offline original');
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
    });

    // With sync capture active, removal must commit the tombstone, outbox and
    // ownership change together; an aborted tombstone write must retain them all.
    it.each(['commit', 'abort'] as const)('permanently removes a trashed native document atomically with sync: %s', async (outcome) => {
        const { updateWorkspaceFile, removeWorkspaceFile } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        await db.file_meta.put(fileMeta(TEST_HASH, 2));
        await db.file_blobs.put({ hash: TEST_HASH, blob: new Blob(['original']) });
        const row = { id: 'removed-document', title: 'Removed document', postType: 'doc', content: '{"type":"doc","content":[]}',
            file_hashes: JSON.stringify([TEST_HASH]), deleted: false, clock: 1, created_at: 1, updated_at: 1 };
        await db.posts.bulkPut([row, { ...row, id: 'retained-checkpoint', postType: 'or3:document-revision' }]);
        const trashed = await updateWorkspaceFile(scope, row.id, await workspaceRevision(row), { trashed: true });
        const bridge = new HookBridge(db);
        bridge.start();
        const revision = await workspaceRevision(trashed);
        const originalPut = IDBObjectStore.prototype.put;
        const tombstonePut = outcome === 'abort'
            ? vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
                if (this.name === db.tombstones.name) throw new Error('Synthetic tombstone write failure');
                return originalPut.apply(this, args);
            }) : undefined;
        try {
            if (outcome === 'abort') {
                await expect(removeWorkspaceFile(scope, row.id, revision)).rejects.toThrow();
                expect((await db.posts.get(row.id))?.deleted).toBe(false);
                expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(2);
                expect(await db.tombstones.get(`posts:${row.id}`)).toBeUndefined();
                expect(await db.pending_ops.count()).toBe(0);
                tombstonePut!.mockRestore();
            }
            await removeWorkspaceFile(scope, row.id, revision);
            const tombstone = await db.tombstones.get(`posts:${row.id}`);
            const ops = await db.pending_ops.where('[tableName+pk]').equals(['posts', row.id]).toArray();
            expect(ops).toHaveLength(1);
            expect(ops[0]).toMatchObject({ operation: 'delete', pk: row.id });
            expect(tombstone).toMatchObject({ tableName: 'posts', pk: row.id, opId: ops[0]!.stamp.opId });
        } finally {
            tombstonePut?.mockRestore();
            bridge.stop();
        }
        expect((await db.posts.get(row.id))?.deleted).toBe(true);
        expect((await db.posts.get('retained-checkpoint'))?.deleted).toBe(false);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
        expect(await db.file_blobs.get(TEST_HASH)).toBeDefined();
        const { hardDeleteMany } = await import('../files');
        await expect(hardDeleteMany([TEST_HASH])).rejects.toThrow(/referenced/);
    });

    it('refuses to expose or overwrite an unsupported catalog state', async () => {
        const { catalogWorkspaceFile, updateWorkspaceFile } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const { isVisibleWorkspaceItem } = await import('~~/shared/posts/workspace-item');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        await db.file_meta.put(fileMeta());
        const saved = await catalogWorkspaceFile(scope, TEST_HASH);
        const unsupported = { ...saved.post, meta: JSON.stringify({ 'or3.workspace-item': { version: 2, trashed_at: 1 } }) };
        await db.posts.put(unsupported);
        expect(isVisibleWorkspaceItem(unsupported)).toBe(false);
        await expect(catalogWorkspaceFile(scope, TEST_HASH)).rejects.toThrow(/unsupported/i);
        await expect(updateWorkspaceFile(scope, unsupported.id, await workspaceRevision(unsupported), { trashed: false })).rejects.toThrow(/unsupported/i);
        expect(await db.posts.get(unsupported.id)).toEqual(unsupported);
    });

    it('reads the unindexed remainder in bounded continuation pages without changing the original bytes', async () => {
        const { importWorkspaceFile } = await import('../workspace-files');
        const { workspaceRead } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        const original = 'a'.repeat(65535) + '😀tail';
        const imported = await importWorkspaceFile(scope, new Blob([original], { type: 'text/plain' }), 'continuation.txt');
        let continuation: string | undefined;
        let content = '';
        for (let page = 0; page < 100; page++) {
            const result = await workspaceRead(scope, { kind: 'file', id: imported.post.id }, continuation);
            expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThan(16 * 1024);
            content += result.content;
            if (!result.continuation) break;
            continuation = result.continuation;
        }
        expect(content).toBe(original);
        expect(await (await db.file_blobs.get(TEST_HASH))!.blob.text()).toBe(original);
    });
    it('imports existing metadata without fetching bytes or restoring Trash and explicitly enables text search', async () => {
        const { catalogWorkspaceFile, updateWorkspaceFile, enableWorkspaceFileText } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        await db.file_meta.put({ ...fileMeta(), name: 'existing.txt', kind: 'file' });
        const original = await catalogWorkspaceFile(scope, TEST_HASH);
        expect(original.post.content).toBe('');
        expect(await db.file_blobs.count()).toBe(0);
        const trashed = await updateWorkspaceFile(scope, original.post.id, await workspaceRevision(original.post), { trashed: true });
        const duplicate = await catalogWorkspaceFile(scope, TEST_HASH);
        expect(duplicate.restored).toBe(false);
        expect(duplicate.post.meta).toBe(trashed.meta);
        const restored = await updateWorkspaceFile(scope, original.post.id, await workspaceRevision(trashed), { trashed: false });
        await db.file_blobs.put({ hash: TEST_HASH, blob: new Blob(['explicit text']) });
        const enabled = await enableWorkspaceFileText(scope, restored.id, await workspaceRevision(restored));
        expect(enabled.content).toBe('explicit text');
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
    });
    it('lists a compatible saved file even after a hundred incompatible entries', async () => {
        const { listPortableWorkspaceFiles } = await import('~/composables/plugins/portable-workspace-files');
        const { FILE_CATALOG_POST_TYPE } = await import('~~/shared/posts/workspace-item');
        const { workspaceFileId } = await import('../workspace-files');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        const metas = Array.from({ length: 101 }, (_, index) => ({
            ...fileMeta('sha256:' + index.toString(16).padStart(64, '0')),
            mime_type: index === 100 ? 'application/pdf' : 'text/plain', kind: 'file' as const,
        }));
        await db.file_meta.bulkPut(metas);
        await db.posts.bulkPut(metas.map(meta => ({ id: workspaceFileId(meta.hash), title: meta.name,
            postType: FILE_CATALOG_POST_TYPE, file_hashes: JSON.stringify([meta.hash]), content: '',
            deleted: false, created_at: 1, updated_at: 1, clock: 1 })));
        const { testRuntimeConfig } = await import('~~/tests/setup');
        const previous = testRuntimeConfig.value.public.ssrAuthEnabled;
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        try {
            const files = await listPortableWorkspaceFiles(scope, { multiple: false, accept: ['application/pdf'] }, '');
            expect(files.map(file => file.hash)).toEqual([metas[100]!.hash]);
        } finally {
            testRuntimeConfig.value.public.ssrAuthEnabled = previous;
        }
    });

    it('retains recording metadata when an ordinary import wins the catalog race', async () => {
        const { catalogWorkspaceFile } = await import('../workspace-files');
        const { workspaceItemMetadata } = await import('~~/shared/posts/workspace-item');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        await db.file_meta.put({ ...fileMeta(), name: 'note.wav', kind: 'file', mime_type: 'audio/wav' });
        let concurrent = false;
        hooks.doAction.mockImplementation(async name => {
            if (name !== 'workspace.files:action:before' || concurrent) return;
            concurrent = true;
            await catalogWorkspaceFile(scope, TEST_HASH);
        });
        const saved = await catalogWorkspaceFile(scope, TEST_HASH, { recordingDurationMs: 1200 });
        expect(workspaceItemMetadata((await db.posts.get(saved.post.id))?.meta)?.recording_duration_ms).toBe(1200);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
    });

    it('rejects catalog intake through the existing attachment policy before persisting bytes', async () => {
        const { importWorkspaceFile } = await import('../workspace-files');
        const db = getDb();
        const scope = { db, workspaceId, signal: new AbortController().signal, writable: true, assertCurrent() {} } as never;
        hooks.addFilter('files.attach:filter:input', () => false);
        await expect(importWorkspaceFile(scope, new Blob(['private']), 'private.txt')).rejects.toThrow(/rejected/);
        expect(await db.file_meta.count()).toBe(0);
        expect(await db.posts.count()).toBe(0);
    });

    it('removes only trashed catalog ownership while preserving shared message bytes', async () => {
        const { catalogWorkspaceFile, updateWorkspaceFile, removeWorkspaceFile } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        await db.file_meta.put(fileMeta(TEST_HASH, 1));
        await db.file_blobs.put({ hash: TEST_HASH, blob: new Blob(['shared']) });
        await db.messages.put(message('shared-message', [TEST_HASH]));
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent() {} } as never;
        const saved = await catalogWorkspaceFile(scope, TEST_HASH);
        await expect(removeWorkspaceFile(scope, saved.post.id, await workspaceRevision(saved.post))).rejects.toThrow(/Trash/);
        const trashed = await updateWorkspaceFile(scope, saved.post.id, await workspaceRevision(saved.post), { trashed: true });
        await removeWorkspaceFile(scope, trashed.id, await workspaceRevision(trashed));
        expect((await db.posts.get(trashed.id))?.deleted).toBe(true);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
        expect(await db.file_blobs.get(TEST_HASH)).toBeDefined();
        expect(await storedHashes('shared-message')).toEqual([TEST_HASH]);
    });

    it.each(['message', 'catalog', 'trashed catalog', 'revision', 'unsent draft'])('refuses physical deletion retained by a %s', async (owner) => {
        const { hardDeleteMany, softDeleteFile } = await import('../files');
        const db = getDb();
        await db.file_meta.put(fileMeta(TEST_HASH, 0));
        await db.file_blobs.put({ hash: TEST_HASH, blob: new Blob(['retained']) });
        if (owner === 'message') await db.messages.put(message('retaining-message', [TEST_HASH]));
        else if (owner === 'unsent draft') await db.workspace_tab_drafts.put({ id: 'user-1\u0000tab-1', account_key: 'user-1', tab_id: 'tab-1',
            updated_at: 1, draft: { version: 1, text: '', largeTextBlocks: [], updatedAt: 1,
                attachments: [{ hash: TEST_HASH, name: 'kept.png', mime: 'image/png', kind: 'image' }] } });
        else await db.posts.put({ id: 'retaining-post', title: 'Retained', content: '',
            postType: owner === 'revision' ? 'or3:document-revision' : 'or3:file',
            file_hashes: JSON.stringify([TEST_HASH]), meta: owner === 'trashed catalog'
                ? JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: 1 } }) : null,
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await expect(softDeleteFile(TEST_HASH)).rejects.toThrow(/referenced|unsent draft/);
        await expect(hardDeleteMany([TEST_HASH])).rejects.toThrow(/referenced|unsent draft/);
        expect((await db.file_meta.get(TEST_HASH))?.deleted).toBe(false);
        expect((await db.file_blobs.get(TEST_HASH))?.blob).toBeDefined();
    });
    it('retains catalog ownership through duplicate import, rename and logical Trash', async () => {
        const { importWorkspaceFile, updateWorkspaceFile } = await import('../workspace-files');
        const { workspaceRevision } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, generation: 0, subject: null,
            signal: new AbortController().signal, writable: true, assertCurrent: () => {} };
        const first = await importWorkspaceFile(scope, new Blob(['saffron notes'], { type: 'text/plain' }), 'notes.txt');
        expect(first.post.content).toBe('saffron notes');
        const renamed = await updateWorkspaceFile(scope, first.post.id, await workspaceRevision(first.post), { title: 'My notes' });
        const trashed = await updateWorkspaceFile(scope, first.post.id, await workspaceRevision(renamed), { trashed: true });
        const { readWorkspaceItem } = await import('~/utils/chat/workspace-items');
        await expect(readWorkspaceItem(scope, { kind: 'file', id: first.post.id })).rejects.toThrow(/unavailable/);
        expect((await db.file_meta.get(TEST_HASH))?.deleted).toBe(false);
        expect((await db.file_blobs.get(TEST_HASH))?.blob).toBeDefined();
        const duplicate = await importWorkspaceFile(scope, new Blob(['saffron notes'], { type: 'text/plain' }), 'other.txt');
        expect(duplicate.post.id).toBe(trashed.id);
        expect(duplicate.post.title).toBe('My notes');
        expect(duplicate.restored).toBe(true);
        const read = await readWorkspaceItem(scope, { kind: 'file', id: first.post.id });
        expect(read.content).toBe('saffron notes');
        expect(await db.posts.where('postType').equals('or3:file').count()).toBe(1);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
    });

    it('refuses a saved-file read when its original metadata is removed during revision hashing', async () => {
        const { importWorkspaceFile } = await import('../workspace-files');
        const { readWorkspaceItem } = await import('~/utils/chat/workspace-items');
        const db = getDb();
        const scope = { db, workspaceId, signal: new AbortController().signal, writable: true, assertCurrent() {} } as never;
        const saved = await importWorkspaceFile(scope, new Blob(['private saved content']), 'notes.txt');
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const hash = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
            await db.file_meta.update(TEST_HASH, { deleted: true });
            return digest(...args);
        });
        try {
            await expect(readWorkspaceItem(scope, { kind: 'file', id: saved.post.id })).rejects.toThrow(/unavailable/);
        } finally { hash.mockRestore(); }
    });

    it('indexes complete UTF-8 characters and keeps invalid text stored-only', async () => {
        const { extractWorkspaceFileText } = await import('../workspace-files');
        const prefix = await extractWorkspaceFileText(new Blob(['a'.repeat(65535) + '😀tail']), 'notes.md');
        expect(prefix.text).toBe('a'.repeat(65535));
        expect(prefix.coverage).toBe('prefix');
        expect(prefix.indexed_bytes).toBe(65535);
        const invalid = await extractWorkspaceFileText(new Blob([new Uint8Array([0xff, 0xfe, 0])]), 'notes.txt');
        expect(invalid).toEqual({ text: '', coverage: 'none', indexed_bytes: 0 });
    });
    it('rejects a stale workspace after hashing before writing metadata', async () => {
        const originalWorkspaceId = workspaceId;
        let releaseHash!: () => void;
        let hashStarted!: () => void;
        const hashGate = new Promise<void>((resolve) => {
            releaseHash = resolve;
        });
        const started = new Promise<void>((resolve) => {
            hashStarted = resolve;
        });
        computeFileHashMock.mockImplementationOnce(async () => {
            hashStarted();
            await hashGate;
            return TEST_HASH;
        });

        const pending = createOrRefFile(
            new Blob(['source'], { type: 'text/plain' }),
            'source.txt'
        );
        await started;

        const nextWorkspaceId = `file-ref-count-next-${crypto.randomUUID()}`;
        const nextDb = setActiveWorkspaceDb(nextWorkspaceId);
        await nextDb.open();
        releaseHash();

        await expect(pending).rejects.toThrow('workspace changed');

        setActiveWorkspaceDb(null);
        evictWorkspaceDb(nextWorkspaceId);
        await Dexie.delete(`or3-db-${nextWorkspaceId}`);
        workspaceId = originalWorkspaceId;
    });

    it('increments a hash attachment once and keeps duplicate attachment idempotent', async () => {
        const db = getDb();
        await db.messages.put(message('message-1'));
        await db.file_meta.put(fileMeta());

        await addFilesToMessage('message-1', [
            { type: 'hash', hash: TEST_HASH },
        ]);
        await addFilesToMessage('message-1', [
            { type: 'hash', hash: TEST_HASH },
        ]);

        expect(await storedHashes('message-1')).toEqual([TEST_HASH]);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
    });

    it('reconciles a hook-pruned Blob addition back to zero references', async () => {
        const db = getDb();
        await db.messages.put(message('message-1'));
        hooks.addFilter(
            'db.messages.files.validate:filter:hashes',
            () => []
        );

        await addFilesToMessage('message-1', [
            {
                type: 'blob',
                blob: new Blob(['same']),
                name: 'attachment.txt',
            },
        ]);

        expect(await storedHashes('message-1')).toEqual([]);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(0);
        expect(await db.file_blobs.count()).toBe(1);
    });

    it('serializes concurrent identical Blob creation into one row with one count per live edge', async () => {
        const db = getDb();
        await db.messages.bulkPut([
            message('message-1'),
            message('message-2'),
        ]);
        const blob = new Blob(['same']);

        await Promise.all([
            addFilesToMessage('message-1', [
                { type: 'blob', blob, name: 'one.txt' },
            ]),
            addFilesToMessage('message-2', [
                { type: 'blob', blob, name: 'two.txt' },
            ]),
        ]);

        expect(await db.file_meta.count()).toBe(1);
        expect(await db.file_blobs.count()).toBe(1);
        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(2);
        expect(await storedHashes('message-1')).toEqual([TEST_HASH]);
        expect(await storedHashes('message-2')).toEqual([TEST_HASH]);
    });

    it('decrements once per removed live edge and ignores repeated removal', async () => {
        const db = getDb();
        await db.messages.bulkPut([
            message('message-1', [TEST_HASH]),
            message('message-2', [TEST_HASH]),
        ]);
        await db.file_meta.put(fileMeta(TEST_HASH, 2));

        await removeFileFromMessage('message-1', TEST_HASH);
        await removeFileFromMessage('message-1', TEST_HASH);

        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(1);
        expect(await storedHashes('message-1')).toEqual([]);

        await removeFileFromMessage('message-2', TEST_HASH);

        expect((await db.file_meta.get(TEST_HASH))?.ref_count).toBe(0);
        expect(await storedHashes('message-2')).toEqual([]);
    });

    it('blocks hard deletion of an image referenced by another principal document draft in the same DB', async () => {
        const { hardDeleteMany } = await import('../files');
        const { documentDraftKey } = await import('~/utils/documents/document-recovery');
        const db = getDb();
        await db.file_meta.put(fileMeta(TEST_HASH, 0));
        await db.file_blobs.put({ hash: TEST_HASH, blob: new Blob(['peer-draft-image']) });
        const peerScope = JSON.stringify(['account-a', db.name]);
        const key = documentDraftKey(peerScope, 'doc-peer', 'tab-a');
        localStorage.setItem(key, JSON.stringify({
            writer: 'tab-a',
            content: { type: 'doc', content: [{ type: 'or3Image', attrs: { hash: TEST_HASH } }] },
        }));
        try {
            await expect(hardDeleteMany([TEST_HASH])).rejects.toThrow(/unsaved document draft/i);
            expect(await db.file_blobs.get(TEST_HASH)).toBeDefined();
        } finally {
            localStorage.removeItem(key);
        }
    });
});
