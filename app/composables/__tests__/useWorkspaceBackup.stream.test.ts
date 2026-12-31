import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { watch } from 'vue';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine, type TypedHookEngine } from '~/core/hooks/typed-hooks';

const backupContext = vi.hoisted(() => ({
    db: null as Dexie | null,
    workspaceGeneration: 0,
    cloud: false,
    session: null as { authenticated: boolean; user: { id: string }; workspace: { id: string } } | null,
    doAction: vi.fn<(name: string, ...args: unknown[]) => Promise<void>>(),
    hooks: null as TypedHookEngine | null,
}));
const importDatabases: Dexie[] = [];

vi.mock('~/core/storage/file-policy', () => ({
    isCloudWorkspaceBackupEnabled: () => backupContext.cloud,
}));
// Exercise both physical table names without allocating a 50 MiB archive.
vi.mock('~~/shared/storage/file-policy', async load => ({
    ...(await load<Record<string, unknown>>()), STATIC_FILE_CEILING: 8,
}));
vi.mock('~/core/cloud/access', () => ({ hasCloudAccess: () => true }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    getCachedSessionContext: () => backupContext.session,
    useSessionContext: () => ({ refresh: vi.fn() }),
}));

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

function within<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Completion observer held backup ownership')), 1500);
    })]).finally(() => clearTimeout(timer));
}

async function importFixture(format: 'stream' | 'dexie', conflict = false) {
    const db = new Dexie(`backup-import-${crypto.randomUUID()}`);
    db.version(1).stores({ messages: 'id', sync_state: 'id' });
    importDatabases.push(db);
    await db.table('messages').put({ id: 'existing', text: 'Keep this message' });
    await db.table('sync_state').put({ id: 'sync_history', firstBindEligible: true });
    backupContext.db = db;
    const rows = [{ id: conflict ? 'existing' : 'imported', text: 'Backup message', role: 'user', thread_id: 'thread', index: 0, clock: 1, created_at: 1, updated_at: 1 }];
    const data = format === 'stream'
        ? [
            { type: 'meta', format: 'or3-backup-stream', version: 1, databaseName: db.name,
                databaseVersion: 1, createdAt: '2026-01-01T00:00:00.000Z',
                tables: [{ name: 'messages', rowCount: 1, inbound: true }] },
            { type: 'table-start', table: 'messages' },
            { type: 'rows', table: 'messages', rows },
            { type: 'table-end', table: 'messages' },
            { type: 'end' },
        ].map(line => JSON.stringify(line)).join('\n') + '\n'
        : JSON.stringify({ formatName: 'dexie', formatVersion: 1, data: {
            databaseName: db.name, databaseVersion: 1,
            tables: [{ name: 'messages', schema: 'id', rowCount: 1 }],
            data: [{ tableName: 'messages', inbound: true, rows }],
        } });
    return { db, file: new NodeBlob([data]) as unknown as Blob };
}

const writer = {
    write: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    releaseLock: vi.fn(() => Promise.resolve()),
} as any;

const createWriteStream = vi.fn(() => ({
    getWriter: () => writer,
}));

vi.mock('streamsaver', () => ({
    default: {
        createWriteStream,
        mitm: '',
        supported: true,
        WritableStream: class {},
        TransformStream: class {},
    },
}));

const streamWorkspaceExportToWritable = vi.fn(
    async ({ writable, onProgress }: any) => {
        await writable.write(new Uint8Array([1]));
        await writable.close();
        onProgress?.({
            totalTables: 1,
            totalRows: 1,
            completedTables: 1,
            completedRows: 1,
        });
    }
);

vi.mock('~/utils/workspace-backup-stream', async () => {
    const actual = await vi.importActual<any>(
        '~/utils/workspace-backup-stream'
    );
    return {
        ...actual,
        streamWorkspaceExportToWritable,
    };
});

vi.mock('~/db/client', async importOriginal => {
    const mockDb = { name: 'test-workspace', verno: 1 } as any;
    return {
        ...(await importOriginal<typeof import('~/db/client')>()),
        db: mockDb,
        getDb: () => backupContext.db ?? mockDb,
        getWorkspaceGeneration: () => backupContext.workspaceGeneration,
    };
});

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => backupContext.hooks,
}));

const mockError = () => {
    const error = new Error('mock') as any;
    error.code = 'ERR_INTERNAL';
    error.severity = 'error';
    error.timestamp = Date.now();
    return error;
};

vi.mock('~/utils/errors', () => ({
    err: vi.fn(() => mockError()),
    asAppError: vi.fn((e: any) => e),
    reportError: vi.fn(),
}));

describe('useWorkspaceBackup stream export', () => {
    // A restore must preserve existing records unless replacement or conflict
    // overwrite is explicitly selected by the user.
    it('starts an import without clearing or overwriting existing records', async () => {
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        expect(backup.state.importMode.value).toBe('append');
        expect(backup.state.overwriteValues.value).toBe(false);
    });
    it.each(['replace', 'overwrite'] as const)('does not carry %s consent over to a different archive', async mode => {
        const { db, file } = await importFixture('stream', mode === 'overwrite');
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const earlier = new NodeBlob([(await file.text()).replace('Backup message', 'First archive')]);
        await backup.peekBackup(earlier as unknown as Blob);
        expect(backup.state.currentStep.value).toBe('confirm');
        if (mode === 'replace') backup.state.importMode.value = 'replace';
        else backup.state.overwriteValues.value = true;

        await backup.peekBackup(file);
        expect(backup.state.currentStep.value).toBe('confirm');
        await backup.importWorkspace(file);
        expect(await db.table('messages').get('existing')).toEqual({ id: 'existing', text: 'Keep this message' });
        expect(backup.state.currentStep.value).toBe(mode === 'overwrite' ? 'error' : 'done');
        expect(backup.state.importMode.value).toBe('append');
        expect(backup.state.overwriteValues.value).toBe(false);
        if (mode === 'replace') expect(await db.table('messages').get('imported')).toMatchObject({ text: 'Backup message' });
    });
    it('resets destructive options when the backup is cleared', async () => {
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        backup.state.overwriteValues.value = true;
        backup.reset();
        expect(backup.state.importMode.value).toBe('append');
        expect(backup.state.overwriteValues.value).toBe(false);
    });
    it('discards validated metadata when a replacement file is invalid', async () => {
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const header = {
            type: 'meta', format: 'or3-backup-stream', version: 1,
            databaseName: 'test-workspace', databaseVersion: 1,
            createdAt: '2026-01-01T00:00:00.000Z', tables: [],
        };
        const valid = new NodeBlob([JSON.stringify(header), '\n']) as unknown as Blob;
        const invalid = new NodeBlob(['not a backup']) as unknown as Blob;

        await backup.peekBackup(valid);
        expect(backup.state.currentStep.value).toBe('confirm');
        expect(backup.state.backupMeta.value?.databaseName).toBe('test-workspace');
        await backup.peekBackup(invalid);
        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.backupMeta.value).toBeNull();
        expect(backup.state.backupFormat.value).toBeNull();
    });
    it('ignores an older validation that finishes after a newer selection', async () => {
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const header = { type: 'meta', format: 'or3-backup-stream', version: 1,
            databaseName: 'test-workspace', databaseVersion: 1,
            createdAt: '2026-01-01T00:00:00.000Z', tables: [] };
        const valid = new NodeBlob([JSON.stringify(header), '\n']);
        const slice = valid.slice.bind(valid);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let first = true;
        Object.defineProperty(valid, 'slice', { value: (...args: Parameters<typeof slice>) => {
            const part = slice(...args);
            if (!first) return part;
            first = false;
            return { text: async () => { await gate; return part.text(); } };
        } });
        const earlier = backup.peekBackup(valid as unknown as Blob);
        await backup.peekBackup(new NodeBlob(['not a backup']) as unknown as Blob);
        release();
        await earlier;
        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.backupMeta.value).toBeNull();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        backupContext.db = null;
        backupContext.workspaceGeneration = 0;
        backupContext.cloud = false;
        backupContext.session = null;
        backupContext.doAction.mockReset();
        backupContext.hooks = createTypedHookEngine(createHookEngine());
        backupContext.doAction.mockImplementation((name, ...args) => backupContext.hooks!._engine.doAction(name, ...args));
        backupContext.hooks.doAction = backupContext.doAction;
        vi.stubGlobal('Blob', NodeBlob);
        // The legacy dependency uses FileReader; Node Blob gives both formats
        // the same real bytes in jsdom and fake-indexeddb.
        vi.stubGlobal('FileReader', class {
            onload?: (event: { target: { result: ArrayBuffer } }) => void;
            readAsArrayBuffer(blob: NodeBlob) {
                void blob.arrayBuffer().then(result => this.onload?.({ target: { result } }));
            }
        });

        Object.defineProperty(window, 'showSaveFilePicker', {
            value: undefined,
            configurable: true,
        });

        Object.defineProperty(window, 'WritableStream', {
            value: class {},
            configurable: true,
        });

        Object.defineProperty(navigator, 'serviceWorker', {
            value: {},
            enumerable: true,
            configurable: true,
        });
    });

    afterEach(async () => {
        await Promise.all(importDatabases.splice(0).map(db => db.delete()));
        vi.unstubAllGlobals();
        delete (window as any).showSaveFilePicker;
        delete (window as any).WritableStream;
        delete (navigator as any).serviceWorker;
    });

    // Failure inventory: a delayed file read or before-hook can allow the
    // selected mode, conflict policy, account, or workspace to change. Exercise
    // both actual importers and assert persisted rows, not importer call shapes.
    it.each(['stream', 'dexie'] as const)('keeps the chosen append mode during %s preparation', async format => {
        const { db, file } = await importFixture(format);
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const entered = deferred();
        const release = deferred();
        backupContext.hooks!.addAction('workspace.backup.import:action:before', async () => {
            entered.resolve();
            await release.promise;
        });

        const importing = backup.importWorkspace(file);
        await entered.promise;
        backup.state.importMode.value = 'replace';
        release.resolve();
        await importing;

        expect(backup.state.currentStep.value).toBe('done');
        expect(await db.table('sync_state').get('sync_history')).toMatchObject({ firstBindEligible: false });
        expect(await db.table('messages').toArray()).toEqual([
            { id: 'existing', text: 'Keep this message' },
            { id: 'imported', text: 'Backup message', role: 'user', thread_id: 'thread', index: 0, clock: 1, created_at: 1, updated_at: 1 },
        ]);
    });

    it.each(['stream', 'dexie'] as const)('keeps conflict overwrite off during %s preparation', async format => {
        const { db, file } = await importFixture(format, true);
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backupContext.doAction.mockImplementation(async name => {
            if (name === 'workspace.backup.import:action:before') backup.state.overwriteValues.value = true;
        });

        await backup.importWorkspace(file);

        expect(backup.state.currentStep.value).toBe('error');
        expect(await db.table('sync_state').get('sync_history')).toMatchObject({ firstBindEligible: true });
        expect(await db.table('messages').toArray()).toEqual([
            { id: 'existing', text: 'Keep this message' },
        ]);
    });

    it.each([
        ['stream', 'account'], ['stream', 'workspace'],
        ['dexie', 'account'], ['dexie', 'workspace'],
    ] as const)('refuses %s restore after the %s changes during preparation', async (format, identity) => {
        const { db, file } = await importFixture(format);
        backupContext.session = { authenticated: true, user: { id: 'original-user' }, workspace: { id: 'original-workspace' } };
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        backupContext.doAction.mockImplementation(async name => {
            if (name !== 'workspace.backup.import:action:before') return;
            if (identity === 'account') backupContext.session!.user.id = 'other-user';
            else backupContext.session!.workspace.id = 'other-workspace';
        });

        await backup.importWorkspace(file);

        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.error.value?.message).toMatch(/account or workspace changed/i);
        expect(await db.table('messages').toArray()).toEqual([
            { id: 'existing', text: 'Keep this message' },
        ]);
    });

    it('releases the export after repeated native aborts during verification', async () => {
        const { db } = await importFixture('stream');
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const lines: string[] = [];
        const sink = {
            write: async (bytes: Uint8Array) => {
                lines.push(JSON.parse(new TextDecoder().decode(bytes)).type);
            },
            close: vi.fn(),
            abort: vi.fn().mockRejectedValue(new Error('Cleanup failed')),
        };
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            value: async () => ({ createWritable: async () => sink }),
        });
        const waitFor = Dexie.waitFor.bind(Dexie);
        let armed = false;
        const wait = vi.spyOn(Dexie, 'waitFor').mockImplementation((input, timeout) => {
            const pending = waitFor(input, timeout);
            const tx = Dexie.currentTransaction;
            if (armed && tx?.db === db) {
                armed = false;
                // Abort after Dexie starts keeping the verification read alive.
                queueMicrotask(() => tx.idbtrans.abort());
            }
            return pending;
        });
        try {
            for (const interrupt of [true, true, false]) {
                armed = interrupt;
                lines.length = 0;
                vi.clearAllMocks();
                await backup.exportWorkspace();
                expect(backup.state.isExporting.value).toBe(false);
                expect(lines).toEqual(['meta', 'table-start', 'rows', 'table-end', ...(interrupt ? [] : ['end'])]);
                if (interrupt) {
                    expect(backup.state.currentStep.value).toBe('error');
                    expect(backup.state.error.value?.message).toMatch(/verification/i);
                    expect(sink.abort).toHaveBeenCalledExactlyOnceWith(backup.state.error.value);
                    expect(sink.close).not.toHaveBeenCalled();
                    expect(backupContext.doAction).toHaveBeenCalledWith(
                        'workspace.backup.export:action:error', expect.anything()
                    );
                } else {
                    expect(backup.state.currentStep.value).toBe('done');
                    expect(sink.close).toHaveBeenCalledOnce();
                    expect(sink.abort).not.toHaveBeenCalled();
                }
            }
            expect(await db.table('messages').get('existing')).toMatchObject({ text: 'Keep this message' });
        } finally {
            wait.mockRestore();
        }
    });

    it('exports the local database on request while Cloud access is active', async () => {
        backupContext.cloud = true;
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();

        await backup.exportWorkspace({ localOnly: true });

        expect(backup.state.currentStep.value).toBe('done');
        const calls = createWriteStream.mock.calls as unknown as Array<[string]>;
        expect(calls[0]?.[0]).toMatch(/\.or3\.jsonl$/);
        expect(streamWorkspaceExportToWritable).toHaveBeenCalledOnce();
    });

    it.each(['picker', 'createWritable', 'write', 'close'] as const)(
        'classifies AbortError during %s and allows a fresh export',
        async phase => {
            const { db } = await importFixture('stream');
            const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
            const { reportError } = await import('~/utils/errors');
            const backup = useWorkspaceBackup();
            const failure = new DOMException('Operation aborted', 'AbortError');
            const sink = {
                write: vi.fn(async () => {}),
                close: vi.fn(async () => {}),
                abort: vi.fn(async () => { throw new Error('Cleanup failed'); }),
            };
            const createWritable = vi.fn(async () => sink);
            const picker = vi.fn(async () => ({ createWritable }));
            Object.defineProperty(window, 'showSaveFilePicker', {
                configurable: true, value: picker,
            });
            const stages = { picker, createWritable, write: sink.write, close: sink.close };
            stages[phase].mockRejectedValueOnce(failure);

            await within(backup.exportWorkspace({ localOnly: true }));
            expect(backup.state.isExporting.value).toBe(false);
            const cancelled = phase === 'picker';
            expect(backup.state.currentStep.value).toBe(cancelled ? 'idle' : 'error');
            expect(backupContext.doAction.mock.calls.map(([name]) => name)).toEqual([
                'workspace.backup.export:action:before',
                cancelled ? 'workspace.backup.export:action:cancelled' : 'workspace.backup.export:action:error',
            ]);
            if (cancelled) {
                expect(createWritable).not.toHaveBeenCalled();
                expect(backup.state.progress.value).toBe(0);
                expect(backup.state.error.value).toBeNull();
                expect(reportError).not.toHaveBeenCalled();
            } else {
                expect(backup.state.error.value).toBe(failure);
                expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({ toast: false }));
            }
            if (phase === 'write' || phase === 'close') {
                expect(sink.abort).toHaveBeenCalledWith(failure);
            }

            await within(backup.exportWorkspace({ localOnly: true }));
            expect(backup.state.currentStep.value).toBe('done');
            expect(backup.state.error.value).toBeNull();
            expect(sink.close).toHaveBeenCalledTimes(phase === 'close' ? 2 : 1);
            expect(await db.table('messages').count()).toBe(1);
        }
    );

    it('leaves the selected file untouched when Cloud local recovery returns to an obsolete workspace selection', async () => {
        backupContext.cloud = true;
        const entered = deferred();
        const release = deferred();
        const createWritable = vi.fn();
        Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => {
            entered.resolve();
            await release.promise;
            return { createWritable };
        } });
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();

        const exporting = backup.exportWorkspace({ localOnly: true });
        await entered.promise;
        // The database object is reused when switching away and back.
        backupContext.workspaceGeneration += 2;
        release.resolve();
        await exporting;

        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.error.value?.message).toMatch(/account or workspace changed/i);
        expect(createWritable).not.toHaveBeenCalled();
    });

    it('rolls back a streamed import if the account changes before the final read finishes', async () => {
        const { db, file } = await importFixture('stream');
        backupContext.session = { authenticated: true, user: { id: 'original-user' }, workspace: { id: 'original-workspace' } };
        const bytes = new Uint8Array(await file.arrayBuffer());
        const trailer = deferred();
        Object.defineProperty(file, 'stream', { value: () => new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(bytes); },
            async pull(controller) {
                await trailer.promise;
                controller.close();
            },
        }) });
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const stop = watch(backup.state.progress, progress => {
            if (progress !== 100) return;
            backupContext.session!.user.id = 'other-user';
            trailer.resolve();
        }, { flush: 'sync' });

        try {
            await within(backup.importWorkspace(file));
        } finally {
            stop();
            trailer.resolve();
        }

        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.error.value?.message).toMatch(/account or workspace changed/i);
        expect(await db.table('messages').toArray()).toEqual([{ id: 'existing', text: 'Keep this message' }]);
        expect(await db.table('sync_state').get('sync_history')).toMatchObject({ firstBindEligible: true });
    });

    it('rejects invalid UTF-8 in streamed message text before replacing local data', async () => {
        const { db, file } = await importFixture('stream');
        const [start, end] = (await file.text()).split('Backup message');
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        await backup.importWorkspace(new Blob([start!, new Uint8Array([0xc3]), end!]));
        expect(backup.state.currentStep.value).toBe('error');
        expect(await db.table('messages').toArray()).toEqual([{ id: 'existing', text: 'Keep this message' }]);
        await backup.importWorkspace(new Blob([start!, 'Résumé 🌲', end!]));
        expect(backup.state.currentStep.value).toBe('done');
        expect(await db.table('messages').get('imported')).toMatchObject({ text: 'Résumé 🌲' });
    });

    it.each(['invalid', 'count', 'missing', 'truncated', 'duplicate'])('rejects %s legacy replacement before clearing', async problem => {
        const { db, file } = await importFixture('dexie');
        const archive = JSON.parse(await file.text());
        const data = archive.data;
        if (problem === 'invalid') data.data[0].rows[0].role = 1;
        if (problem === 'count') data.tables[0].rowCount++;
        if (problem === 'missing') { data.tables = []; data.data = []; }
        if (problem === 'duplicate') { data.tables[0].rowCount++; data.data[0].rows.push(data.data[0].rows[0]); }
        const bytes = JSON.stringify(archive);
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        const clear = vi.spyOn(db.table('messages'), 'clear');
        await backup.importWorkspace(new Blob([problem === 'truncated' ? bytes.slice(0, -1) : bytes]));
        expect(backup.state.currentStep.value).toBe('error');
        expect(clear).not.toHaveBeenCalled();
        expect(await db.table('messages').toArray()).toEqual([{ id: 'existing', text: 'Keep this message' }]);
        expect(await db.table('sync_state').get('sync_history')).toMatchObject({ firstBindEligible: true });
    });

    it('restores blank prompt titles in active and deleted Dexie rows', async () => {
        const db = new Dexie(`backup-prompts-${crypto.randomUUID()}`);
        db.version(1).stores({ posts: 'id', sync_state: 'id' });
        importDatabases.push(db);
        backupContext.db = db;
        const rows = [false, true].map(deleted => ({
            id: deleted ? 'trashed' : 'active',
            postType: 'prompt',
            title: '',
            content: '{"type":"doc","content":[]}',
            deleted,
            created_at: 1,
            updated_at: 2,
            clock: 3,
            meta: '{}',
        }));
        await db.table('posts').bulkPut(rows);
        const { exportDB } = await import('dexie-export-import');
        const file = await exportDB(db);
        await db.table('posts').clear();

        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        await backup.importWorkspace(file);
        expect(backup.state.currentStep.value).toBe('done');
        expect(await db.table('posts').toArray()).toEqual(
            rows.map(row => ({ ...row, title: 'Untitled Prompt' }))
        );
    });

    it('validates decoded legacy file bytes against their declared digest before replacement', async () => {
        const db = new Dexie(`backup-digest-${crypto.randomUUID()}`);
        db.version(1).stores({ file_blobs: 'hash', sync_state: 'id' });
        importDatabases.push(db);
        backupContext.db = db;
        await db.table('file_blobs').put({ hash: 'sha256:' + 'a'.repeat(64), blob: new NodeBlob(['bad']) });
        const { exportDB } = await import('dexie-export-import');
        const file = await exportDB(db);
        await db.table('file_blobs').clear();
        await db.table('file_blobs').put({ hash: 'existing', blob: new NodeBlob(['keep']) });
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        await backup.importWorkspace(file);
        expect(backup.state.error.value?.message).toMatch(/hash check/);
        expect(await db.table('file_blobs').toCollection().primaryKeys()).toEqual(['existing']);
    });

    it.each(['file_blobs', 'current_file_blobs'])('rejects oversized originals from Dexie table %s without replacing data', async table => {
        const db = new Dexie(`backup-blob-limit-${crypto.randomUUID()}`);
        db.version(1).stores({ [table]: 'hash', sync_state: 'id' });
        importDatabases.push(db);
        await db.table(table).put({ hash: 'existing', blob: new NodeBlob(['keep']) });
        backupContext.db = db;
        // Dexie-export-import's Typeson Blob representation, including its
        // byte buffer, is generated by the installed serializer.
        const { exportDB } = await import('dexie-export-import');
        await db.table(table).put({ hash: 'oversized', blob: new NodeBlob(['too large']) });
        const file = await exportDB(db);
        await db.table(table).delete('oversized');
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.importMode.value = 'replace';
        await backup.importWorkspace(file);
        expect(backup.state.currentStep.value).toBe('error');
        expect(backup.state.error.value?.message).toMatch(/larger than 50 MiB/);
        expect((await db.table(table).toArray()).map(row => row.hash)).toEqual(['existing']);
        expect(await (await db.table(table).get('existing')).blob.text()).toBe('keep');
    });

    // Completion hooks are real registered observers. A pending listener must
    // neither strand committed data/UI nor prevent ready listeners or reload.
    // Repeat the operation before releasing it to catch unbounded redispatch.
    it.each((['stream', 'dexie'] as const).flatMap(format =>
        (['pending', 'rejected'] as const).flatMap(fault =>
            (['workspace.backup.import:action:after', 'workspace:reloaded'] as const).map(listener => ({ format, fault, listener })))))(
        'releases committed $format imports with a $fault $listener observer', async ({ format, fault, listener }) => {
        const { db, file } = await importFixture(format);
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        backup.state.overwriteValues.value = true;
        const release = deferred();
        const entered = deferred();
        const events: string[] = [];
        const observer = vi.fn(() => {
            events.push('observer');
            entered.resolve();
            return fault === 'pending' ? release.promise : Promise.reject(new Error('Extension failed'));
        });
        backupContext.hooks!.addAction(listener, observer, 0);
        backupContext.hooks!.addAction('workspace.backup.import:action:after', () => { events.push('after'); }, 10);
        backupContext.hooks!.addAction('workspace:reloaded', () => { events.push('reload'); }, 10);
        const first = backup.importWorkspace(file);
        try {
            await within(entered.promise);
            expect(await db.table('messages').get('imported')).toMatchObject({ text: 'Backup message', role: 'user', thread_id: 'thread', index: 0, clock: 1, created_at: 1, updated_at: 1 });
            await within(first);
            expect(backup.state.isImporting.value).toBe(false);
            expect(backup.state.currentStep.value).toBe('done');
            expect(backup.state.error.value).toBeNull();
            expect(events).toEqual(listener === 'workspace:reloaded' ? ['after', 'observer', 'reload'] : ['observer', 'after', 'reload']);
            await within(backup.importWorkspace(file));
            expect(events.filter(event => event === 'after')).toHaveLength(2);
            expect(events.filter(event => event === 'reload')).toHaveLength(2);
            expect(observer).toHaveBeenCalledTimes(fault === 'pending' ? 1 : 2);
            expect(backup.state.isImporting.value).toBe(false);
        } finally { release.resolve(); await first; }
    });

    it('keeps validated metadata available while an inspection observer stays pending', async () => {
        const { file } = await importFixture('stream');
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const release = deferred();
        backupContext.hooks!.addAction('workspace.backup.peek:action:after', () => release.promise);
        const peeking = backup.peekBackup(file);
        try {
            await within(peeking);
            expect(backup.state.currentStep.value).toBe('confirm');
            expect(backup.state.backupMeta.value?.tables[0]).toMatchObject({ name: 'messages', rowCount: 1 });
            expect(backup.state.error.value).toBeNull();
        } finally { release.resolve(); await peeking; }
    });

    it.each(['pending', 'rejected'] as const)('releases a completed export with a %s observer', async fault => {
        const { useWorkspaceBackup } = await import('../core/useWorkspaceBackup');
        const backup = useWorkspaceBackup();
        const release = deferred();
        const entered = deferred();
        const observer = vi.fn(() => {
            entered.resolve();
            return fault === 'pending' ? release.promise : Promise.reject(new Error('Extension failed'));
        });
        const ready = vi.fn();
        backupContext.hooks!.addAction('workspace.backup.export:action:after', observer, 0);
        backupContext.hooks!.addAction('workspace.backup.export:action:after', ready, 10);
        const exporting = backup.exportWorkspace();
        try {
            await within(entered.promise);
            expect(writer.close).toHaveBeenCalledOnce();
            await within(exporting);
            expect(backup.state.isExporting.value).toBe(false);
            expect(backup.state.currentStep.value).toBe('done');
            expect(backup.state.error.value).toBeNull();
            await within(backup.exportWorkspace());
            expect(writer.close).toHaveBeenCalledTimes(2);
            expect(ready).toHaveBeenCalledTimes(2);
            expect(observer).toHaveBeenCalledTimes(fault === 'pending' ? 1 : 2);
        } finally { release.resolve(); await exporting; }
    });

    it('falls back to StreamSaver when File System Access API is unavailable', async () => {
        vi.resetModules();
        expect('serviceWorker' in navigator).toBe(true);
        expect('WritableStream' in window).toBe(true);
        const streamSaverModule = await import('streamsaver');
        expect((streamSaverModule as any).default).toBeDefined();
        expect((streamSaverModule as any).default.createWriteStream).toBe(
            createWriteStream
        );
        const { useWorkspaceBackup } = await import(
            '../core/useWorkspaceBackup'
        );
        const api = useWorkspaceBackup();

        await api.exportWorkspace();

        expect(createWriteStream).toHaveBeenCalledTimes(1);
        const streamCalls = createWriteStream.mock.calls as unknown as Array<
            [string, Record<string, any>?]
        >;
        expect(streamCalls[0]).toBeDefined();
        const filenameArg = streamCalls[0]![0];
        expect(filenameArg.endsWith('.or3.jsonl')).toBe(true);

        expect(streamWorkspaceExportToWritable).toHaveBeenCalledTimes(1);
        const exportCalls = streamWorkspaceExportToWritable.mock
            .calls as unknown as Array<[Record<string, any>]>;
        expect(exportCalls[0]).toBeDefined();
        const call = exportCalls[0]![0];
        expect(call.writable).toBe(writer);

        expect(writer.write).toHaveBeenCalledTimes(1);
        expect(writer.close).toHaveBeenCalledTimes(1);

        expect(api.state.currentStep.value).toBe('done');
        expect(api.state.progress.value).toBe(100);
    });
});
