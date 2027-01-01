import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import Dexie, { type Table } from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as localSession from '~/composables/auth/useLocalWorkspaceSession';
import * as bridge from '~/core/sync/hook-bridge';
import { Or3DB, logicalStoreName } from '~/db/client';
import { getHookBridge, cleanupHookBridge } from '~/core/sync/hook-bridge';
import { computeHashHex } from '~/utils/hash';
import { STATIC_FILE_CEILING } from '~~/shared/storage/file-policy';
import {
    importWorkspaceStream,
    streamWorkspaceExport,
    streamWorkspaceExportToWritable,
    WORKSPACE_BACKUP_FORMAT,
    WORKSPACE_BACKUP_VERSION,
} from '~/utils/workspace-backup-stream';

// Exercise both sides of the byte boundary with real blobs at test scale.
vi.mock('~~/shared/storage/file-policy', async load => ({
    ...(await load<typeof import('~~/shared/storage/file-policy')>()),
    STATIC_FILE_CEILING: 64 * 1024,
}));

interface TestRow {
    id: string;
    value: string;
}

class BackupTestDb extends Dexie {
    messages!: Table<TestRow, string>;
    projects!: Table<TestRow, string>;

    constructor(name: string) {
        super(name);
        this.version(1).stores({
            messages: 'id',
            projects: 'id',
        });
    }
}

const databases: Dexie[] = [];

function createBlob(
    parts: ConstructorParameters<typeof NodeBlob>[0],
    options?: ConstructorParameters<typeof NodeBlob>[1]
): Blob {
    return new NodeBlob(parts, options) as unknown as Blob;
}

function createDb(): BackupTestDb {
    const db = new BackupTestDb(
        `workspace-backup-replace-${crypto.randomUUID()}`
    );
    databases.push(db);
    return db;
}

function backupBlob(lines: unknown[]): Blob {
    return createBlob([
        `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    ]);
}

function header(
    db: BackupTestDb,
    tables: Array<{ name: string; rowCount: number; inbound: boolean }>,
    databaseVersion = db.verno
) {
    return {
        type: 'meta',
        format: WORKSPACE_BACKUP_FORMAT,
        version: WORKSPACE_BACKUP_VERSION,
        databaseName: db.name,
        databaseVersion,
        createdAt: new Date(0).toISOString(),
        tables,
    };
}

async function seed(db: BackupTestDb): Promise<void> {
    await db.open();
    await db.messages.put({ id: 'message-existing', value: 'keep-message' });
    await db.projects.put({ id: 'project-existing', value: 'keep-project' });
}

async function expectSeedRowsPreserved(db: BackupTestDb): Promise<void> {
    await expect(db.messages.toArray()).resolves.toEqual([
        { id: 'message-existing', value: 'keep-message' },
    ]);
    await expect(db.projects.toArray()).resolves.toEqual([
        { id: 'project-existing', value: 'keep-project' },
    ]);
}

afterEach(async () => {
    await Promise.all(
        databases.splice(0).map(async (db) => {
            db.close();
            await Dexie.delete(db.name);
        })
    );
});

describe('workspace backup export reliability', () => {
    // fake-indexeddb uses Node structuredClone, which understands Node Blob.
    beforeEach(() => {
        vi.stubGlobal('Blob', NodeBlob);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });
    it.each(['file', 'download'] as const)('rejects an original above the restore limit from the %s export and round-trips an original at the limit', async sink => {
        const db = new Or3DB(`backup-export-limit-${crypto.randomUUID()}`);
        databases.push(db);
        const oversized = createBlob([new Uint8Array(STATIC_FILE_CEILING + 1)]);
        const original = createBlob([new Uint8Array(STATIC_FILE_CEILING).fill(37)]);
        const oversizedHash = `sha256:${await computeHashHex(oversized, 'sha256')}`;
        const originalHash = `sha256:${await computeHashHex(original, 'sha256')}`;
        await db.open();
        await db.file_blobs.put({ hash: oversizedHash, blob: oversized });
        if (sink === 'file') await db.file_meta.put({
            hash: oversizedHash,
            name: 'large-original.pdf',
            kind: 'pdf',
            mime_type: 'application/pdf',
            size_bytes: oversized.size,
            ref_count: 1,
            created_at: 1,
            updated_at: 1,
            clock: 1,
            deleted: false,
        });
        const chunks: Uint8Array[] = [];
        const destination = {
            async write(chunk: Uint8Array) { chunks.push(chunk); },
            close: vi.fn(async () => {}),
            abort: vi.fn(async (_reason: unknown) => {}),
        };
        const exportToDestination = () => sink === 'file'
            ? streamWorkspaceExport({
                db,
                fileHandle: { createWritable: async () => destination } as unknown as FileSystemFileHandle,
            })
            : streamWorkspaceExportToWritable({
                db,
                writable: new WritableStream(destination).getWriter(),
            });

        const expectedIdentity = sink === 'file' ? 'large-original.pdf' : oversizedHash;
        await expect(exportToDestination()).rejects.toThrow(expectedIdentity);
        const reason = destination.abort.mock.calls[0]?.[0] as Error | undefined;
        expect(reason?.message).toContain('65,537 bytes');
        expect(destination.close).not.toHaveBeenCalled();
        expect(await createBlob(chunks).text()).not.toContain('{"type":"end"}');
        expect((await db.file_blobs.get(oversizedHash))?.blob.size).toBe(oversized.size);

        chunks.length = 0;
        await db.file_blobs.delete(oversizedHash);
        await db.file_meta.delete(oversizedHash);
        await db.file_blobs.put({ hash: originalHash, blob: original });
        await exportToDestination();
        expect(destination.close).toHaveBeenCalledOnce();
        await db.file_blobs.delete(originalHash);
        await importWorkspaceStream({
            db,
            file: createBlob(chunks),
            clearTables: true,
            overwriteValues: true,
        });
        const restored = await db.file_blobs.get(originalHash);
        expect(restored?.blob.size).toBe(STATIC_FILE_CEILING);
        await expect(computeHashHex(restored!.blob, 'sha256')).resolves.toBe(originalHash.slice('sha256:'.length));
    });
    it('splits a page of large documents into bounded records that restore together', async () => {
        const db = new Or3DB(`backup-large-docs-${crypto.randomUUID()}`);
        databases.push(db);
        await db.open();
        // A full page of 500 such documents would exceed the 128 Mi character reader limit.
        const content = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph',
            content: [{ type: 'text', text: 'x'.repeat(280 * 1024) }] }] });
        const posts = Array.from({ length: 5 }, (_, index) => ({
            id: `doc-${index}`, postType: 'doc', title: 'Draft', content,
            created_at: 1, updated_at: 1, deleted: false, clock: 1,
        }));
        await db.posts.bulkPut(posts);
        const chunks: Uint8Array[] = [];
        await streamWorkspaceExportToWritable({
            db,
            writable: new WritableStream<Uint8Array>({ write(chunk) { chunks.push(chunk); } }).getWriter(),
        });
        const file = createBlob(chunks);
        await db.posts.clear();
        await importWorkspaceStream({ db, file, clearTables: true, overwriteValues: true });
        expect(await db.posts.toArray()).toMatchObject(posts);
        const lines = (await file.text()).split('\n').filter(line => line.includes('"type":"rows","table":"posts"'));
        expect(lines.length).toBeGreaterThan(1);
        expect(lines.every(line => line.length <= 1024 * 1024)).toBe(true);
    });

    it.each(['sha256', 'md5', 'bare-md5'] as const)('aborts export when stored bytes disagree with the %s original', async algorithm => {
        const db = new Or3DB(`backup-damaged-original-${crypto.randomUUID()}`);
        databases.push(db);
        await db.open();
        const hex = await computeHashHex(createBlob(['original']), algorithm === 'sha256' ? 'sha256' : 'md5');
        const hash = algorithm === 'bare-md5' ? hex : `${algorithm}:${hex}`;
        // Both snapshot reads see identical data, but restore would reject it.
        await db.file_blobs.put({ hash, blob: createBlob(['damaged!']) });
        const chunks: Uint8Array[] = [];
        const abort = vi.fn();
        const close = vi.fn();
        await expect(streamWorkspaceExportToWritable({
            db,
            writable: new WritableStream<Uint8Array>({
                write(chunk) { chunks.push(chunk); }, abort, close,
            }).getWriter(),
        })).rejects.toThrow(hash);
        expect(abort).toHaveBeenCalledOnce();
        expect(close).not.toHaveBeenCalled();
        expect(await createBlob(chunks).text()).not.toContain('{"type":"end"}');
        expect(await (await db.file_blobs.get(hash))!.blob.text()).toBe('damaged!');
    });

    it.each(['sha256', 'md5', 'bare-md5'] as const)('verifies %s original bytes and rolls back a corrupted replacement', async algorithm => {
        const db = new Or3DB(`backup-checksum-${crypto.randomUUID()}`);
        databases.push(db);
        await db.open();
        const original = createBlob(['original bytes'], { type: 'text/plain' });
        const hex = await computeHashHex(original, algorithm === 'sha256' ? 'sha256' : 'md5');
        const hash = algorithm === 'bare-md5' ? hex : `${algorithm}:${hex}`;
        await db.file_blobs.put({ hash, blob: original });
        const chunks: Uint8Array[] = [];
        await streamWorkspaceExportToWritable({ db, writable: new WritableStream<Uint8Array>({ write(chunk) { chunks.push(chunk); } }).getWriter() });
        const lines = (await createBlob(chunks).text()).trim().split('\n').map(line => JSON.parse(line));
        // Valid base64 and unchanged record counts are insufficient to establish
        // the identity of an immutable original after archive corruption.
        const blobs = lines.find(line => line.type === 'rows' && line.table === 'file_blobs');
        blobs.rows[0].blob.data = btoa('corrupt bytes!');
        await expect(importWorkspaceStream({ db, file: backupBlob(lines), clearTables: true, overwriteValues: true })).rejects.toThrow(/hash|checksum/i);
        expect(await (await db.file_blobs.get(hash))!.blob.text()).toBe('original bytes');
        // Supported historical identities continue to round-trip unchanged.
        await importWorkspaceStream({ db, file: createBlob(chunks), clearTables: true, overwriteValues: true });
        expect(await (await db.file_blobs.get(hash))!.blob.text()).toBe('original bytes');
    });
    it('invalidates birth proof atomically when importing unclassified history, even an imported proof row', async () => {
        const db = new Or3DB(`import-proof-${crypto.randomUUID()}`); databases.push(db); await db.open();
        expect(await db.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: true });
        const file = backupBlob([
            header(db as any, [{ name: 'sync_state', rowCount: 1, inbound: true }]),
            { type: 'table-start', table: 'sync_state' },
            { type: 'rows', table: 'sync_state', rows: [{ id: 'sync_history', historyIncarnation: null, phase: 'unbound', firstBindEligible: true, cursor: 0, deviceId: '', lastSyncAt: 0 }] },
            { type: 'table-end', table: 'sync_state' }, { type: 'end' },
        ]);
        await importWorkspaceStream({ db, file, clearTables: false, overwriteValues: true });
        expect(await db.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: false });
    });

    it('restores chat, project, document, and file data into a fresh database', async () => {
        const name = `workspace-backup-snapshot-${crypto.randomUUID()}`;
        const db = new Or3DB(name);
        databases.push(db);
        await db.open();
        const hash = 'sha256:' + await computeHashHex(createBlob(['Before']), 'sha256');
        const stamp = { created_at: 1, updated_at: 1, clock: 1, deleted: false };
        await db.projects.put({ ...stamp, id: 'project', name: 'Before', data: {} });
        await db.threads.put({
            ...stamp,
            id: 'thread',
            project_id: 'project',
            title: 'Chat',
            status: 'ready',
            pinned: false,
            forked: false,
        });
        await db.messages.put({
            ...stamp,
            id: 'message',
            thread_id: 'thread',
            role: 'user',
            index: 0,
            order_key: '1:message',
            data: { content: 'Before' },
        });
        await db.posts.put({
            ...stamp,
            id: 'document',
            title: 'Document',
            postType: 'doc',
            content: 'Before',
            meta: null,
        });
        await db.file_meta.put({
            ...stamp,
            hash,
            name: 'file.txt',
            kind: 'file',
            mime_type: 'text/plain',
            size_bytes: 6,
            ref_count: 1,
        });
        await db.file_blobs.put({
            hash,
            blob: createBlob(['Before'], { type: 'text/plain' }),
        });
        const expected = new Map(
            await Promise.all(
                db.tables
                    .filter((t) => t.name !== 'file_blobs')
                    .map(async (t) => [t.name, await t.toArray()] as const)
            )
        );
        const chunks: Uint8Array[] = [];
        await streamWorkspaceExportToWritable({
            db,
            chunkSize: 1,
            writable: new WritableStream<Uint8Array>({
                write(chunk) {
                    chunks.push(chunk);
                },
            }).getWriter(),
        });
        db.close();
        await Dexie.delete(name);
        const restored = new Or3DB(name);
        databases.push(restored);
        await restored.open();
        await importWorkspaceStream({
            db: restored,
            file: createBlob(chunks),
            clearTables: true,
            overwriteValues: true,
        });
        for (const [table, rows] of expected)
            expect(await restored.table(table).toArray()).toEqual(logicalStoreName(table) === 'sync_state'
                ? rows.map(row => ({ ...row, firstBindEligible: false })) : rows);
        const blob = await restored.file_blobs.get(hash);
        expect(await blob?.blob.text()).toBe('Before');
        expect(blob?.blob.type).toBe('text/plain');
    });

    it.each(['insert', 'delete', 'content', 'blob'] as const)(
        'rejects a changed %s snapshot while allowing writes during a slow download',
        async (change) => {
            const name = `workspace-backup-concurrent-${crypto.randomUUID()}`;
            const db = new Or3DB(name);
            const concurrent = new Or3DB(name);
            databases.push(db, concurrent);
            await Promise.all([db.open(), concurrent.open()]);
            await db.projects.put({
                id: 'project',
                name: 'Before',
                data: {},
                created_at: 1,
                updated_at: 1,
                clock: 1,
                deleted: false,
            });
            await db.file_blobs.put({ hash: 'file', blob: createBlob(['Before']) });
            let aborted = false;
            let sawEnd = false;
            let changed = false;
            let lastPortableTable: string | undefined;
            const chunks: Uint8Array[] = [];
            await expect(
                streamWorkspaceExportToWritable({
                    db,
                    writable: new WritableStream<Uint8Array>({
                        async write(chunk) {
                            chunks.push(chunk);
                            const line = JSON.parse(new TextDecoder().decode(chunk));
                            if (line.type === 'meta') lastPortableTable = line.tables.at(-1)?.name;
                            if (line.type === 'end') sawEnd = true;
                            if (
                                line.type === 'table-end' &&
                                line.table === lastPortableTable
                            ) {
                                await new Promise((resolve) => setTimeout(resolve, 20));
                                // A sink awaiting a committed writer deadlocks if the
                                // exporter holds a read lock during destination I/O.
                                await Dexie.ignoreTransaction(() =>
                                    concurrent.transaction('rw', concurrent.tables, async () => {
                                        if (change === 'insert')
                                            await concurrent.projects.add({
                                                id: 'later',
                                                name: 'After',
                                                data: {},
                                                created_at: 1,
                                                updated_at: 1,
                                                clock: 1,
                                                deleted: false,
                                            });
                                        if (change === 'delete')
                                            await concurrent.projects.delete('project');
                                        if (change === 'content')
                                            await concurrent.projects.update('project', {
                                                name: 'After',
                                            });
                                        if (change === 'blob')
                                            await concurrent.file_blobs.put({
                                                hash: 'file',
                                                blob: createBlob(['After!']),
                                            });
                                        changed = true;
                                    })
                                );
                            }
                        },
                        abort() {
                            aborted = true;
                            throw new Error('This destination cannot retract emitted bytes');
                        },
                    }).getWriter(),
                })
            ).rejects.toThrow('Workspace changed during export');
            expect(changed).toBe(true);
            expect(aborted).toBe(true);
            expect(sawEnd).toBe(false);
            const current = await concurrent.projects.toArray();
            await expect(
                importWorkspaceStream({
                    db,
                    file: createBlob(chunks),
                    clearTables: true,
                    overwriteValues: true,
                })
            ).rejects.toThrow('terminal marker');
            expect(await concurrent.projects.toArray()).toEqual(current);
        },
        1000
    );

    it.each(['file', 'download'] as const)(
        'reports %s finalization failure instead of export success',
        async (sink) => {
            const db = createDb();
            await seed(db);
            const failure = new Error('Destination could not commit the backup');
            const operation =
                sink === 'file'
                    ? streamWorkspaceExport({
                          db: db as never,
                          fileHandle: {
                              createWritable: async () => ({
                                  write: async () => {},
                                  close: async () => {
                                      throw failure;
                                  },
                              }),
                          } as unknown as FileSystemFileHandle,
                      })
                    : streamWorkspaceExportToWritable({
                          db: db as never,
                          writable: new WritableStream<Uint8Array>({
                              write() {},
                              close() {
                                  throw failure;
                              },
                          }).getWriter(),
                      });
            await expect(operation).rejects.toBe(failure);
        }
    );

    it.each([
        new Error('Destination write failed'),
        new DOMException('Export cancelled', 'AbortError'),
    ])(
        'aborts a failed file export without committing a partial backup: $message',
        async (failure) => {
            const db = createDb();
            await seed(db);
            let closed = false;
            let aborted: unknown;
            await expect(
                streamWorkspaceExport({
                    db: db as never,
                    fileHandle: {
                        createWritable: async () => ({
                            write: async () => {
                                throw failure;
                            },
                            close: async () => {
                                closed = true;
                            },
                            abort: async (reason: unknown) => {
                                aborted = reason;
                            },
                        }),
                    } as unknown as FileSystemFileHandle,
                })
            ).rejects.toBe(failure);
            expect(closed).toBe(false);
            expect(aborted).toBe(failure);
        }
    );

    it.each([1, 2])(
        'aborts and releases database locks when blob read %i is cancelled',
        async (cancelledRead) => {
            const db = new Or3DB(`workspace-backup-read-${crypto.randomUUID()}`);
            databases.push(db);
            await db.open();
            await db.file_blobs.put({ hash: 'file', blob: createBlob(['contents']) });
            const failure = new DOMException('Export cancelled', 'AbortError');
            let reads = 0;
            let aborted: unknown;
            let closed = false;
            const original = NodeBlob.prototype.arrayBuffer;
            const read = vi
                .spyOn(NodeBlob.prototype, 'arrayBuffer')
                .mockImplementation(function (this: NodeBlob) {
                    if (++reads === cancelledRead) return Promise.reject(failure);
                    return original.call(this);
                });
            try {
                await expect(
                    streamWorkspaceExport({
                        db,
                        fileHandle: {
                            createWritable: async () => ({
                                write: async () => {},
                                close: async () => {
                                    closed = true;
                                },
                                abort: async (reason: unknown) => {
                                    aborted = reason;
                                },
                            }),
                        } as unknown as FileSystemFileHandle,
                    })
                ).rejects.toMatchObject({ name: 'AbortError' });
                expect(aborted).toMatchObject({ name: 'AbortError' });
                expect(closed).toBe(false);
                await db.projects.put({
                    id: 'after-cancel',
                    name: 'Writable',
                    data: {},
                    created_at: 1,
                    updated_at: 1,
                    clock: 1,
                    deleted: false,
                });
                expect(await db.projects.count()).toBe(1);
            } finally {
                read.mockRestore();
            }
        }
    );
});

describe('workspace backup replace safety', () => {
    it('uses one owner for counts and rows and protects foreign rows during restore', async () => {
        const db = new Or3DB(`owners-${crypto.randomUUID()}`);
        databases.push(db);
        await db.open();
        const session = vi.spyOn(localSession, 'getLocalWorkspaceSession').mockReturnValue({
            authenticated: true, user: { id: 'A' },
        } as ReturnType<typeof localSession.getLocalWorkspaceSession>);
        try {
            for (const owner of ['A', 'B']) {
                const draft = { id: owner, account_key: owner, tab_id: 'tab', updated_at: 1,
                    draft: { version: 1, text: 'private-' + owner, updatedAt: 1, attachments: [], largeTextBlocks: [] } };
                await db.table('workspace_tab_drafts').put(draft);
                await db.table('workspace_draft_versions').put({ ...draft, writer_id: 'writer', sequence: 1, kind: 'version' });
                await db.table('notifications').put({ id: owner, user_id: owner, type: 'info', title: 'private-' + owner,
                    clock: 1, created_at: 1, updated_at: 1 });
            }
            const chunks: Uint8Array[] = [];
            await streamWorkspaceExportToWritable({ db, chunkSize: 1, writable: new WritableStream<Uint8Array>({
                write(chunk) { chunks.push(chunk); },
            }).getWriter() });
            expect(session).toHaveBeenCalledTimes(1);
            const text = await createBlob(chunks).text();
            expect(text).not.toContain('private-B');
            const lines = text.trim().split('\n').map(line => JSON.parse(line));
            for (const name of ['notifications', 'workspace_tab_drafts', 'workspace_draft_versions']) {
                expect(lines[0].tables.find((table: { name: string }) => table.name === name).rowCount).toBe(1);
                const rows = lines.find(line => line.type === 'rows' && line.table === name).rows;
                expect(rows).toMatchObject([{ id: 'A' }]);
                await db.table(name).delete('A');
            }
            const notifications = lines.find(line => line.type === 'rows' && line.table === 'notifications').rows;
            notifications.push({ ...notifications[0], id: 'B', user_id: 'B', title: 'foreign' });
            lines[0].tables.find((table: { name: string }) => table.name === 'notifications').rowCount++;
            await importWorkspaceStream({ db, file: backupBlob(lines), clearTables: true, overwriteValues: true });
            for (const name of ['notifications', 'workspace_tab_drafts', 'workspace_draft_versions']) {
                expect(await db.table(name).toCollection().primaryKeys()).toEqual(['A', 'B']);
            }
            notifications[1].user_id = 'A';
            await expect(importWorkspaceStream({ db, file: backupBlob(lines), clearTables: true, overwriteValues: true }))
                .rejects.toThrow(/protected local record/);
            expect(await db.notifications.get('B')).toMatchObject({ title: 'private-B' });
        } finally { session.mockRestore(); }
    });

    it('omits secrets and volatile stores and safely imports older manifests under HookBridge', async () => {
        const db = new Or3DB(`portable-${crypto.randomUUID()}`);
        databases.push(db);
        await db.open();
        const row = { id: 'setting', name: 'setting', value: 'portable', clock: 1, created_at: 1, updated_at: 1, deleted: false };
        const secrets = ['openrouter_api_key', 'openai_api_key', 'workspace.manager.cache', 'MODELS_CATALOG', 'plugin.secret'];
        const blocklist = vi.spyOn(bridge, 'getLocalOnlyKvNames').mockReturnValue(new Set(secrets));
        await db.kv.bulkPut([row, ...secrets.map(name => ({ ...row, id: 'kv:' + name, name, value: 'device-secret' }))]);
        const chunks: Uint8Array[] = [];
        await streamWorkspaceExportToWritable({ db, chunkSize: 1, writable: new WritableStream<Uint8Array>({
            write(chunk) { chunks.push(chunk); },
        }).getWriter() });
        const text = await createBlob(chunks).text();
        expect(text).not.toMatch(/device-secret|api_key|manager.cache|MODELS_CATALOG|sync_state|pending_ops|tombstones|sync_runs|snapshot_staging|sync_quarantine|file_transfers|chat_request_recoveries/);
        const lines = text.trim().split('\n').map(line => JSON.parse(line));
        const kv = lines[0].tables.find((table: { name: string }) => table.name === 'kv');
        expect(kv.rowCount).toBe(1);
        getHookBridge(db).start();
        try {
            await importWorkspaceStream({ db, file: createBlob(chunks), clearTables: true, overwriteValues: true });
            kv.rowCount += 2;
            lines.find(line => line.type === 'rows' && line.table === 'kv').rows.push({
                ...row, id: 'kv:openai_api_key', name: 'openai_api_key', value: 'foreign',
            }, { ...row, id: 'kv:plugin.secret', name: 'plugin.secret', value: 'foreign',
            });
            lines[0].tables.push({ name: 'pending_ops', rowCount: 1, inbound: true });
            lines.splice(-1, 0, { type: 'table-start', table: 'pending_ops' },
                { type: 'rows', table: 'pending_ops', rows: [{ id: 'foreign' }] }, { type: 'table-end', table: 'pending_ops' });
            await importWorkspaceStream({ db, file: backupBlob(lines), clearTables: false, overwriteValues: true });
            expect((await db.kv.get('kv:plugin.secret'))?.value).toBe('device-secret');
            expect((await db.kv.get('kv:openai_api_key'))?.value).toBe('device-secret');
            expect(await db.pending_ops.count()).toBe(0);
            lines.find(line => line.type === 'rows' && line.table === 'kv').rows[0].name = 42;
            await expect(importWorkspaceStream({ db, file: backupBlob(lines), clearTables: true, overwriteValues: true })).rejects.toThrow(/Invalid row/);
            expect(await db.kv.get('setting')).toMatchObject(row);
        } finally { blocklist.mockRestore(); cleanupHookBridge(db.name); }
    });

    it('restores UTF-8 and CRLF split across reads, including an unterminated final record', async () => {
        const db = createDb();
        await db.open();
        const row = { id: 'split', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: '🌲' };
        const lines = [
            header(db, [{ name: 'messages', rowCount: 1, inbound: true }]),
            { type: 'table-start', table: 'messages' },
            { type: 'rows', table: 'messages', rows: [row] },
            { type: 'table-end', table: 'messages' },
            { type: 'end' },
        ];
        const bytes = new TextEncoder().encode(lines.map(line => JSON.stringify(line)).join('\r\n'));
        const file = createBlob([bytes]);
        const chunks = [bytes.indexOf(13) + 1, bytes.indexOf(0xf0) + 2, bytes.length - 2];
        vi.spyOn(file, 'stream').mockImplementation(() => new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                let start = 0;
                for (const end of [...chunks, bytes.length]) {
                    controller.enqueue(bytes.subarray(start, end));
                    start = end;
                }
                controller.close();
            },
        }));

        await importWorkspaceStream({ db: db as unknown as Or3DB, file, clearTables: false, overwriteValues: false });
        await expect(db.messages.get(row.id)).resolves.toEqual(row);
    });

    it.each([false, true])('rejects duplicate source IDs across batches=%s and restores every cleared table', async (split) => {
        const db = createDb();
        await seed(db);
        const rows = [{ id: 'duplicate', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'first' }, { id: 'duplicate', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'second' }];
        const file = backupBlob([
            header(db, [{ name: 'messages', rowCount: 2, inbound: true }, { name: 'projects', rowCount: 0, inbound: true }]),
            { type: 'table-start', table: 'messages' },
            ...(split ? rows.map(row => ({ type: 'rows', table: 'messages', rows: [row] })) : [{ type: 'rows', table: 'messages', rows }]),
            { type: 'table-end', table: 'messages' },
            { type: 'table-start', table: 'projects' }, { type: 'table-end', table: 'projects' }, { type: 'end' },
        ]);
        await expect(importWorkspaceStream({ db: db as unknown as Or3DB, file, clearTables: true, overwriteValues: true })).rejects.toThrow(/duplicate.*key/i);
        await expectSeedRowsPreserved(db);
    });

    it('rejects duplicate blob hashes with the actual workspace schema without losing existing rows', async () => {
        const db = new Or3DB(`duplicate-blobs-${crypto.randomUUID()}`);
        databases.push(db); await db.open();
        await db.kv.put({ id: 'sentinel', name: 'Synthetic sentinel', value: 'keep', deleted: false, clock: 1, created_at: 1, updated_at: 1 });
        const lines: unknown[] = [{ type: 'meta', format: WORKSPACE_BACKUP_FORMAT, version: WORKSPACE_BACKUP_VERSION,
            databaseName: db.name, databaseVersion: db.verno, createdAt: new Date(0).toISOString(),
            tables: db.tables.map(t => ({ name: logicalStoreName(t.name), rowCount: logicalStoreName(t.name) === 'file_blobs' ? 2 : 0, inbound: true })) }];
        for (const table of db.tables) {
            lines.push({ type: 'table-start', table: logicalStoreName(table.name) });
            if (logicalStoreName(table.name) === 'file_blobs') for (let i = 0; i < 2; i++) lines.push({ type: 'rows', table: logicalStoreName(table.name),
                rows: [{ hash: 'duplicate-hash', blob: { data: 'QQ==', type: 'text/plain' } }] });
            lines.push({ type: 'table-end', table: logicalStoreName(table.name) });
        }
        lines.push({ type: 'end' });
        await expect(importWorkspaceStream({ db, file: backupBlob(lines), clearTables: true, overwriteValues: true })).rejects.toThrow(/duplicate.*key/i);
        expect(await db.kv.get('sentinel')).toMatchObject({ value: 'keep' });
        expect(await db.file_blobs.count()).toBe(0);
    });
    it('rejects an empty table manifest without clearing existing rows', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(db, []),
            { type: 'end' },
        ]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow(/include every database table/i);

        await expectSeedRowsPreserved(db);
    });

    it('rejects a subset table manifest without clearing omitted tables', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(db, [
                { name: 'messages', rowCount: 0, inbound: true },
            ]),
            { type: 'table-start', table: 'messages' },
            { type: 'table-end', table: 'messages' },
            { type: 'end' },
        ]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow(/include every database table/i);

        await expectSeedRowsPreserved(db);
    });

    it('rolls back cleared tables when a complete replace stream is truncated', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(db, [
                { name: 'messages', rowCount: 1, inbound: true },
                { name: 'projects', rowCount: 1, inbound: true },
            ]),
            { type: 'table-start', table: 'messages' },
            {
                type: 'rows',
                table: 'messages',
                rows: [{ id: 'message-imported', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'do-not-keep' }],
            },
            { type: 'table-end', table: 'messages' },
        ]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow(/truncated|terminal marker/i);

        await expectSeedRowsPreserved(db);
    });

    it('rejects a newer database version before clearing existing rows', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(
                db,
                [
                    { name: 'messages', rowCount: 0, inbound: true },
                    { name: 'projects', rowCount: 0, inbound: true },
                ],
                db.verno + 1
            ),
            { type: 'end' },
        ]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow(/newer app version/i);

        await expectSeedRowsPreserved(db);
    });

    it('restores an older compatible backup version', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(
                db,
                [
                    { name: 'messages', rowCount: 1, inbound: true },
                    { name: 'projects', rowCount: 1, inbound: true },
                ],
                0
            ),
            { type: 'table-start', table: 'messages' },
            {
                type: 'rows',
                table: 'messages',
                rows: [{ id: 'message-restored', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'older-backup' }],
            },
            { type: 'table-end', table: 'messages' },
            { type: 'table-start', table: 'projects' },
            {
                type: 'rows',
                table: 'projects',
                rows: [{ id: 'project-restored', name: 'Restored', data: {}, clock: 1, created_at: 1, updated_at: 1, value: 'older-backup' }],
            },
            { type: 'table-end', table: 'projects' },
            { type: 'end' },
        ]);

        await importWorkspaceStream({
            db: db as any,
            file,
            clearTables: true,
            overwriteValues: true,
        });

        await expect(db.messages.toArray()).resolves.toEqual([
            { id: 'message-restored', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'older-backup' },
        ]);
        await expect(db.projects.toArray()).resolves.toEqual([
            { id: 'project-restored', name: 'Restored', data: {}, clock: 1, created_at: 1, updated_at: 1, value: 'older-backup' },
        ]);
    });

    it.each([
        {
            name: 'malformed JSON after a table begins',
            suffix: ['{"type":"rows","table":"messages","rows":['],
        },
        {
            name: 'an unsupported record type',
            suffix: [
                JSON.stringify({
                    type: 'script',
                    table: 'messages',
                    rows: [],
                }),
            ],
        },
    ])('rolls back replace mode for $name', async ({ suffix }) => {
        const db = createDb();
        await seed(db);
        const prefix = [
            header(db, [
                { name: 'messages', rowCount: 0, inbound: true },
                { name: 'projects', rowCount: 0, inbound: true },
            ]),
            { type: 'table-start', table: 'messages' },
        ].map((line) => JSON.stringify(line));
        const file = createBlob([`${[...prefix, ...suffix].join('\n')}\n`]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow();

        await expectSeedRowsPreserved(db);
    });

    it('rejects records appended after the terminal marker and rolls back', async () => {
        const db = createDb();
        await seed(db);
        const file = backupBlob([
            header(db, [
                { name: 'messages', rowCount: 0, inbound: true },
                { name: 'projects', rowCount: 0, inbound: true },
            ]),
            { type: 'table-start', table: 'messages' },
            { type: 'table-end', table: 'messages' },
            { type: 'table-start', table: 'projects' },
            { type: 'table-end', table: 'projects' },
            { type: 'end' },
            {
                type: 'rows',
                table: 'messages',
                rows: [{ id: 'smuggled', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, value: 'ignored-before-fix' }],
            },
        ]);

        await expect(
            importWorkspaceStream({
                db: db as any,
                file,
                clearTables: true,
                overwriteValues: true,
            })
        ).rejects.toThrow(/after terminal marker|trailing/i);

        await expectSeedRowsPreserved(db);
    });
});
