import { ref, type Ref } from 'vue';
import Dexie from 'dexie';
import { useRuntimeConfig } from '#imports';
import { getDb, getWorkspaceGeneration, logicalStoreName } from '~/db/client';
import { getHookBridge } from '~/core/sync/hook-bridge';
import { invalidateFirstBindEligibility } from '~/core/sync/history-incarnation';
import { getCachedSessionContext, useSessionContext } from '~/composables/auth/useSessionContext';
import { hasCloudAccess } from '~/core/cloud/access';
import { isCloudWorkspaceBackupEnabled } from '~/core/storage/file-policy';
import { CLOUD_BACKUP_MAGIC, CloudBackupError, peekCloudBackup } from '~~/shared/storage/workspace-archive';
import { reportError, err, asAppError, type AppError, type ErrorCode } from '~/utils/errors';
import { useHooks } from '~/core/hooks/useHooks';
import type { InferHookParams } from '~/core/hooks/hook-types';
import { useLazyBoundaries } from '~/composables/core/useLazyBoundaries';
import {
    clearLocalBackupTables,
    captureBackupPolicy,
    checkBackupDestination,
    validateBackupBlob,
    validateBackupRow,
    validateBackupTables,
    detectWorkspaceBackupFormat,
    importWorkspaceStream,
    peekWorkspaceBackupMetadata,
    streamWorkspaceExport,
    streamWorkspaceExportToWritable,
    WORKSPACE_BACKUP_FORMAT,
    WORKSPACE_BACKUP_VERSION,
    WorkspaceBackupFileSizeError,
    type WorkspaceBackupHeaderLine,
    type WorkspaceBackupProgress,
} from '~/utils/workspace-backup-stream';

export type WorkspaceImportMode = 'replace' | 'append';
type BackupCompletionAction =
    | 'workspace.backup.export:action:after'
    | 'workspace.backup.import:action:after'
    | 'workspace.backup.peek:action:after'
    | 'workspace:reloaded';

export interface WorkspaceBackupState {
    isExporting: Ref<boolean>;
    isImporting: Ref<boolean>;
    progress: Ref<number>; // 0-100
    currentStep: Ref<
        | 'idle'
        | 'peeking'
        | 'confirm'
        | 'importing'
        | 'exporting'
        | 'done'
        | 'error'
    >;
    importMode: Ref<WorkspaceImportMode>;
    overwriteValues: Ref<boolean>;
    backupMeta: Ref<ImportMetadata | null>;
    backupFormat: Ref<'stream' | 'dexie' | 'cloud' | null>;
    error: Ref<AppError | null>;
}

export interface ImportMetadata {
    databaseName: string;
    databaseVersion: number;
    tables: Array<{ name: string; rowCount: number }>;
}

export interface WorkspaceBackupApi {
    state: WorkspaceBackupState;
    exportWorkspace(options?: { localOnly?: boolean }): Promise<void>;
    peekBackup(file: Blob): Promise<void>;
    importWorkspace(file: Blob): Promise<void>;
    reset(): void;
}

interface FilePickerOptions {
    suggestedName?: string;
    types?: Array<{
        description: string;
        accept: Record<string, string[]>;
    }>;
}

interface WindowWithFilePicker {
    showSaveFilePicker?: (options?: FilePickerOptions) => Promise<FileSystemFileHandle>;
}

const STREAM_CHUNK_SIZE = 500;
const DEFAULT_KILOBYTES_PER_CHUNK = 1024;

// Lazy loaders for workspace backup dependencies
function loadDexieExportImport() {
    if (typeof window === 'undefined') {
        throw err(
            'ERR_INTERNAL',
            'Workspace backup is only available in the browser.',
            { tags: { domain: 'db', action: 'ssr' } }
        );
    }

    const lazyBoundaries = useLazyBoundaries();
    return lazyBoundaries.load({
        key: 'workspace-import',
        loader: () => import('dexie-export-import'),
    });
}

async function loadStreamSaver() {
    if (typeof window === 'undefined') {
        return null;
    }

    try {
        const lazyBoundaries = useLazyBoundaries();
        const module = await lazyBoundaries.load({
            key: 'workspace-export',
            loader: () => import('streamsaver'),
        });
        return module;
    } catch (error) {
        console.warn('[workspace-backup] Failed to load StreamSaver', error);
        // Reset the boundary so retry is possible
        const lazyBoundaries = useLazyBoundaries();
        lazyBoundaries.reset('workspace-export');
        return null;
    }
}

interface DexieBackupMeta {
    formatName: string;
    formatVersion: number;
    data: ImportMetadata;
}

function validateBackupMeta(meta: unknown, database = getDb()): ImportMetadata {
    const backupMeta = meta as DexieBackupMeta;
    const expectedDatabaseName = database.name;
    if (backupMeta.formatName !== 'dexie') {
        throw err(
            'ERR_VALIDATION',
            'Invalid backup format. Expected Dexie format.',
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    if (backupMeta.formatVersion !== 1) {
        throw err(
            'ERR_VALIDATION',
            'Unsupported backup version. Please update the app.',
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    if (backupMeta.data.databaseName !== expectedDatabaseName) {
        throw err(
            'ERR_VALIDATION',
            `Backup is for a different database. Expected "${expectedDatabaseName}" but got "${backupMeta.data.databaseName}".`,
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    if (backupMeta.data.databaseVersion > database.verno) {
        throw err(
            'ERR_VALIDATION',
            'Backup is from a newer app version. Please update.',
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    return backupMeta.data;
}

function validateDexieEnvelope(text: string, db: ReturnType<typeof getDb>, replace: boolean) {
    const archive: unknown = JSON.parse(text);
    const meta = validateBackupMeta(archive, db);
    const blocks = (archive as { data?: { data?: unknown } } | null)?.data?.data;
    if (!Array.isArray(meta.tables) || !Array.isArray(blocks) || blocks.length !== meta.tables.length ||
        !Number.isFinite(meta.databaseVersion)) throw new Error('Invalid Dexie backup metadata.');
    const expected = new Map<string, number>();
    const declared = new Set<string>();
    for (const { name, rowCount } of meta.tables) {
        const logical = logicalStoreName(name);
        if (!Number.isSafeInteger(rowCount) || rowCount < 0 || expected.has(logical) ||
            !db.tables.some(table => logicalStoreName(table.name) === logical)) {
            throw new Error('Invalid Dexie backup table.');
        }
        expected.set(logical, rowCount);
        declared.add(name);
    }
    for (const block of blocks as Array<{ tableName?: unknown; inbound?: unknown; rows?: unknown } | null>) {
        if (typeof block?.tableName !== 'string' || !declared.delete(block.tableName) || block.inbound !== true || !Array.isArray(block.rows) ||
            block.rows.length !== expected.get(logicalStoreName(block.tableName))) {
            throw new Error('Invalid or incomplete Dexie backup table.');
        }
    }
    if (replace) validateBackupTables(db, new Set(expected.keys()));
    return expected;
}

function captureBackupOrigin(message: string) {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const session = getCachedSessionContext();
    const subject = session?.user?.id;
    const workspace = session?.workspace?.id;
    const authenticated = session?.authenticated ?? false;
    return {
        db,
        generation,
        assertCurrent() {
            const current = getCachedSessionContext();
            if (
                getDb() !== db ||
                getWorkspaceGeneration() !== generation ||
                current?.user?.id !== subject ||
                current?.workspace?.id !== workspace ||
                (current?.authenticated ?? false) !== authenticated
            ) {
                throw new CloudBackupError(message);
            }
        },
    };
}

/**
 * `useWorkspaceBackup`
 *
 * Purpose:
 * Exposes a browser-only workflow for exporting and importing workspace backups.
 *
 * Behavior:
 * Streams exports to disk, peeks backup metadata, and imports backups using
 * stream or Dexie formats. Errors are reported via the shared error system.
 *
 * Constraints:
 * - Requires browser APIs for file handling
 * - Uses the current Dexie schema version for validation
 *
 * Non-Goals:
 * - Does not handle backup encryption
 *
 * @example
 * ```ts
 * const { exportWorkspace, peekBackup, importWorkspace } = useWorkspaceBackup();
 * await exportWorkspace();
 * await peekBackup(file);
 * await importWorkspace(file);
 * ```
 */
export function useWorkspaceBackup(): WorkspaceBackupApi {
    const hooks = useHooks();
    // Committed work no longer depends on observer completion. The engine
    // invokes every ready listener now, in registry order, and coalesces only
    // that listener's repeats while its prior invocation is still pending.
    function notifyCompletion<K extends BackupCompletionAction>(name: K, ...args: InferHookParams<K>): void {
        try {
            void hooks._engine._dispatchActionObservers(name, args).catch(error => {
                console.warn('[workspace-backup] Completion dispatch failed:', name, error);
            });
        } catch (error) { console.warn('[workspace-backup] Completion dispatch failed:', name, error); }
    }
    const cloud = isCloudWorkspaceBackupEnabled();
    const session = cloud ? useSessionContext() : null;
    let appBaseURL = '/';
    try {
        appBaseURL = useRuntimeConfig().app.baseURL || '/';
    } catch {
        appBaseURL = '/';
    }

    const state: WorkspaceBackupState = {
        isExporting: ref(false),
        isImporting: ref(false),
        progress: ref(0),
        currentStep: ref('idle'),
        importMode: ref('append'),
        overwriteValues: ref(false),
        backupMeta: ref(null),
        backupFormat: ref(null),
        error: ref(null),
    };

    let peekGeneration = 0;

    function reset() {
        peekGeneration++;
        state.isExporting.value = false;
        state.isImporting.value = false;
        state.progress.value = 0;
        state.currentStep.value = 'idle';
        state.backupMeta.value = null;
        state.backupFormat.value = null;
        state.error.value = null;
    }

    async function exportWorkspace(options: { localOnly?: boolean } = {}): Promise<void> {
        if (state.isExporting.value || state.isImporting.value) return;
        if (typeof window === 'undefined') {
            state.error.value = err(
                'ERR_INTERNAL',
                'Workspace export requires a browser environment.',
                { tags: { domain: 'db', action: 'export' } }
            );
            return;
        }
        state.isExporting.value = true;
        state.currentStep.value = 'exporting';
        state.progress.value = 0;
        state.error.value = null;

        // A picker or hook can outlive the current workspace selection.
        // A local-only installation can still export its captured database.
        // Cloud installs also need the original account and selection.
        const exportOrigin = cloud ? captureBackupOrigin(
            'Account or workspace changed during backup. Select the original workspace and try again.'
        ) : null;
        const exportDb = exportOrigin?.db ?? getDb();
        const assertExportOrigin = exportOrigin?.assertCurrent;
        const exportCloud = !options.localOnly && cloud && hasCloudAccess();
        const exportStartedAt = Date.now();
        let exportTelemetry: {
            format: 'stream' | 'cloud';
            filenameBase: string;
            suggestedName: string;
        } = {
            format: 'stream',
            filenameBase: '',
            suggestedName: '',
        };

        try {
            const showSaveFilePicker =
                typeof window !== 'undefined'
                    ? (window as unknown as WindowWithFilePicker).showSaveFilePicker
                    : undefined;

            const filenameBase = `or3-workspace-${new Date()
                .toISOString()
                .slice(0, 19)
                .replace(/:/g, '-')}`;
            const suggestedName = `${filenameBase}.${exportCloud ? 'or3cloud' : 'or3.jsonl'}`;

            exportTelemetry = {
                format: exportCloud ? 'cloud' : 'stream',
                filenameBase,
                suggestedName,
            };

            await hooks.doAction(
                'workspace.backup.export:action:before',
                exportTelemetry
            );
            assertExportOrigin?.();

            const updateStreamProgress = (
                progress: WorkspaceBackupProgress
            ) => {
                assertExportOrigin?.();
                const total = progress.totalTables + progress.totalRows;
                const completed =
                    progress.completedTables + progress.completedRows;
                state.progress.value =
                    total > 0 ? Math.round((completed / total) * 100) : 0;
            };

            if (typeof showSaveFilePicker === 'function') {
                let fileHandle: FileSystemFileHandle;
                try {
                    fileHandle = await showSaveFilePicker({
                        suggestedName,
                        types: [
                            {
                                description: 'OR3 Workspace Backup',
                                accept: {
                                    [exportCloud ? 'application/octet-stream' : 'application/json']: exportCloud ? ['.or3cloud'] : ['.or3.jsonl', '.jsonl'],
                                },
                            },
                        ],
                    });
                } catch (cause) {
                    // A writer can also raise AbortError after the picker succeeds.
                    if ((cause as { name?: unknown } | null)?.name !== 'AbortError') throw cause;
                    state.currentStep.value = 'idle';
                    state.progress.value = 0;
                    await hooks.doAction(
                        'workspace.backup.export:action:cancelled',
                        {
                            ...exportTelemetry,
                            durationMs: Date.now() - exportStartedAt,
                        }
                    );
                    return;
                }

                assertExportOrigin?.();
                if (exportCloud) {
                    const { exportCloudWorkspace } = await import('~/utils/cloud-workspace-backup');
                    assertExportOrigin?.();
                    await exportCloudWorkspace(() => fileHandle.createWritable(), exportOrigin?.generation);
                } else await streamWorkspaceExport({
                    db: exportDb,
                    fileHandle,
                    chunkSize: STREAM_CHUNK_SIZE,
                    assertCurrent: assertExportOrigin,
                    onProgress: updateStreamProgress,
                });
            } else {
                const hasWindow = typeof window !== 'undefined';
                const hasWritableStream =
                    hasWindow && 'WritableStream' in window;
                const hasNavigator = typeof navigator !== 'undefined';
                const hasServiceWorker =
                    hasNavigator && 'serviceWorker' in navigator;

                if (!(hasWindow && hasWritableStream && hasServiceWorker)) {
                    throw err(
                        'ERR_INTERNAL',
                        'Streaming export requires File System Access API or StreamSaver support.',
                        { tags: { domain: 'db', action: 'export' } }
                    );
                }

                const streamSaverModule = await loadStreamSaver();
                assertExportOrigin?.();
                // StreamSaver module may have default export or direct export
                const streamSaverModuleWithDefault = streamSaverModule as { default?: typeof import('streamsaver') } | typeof import('streamsaver') | null;
                const streamSaver = streamSaverModuleWithDefault && 'default' in streamSaverModuleWithDefault 
                    ? streamSaverModuleWithDefault.default 
                    : streamSaverModuleWithDefault;

                if (!streamSaver) {
                    throw err(
                        'ERR_INTERNAL',
                        'StreamSaver is unavailable; streaming export cannot continue.',
                        { tags: { domain: 'db', action: 'export' } }
                    );
                }

                const streamSaverApi =
                    streamSaver as typeof import('streamsaver');

                const normalizedBaseUrl =
                    appBaseURL.endsWith('/')
                        ? appBaseURL
                        : `${appBaseURL}/`;
                const localMitmUrl = new URL(
                    `streamsaver/mitm.html?version=2.0.0`,
                    `${window.location.origin}${normalizedBaseUrl}`
                ).toString();
                if (streamSaverApi.mitm !== localMitmUrl) {
                    streamSaverApi.mitm = localMitmUrl;
                }
                const createWriter = async () => {
                    const fileStream = streamSaverApi.createWriteStream(
                        suggestedName,
                        {
                            headers: {
                                'Content-Type': exportCloud ? 'application/octet-stream' : 'application/json',
                                'Content-Disposition': `attachment; filename="${suggestedName}"`,
                            },
                        } as unknown as Parameters<typeof streamSaverApi.createWriteStream>[1]
                    );

                    const writer =
                        typeof fileStream.getWriter === 'function'
                            ? fileStream.getWriter()
                            : null;

                    if (!writer) {
                        throw err(
                            'ERR_INTERNAL',
                            'StreamSaver returned an unsupported stream writer.',
                            { tags: { domain: 'db', action: 'export' } }
                        );
                    }

                    return writer;
                };

                if (exportCloud) {
                    assertExportOrigin?.();
                    const { exportCloudWorkspace } = await import('~/utils/cloud-workspace-backup');
                    assertExportOrigin?.();
                    await exportCloudWorkspace(createWriter, exportOrigin?.generation);
                } else await streamWorkspaceExportToWritable({
                    db: exportDb,
                    writable: await createWriter(),
                    chunkSize: STREAM_CHUNK_SIZE,
                    assertCurrent: assertExportOrigin,
                    onProgress: updateStreamProgress,
                });
            }

            state.currentStep.value = 'done';
            state.progress.value = 100;

            notifyCompletion('workspace.backup.export:action:after', {
                ...exportTelemetry,
                durationMs: Date.now() - exportStartedAt,
            });
        } catch (e) {
            state.error.value = backupError(e);
            state.currentStep.value = 'error';
            // The Backup page shows this failure beside its control.
            reportError(state.error.value, {
                code: 'ERR_DB_READ_FAILED',
                message: 'Failed to export workspace.',
                tags: { domain: 'db', action: 'export' },
                toast: false,
            });
            await hooks.doAction('workspace.backup.export:action:error', {
                ...exportTelemetry,
                durationMs: Date.now() - exportStartedAt,
                error: state.error.value,
            });
        } finally {
            state.isExporting.value = false;
        }
    }

    async function peekBackup(file: Blob): Promise<void> {
        const generation = ++peekGeneration;
        state.backupMeta.value = null;
        state.backupFormat.value = null;
        if (typeof window === 'undefined') {
            state.error.value = err(
                'ERR_INTERNAL',
                'Workspace backup inspection requires a browser environment.',
                { tags: { domain: 'db', action: 'peek' } }
            );
            state.currentStep.value = 'error';
            return;
        }
        state.currentStep.value = 'peeking';
        state.error.value = null;
        state.backupMeta.value = null;
        state.backupFormat.value = null;

        const fileWithName = file as Blob & { name?: string };
        const fileName =
            typeof fileWithName.name === 'string' ? fileWithName.name : null;
        const peekStartedAt = Date.now();
        const peekTelemetryBase = {
            fileName,
        };

        await hooks.doAction('workspace.backup.peek:action:before', {
            ...peekTelemetryBase,
        });

        try {
            const format = await detectFormat(file);
            if (cloud && format !== 'cloud') throw new CloudBackupError(notCloudBackupMessage(format));
            if (!cloud && format === 'cloud') throw new CloudBackupError('Restore this backup on a Cloud installation.');
            let metadata!: ImportMetadata;
            let resolvedFormat!: 'stream' | 'dexie' | 'cloud';

            if (format === 'cloud') {
                const meta = await peekCloudBackup(file);
                metadata = { databaseName: meta.workspaceName, databaseVersion: meta.version, tables: [] };
                resolvedFormat = 'cloud';
            } else if (format === 'dexie') {
                const { peakImportFile } = await loadDexieExportImport();
                const meta = await peakImportFile(file);
                metadata = validateBackupMeta(meta);
                resolvedFormat = 'dexie';
            } else if (format === 'stream') {
                const header = await peekWorkspaceBackupMetadata(file);
                validateStreamHeader(header);
                metadata = {
                    databaseName: header.databaseName,
                    databaseVersion: header.databaseVersion,
                    tables: header.tables.map((table) => ({
                        name: table.name,
                        rowCount: table.rowCount,
                    })),
                };
                resolvedFormat = 'stream';
            } else {
                throw err('ERR_VALIDATION', 'Unrecognized backup format.', {
                    tags: { domain: 'db', action: 'peek' },
                });
            }

            if (generation !== peekGeneration) return;
            state.backupMeta.value = metadata;
            state.backupFormat.value = resolvedFormat;
            state.currentStep.value = 'confirm';

            notifyCompletion('workspace.backup.peek:action:after', {
                ...peekTelemetryBase,
                format: resolvedFormat,
                metadata,
                durationMs: Date.now() - peekStartedAt,
            });
        } catch (e) {
            if (generation !== peekGeneration) return;
            state.error.value = backupError(e);
            state.currentStep.value = 'error';
            reportError(state.error.value, {
                code: 'ERR_VALIDATION',
                message: 'Invalid backup file.',
                tags: { domain: 'db', action: 'peek' },
                toast: false,
            });
            await hooks.doAction('workspace.backup.peek:action:error', {
                ...peekTelemetryBase,
                error: state.error.value,
                durationMs: Date.now() - peekStartedAt,
            });
        }
    }

    async function importWorkspace(file: Blob): Promise<void> {
        if (state.isImporting.value || state.isExporting.value) return;
        if (typeof window === 'undefined') {
            state.error.value = err(
                'ERR_INTERNAL',
                'Workspace import requires a browser environment.',
                { tags: { domain: 'db', action: 'import' } }
            );
            return;
        }
        state.isImporting.value = true;
        state.currentStep.value = 'importing';
        state.progress.value = 0;
        state.error.value = null;

        // File reads, hooks, and lazy imports must not retarget a confirmed
        // operation or change its destructive/conflict policy.
        const { db: importDb, generation: importGeneration, assertCurrent: assertImportOrigin } = captureBackupOrigin(
            'Account or workspace changed during import. Please select the backup again.'
        );
        const importMode = state.importMode.value;
        const overwriteValues = state.overwriteValues.value;

        const fileWithName = file as Blob & { name?: string };
        const fileName =
            typeof fileWithName.name === 'string' ? fileWithName.name : null;
        const baseImportTelemetry = {
            fileName,
            mode: importMode,
            overwrite: overwriteValues,
        };
        let importTelemetry = {
            ...baseImportTelemetry,
            format: 'unknown' as 'stream' | 'dexie' | 'cloud' | 'unknown',
        };
        const importStartedAt = Date.now();

        try {
            // Inspect the selected bytes again; metadata from another file grants no authority.
            const format = await detectFormat(file);
            assertImportOrigin();
            if (cloud && format !== 'cloud') throw new CloudBackupError(notCloudBackupMessage(format));

            importTelemetry = { ...baseImportTelemetry, format };

            await hooks.doAction(
                'workspace.backup.import:action:before',
                importTelemetry
            );
            assertImportOrigin();

            if (format === 'cloud') {
                if (!cloud || !session) throw new CloudBackupError('Cloud restore requires an authenticated Cloud installation.');
                const { restoreCloudWorkspace } = await import('~/utils/cloud-workspace-backup');
                assertImportOrigin();
                await restoreCloudWorkspace(file, session, value => { state.progress.value = value; }, importGeneration);
            } else if (format === 'stream') {
                await importWorkspaceStream({
                    db: importDb,
                    file,
                    clearTables: importMode === 'replace',
                    overwriteValues:
                        importMode === 'replace'
                            ? true
                            : overwriteValues,
                    assertCurrent: assertImportOrigin,
                    onProgress: (progress: WorkspaceBackupProgress) => {
                        const total = progress.totalTables + progress.totalRows;
                        const completed =
                            progress.completedTables + progress.completedRows;
                        state.progress.value =
                            total > 0
                                ? Math.round((completed / total) * 100)
                                : 0;
                    },
                });
            } else if (format === 'dexie') {
                const portable = captureBackupPolicy();
                const { importInto } = await loadDexieExportImport();
                // The streaming Dexie decoder tolerates truncated JSON. Check the
                // complete envelope, including empty tables, before decoding.
                const expected = validateDexieEnvelope(await file.text(), importDb, importMode === 'replace');
                assertImportOrigin();
                const decoded = new Map<string, Map<string, Record<string, unknown>>>();
                interface DexieImportProgress {
                    totalTables: number;
                    totalRows?: number;
                    completedTables: number;
                    completedRows?: number;
                }
                const baseOptions = {
                    acceptVersionDiff: true, // The preceding validation permits older compatible backups only.
                    chunkSizeBytes: DEFAULT_KILOBYTES_PER_CHUNK,
                    filter: (table: string, row: Record<string, unknown>) => {
                        assertImportOrigin();
                        const name = logicalStoreName(table);
                        const remaining = expected.get(name);
                        if (!remaining) throw new Error('Invalid Dexie backup row count.');
                        expected.set(name, remaining - 1);
                        if (!portable(name, row)) return false;
                        validateBackupRow(name, row, true);
                        const key: unknown = Dexie.getByKeyPath(row, importDb.table(table).schema.primKey.keyPath!);
                        if (typeof key !== 'string' || !key) throw new Error('Invalid backup primary key.');
                        const rows = decoded.get(table) ?? new Map<string, Record<string, unknown>>();
                        if (rows.has(key)) throw new Error('Duplicate backup primary key.');
                        rows.set(key, row);
                        decoded.set(table, rows);
                        // Use the library only for Typeson decoding. No rows may
                        // reach the destination before the entire archive passes.
                        return false;
                    },
                    progressCallback: (progress: DexieImportProgress) => {
                        assertImportOrigin();
                        const total =
                            progress.totalTables + (progress.totalRows ?? 0);
                        const completed =
                            progress.completedTables +
                            (progress.completedRows ?? 0);
                        state.progress.value =
                            total > 0
                                ? Math.round((completed / total) * 100)
                                : 0;
                        return false; // continue
                    },
                };

                await importInto(importDb, file, { ...baseOptions, noTransaction: true, clearTablesBeforeImport: false });
                if ([...expected.values()].some(count => count !== 0)) throw new Error('Incomplete Dexie backup.');
                for (const [table, rows] of decoded) {
                    if (logicalStoreName(table) !== 'file_blobs') continue;
                    for (const [hash, row] of rows) await validateBackupBlob(hash, row.blob as Blob);
                }
                assertImportOrigin();
                await importDb.transaction('rw', importDb.tables, async tx => {
                    assertImportOrigin();
                    getHookBridge(importDb).markSyncTransaction(tx);
                    for (const [table, rows] of decoded) {
                        await checkBackupDestination(importDb.table(table), [...rows.keys()], portable);
                    }
                    if (importMode === 'replace') await clearLocalBackupTables(importDb, portable);
                    await invalidateFirstBindEligibility(importDb);
                    for (const [table, rows] of decoded) {
                        const target = importDb.table(table);
                        if (overwriteValues || importMode === 'replace') await target.bulkPut([...rows.values()]);
                        else await target.bulkAdd([...rows.values()]);
                    }
                    assertImportOrigin();
                });
            } else {
                throw err('ERR_VALIDATION', 'Unsupported backup format.', {
                    tags: { domain: 'db', action: 'import' },
                });
            }

            state.currentStep.value = 'done';
            state.progress.value = 100;

            notifyCompletion('workspace.backup.import:action:after', {
                ...importTelemetry,
                durationMs: Date.now() - importStartedAt,
            });

            notifyCompletion('workspace:reloaded');
        } catch (e) {
            const error = backupError(e);
            state.error.value = error;
            state.currentStep.value = 'error';
            
            // Categorize error type for better user feedback
            let errorCode: ErrorCode = 'ERR_DB_WRITE_FAILED';
            const errorMessage = error.message.toLowerCase();
            
            if (
                errorMessage.includes('quota') ||
                errorMessage.includes('storage') ||
                errorMessage.includes('exceeded')
            ) {
                errorCode = 'ERR_DB_QUOTA_EXCEEDED';
            } else if (
                errorMessage.includes('validation') ||
                errorMessage.includes('invalid') ||
                errorMessage.includes('schema') ||
                errorMessage.includes('parse')
            ) {
                errorCode = 'ERR_VALIDATION';
            } else if (
                errorMessage.includes('permission') ||
                errorMessage.includes('denied')
            ) {
                errorCode = 'ERR_AUTH';
            }
            
            reportError(error, {
                code: errorCode,
                message: 'Failed to import workspace.',
                tags: { domain: 'db', action: 'import' },
                toast: false,
            });
            await hooks.doAction('workspace.backup.import:action:error', {
                ...importTelemetry,
                durationMs: Date.now() - importStartedAt,
                error: state.error.value,
            });
        } finally {
            state.isImporting.value = false;
        }
    }

    return {
        state,
        exportWorkspace,
        peekBackup,
        importWorkspace,
        reset,
    };
}

/** Keep user-facing backup messages; other failures use the generic copy. */
function backupError(e: unknown): AppError {
    return asAppError(e, e instanceof CloudBackupError || e instanceof WorkspaceBackupFileSizeError
        ? { code: 'ERR_VALIDATION', message: e.message }
        : {});
}

function notCloudBackupMessage(format: 'stream' | 'dexie' | 'unknown') {
    return format === 'unknown'
        ? 'This file is not an OR3 Cloud backup.'
        : 'Cloud restore requires a .or3cloud backup. Local JSON/JSONL backups are for local-only recovery.';
}

async function detectFormat(file: Blob) {
    if (await file.slice(0, CLOUD_BACKUP_MAGIC.length).text() === CLOUD_BACKUP_MAGIC) return 'cloud' as const;
    return detectWorkspaceBackupFormat(file);
}

function validateStreamHeader(header: WorkspaceBackupHeaderLine) {
    const expectedDatabaseName = getDb().name;
    // These comparisons validate external data against known constants
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (header.format !== WORKSPACE_BACKUP_FORMAT) {
        throw err('ERR_VALIDATION', 'Invalid backup format.', {
            tags: { domain: 'db', action: 'validate' },
        });
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (header.version !== WORKSPACE_BACKUP_VERSION) {
        throw err(
            'ERR_VALIDATION',
            'Unsupported backup version. Please update the app.',
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    if (header.databaseName !== expectedDatabaseName) {
        throw err(
            'ERR_VALIDATION',
            `Backup is for a different database. Expected "${expectedDatabaseName}" but got "${header.databaseName}".`,
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
    if (header.databaseVersion > getDb().verno) {
        throw err(
            'ERR_VALIDATION',
            'Backup is from a newer app version. Please update.',
            {
                tags: { domain: 'db', action: 'validate' },
            }
        );
    }
}
