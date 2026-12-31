/**
 * @module app/utils/workspace-backup-stream
 *
 * Purpose:
 * Streams workspace backups to and from a JSONL format optimized for large
 * datasets and file blobs.
 *
 * Behavior:
 * - Exports tables as a line-delimited stream with a metadata header
 * - Imports by streaming lines into Dexie transactions
 * - Applies special handling for `file_blobs` to keep line size bounded
 *
 * Constraints:
 * - The backup format is versioned and validated on import
 * - Import can be destructive when `clearTables` is true
 *
 * Non-Goals:
 * - Cross-database migration between unrelated schemas
 * - Encrypted backups (handled at a higher layer)
 */

import Dexie from 'dexie';
import { bytesToHex } from '@noble/hashes/utils.js';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { bytesToBase64 } from './bytes-to-base64';
import { UNTITLED_PROMPT } from './chat/prompt-utils';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { FALLBACK_NOTIFICATION_USER_ID } from '~/core/notifications/notification-user';
import { getHookBridge, getLocalOnlyKvNames } from '~/core/sync/hook-bridge';
import { isLocalOnlyKvChange } from '~~/shared/sync/local-only-kv';
import {
    ProjectSchema, ThreadSchema, MessageSchema, PostSchema, KvSchema,
    AttachmentSchema, FileMetaSchema, NotificationSchema,
} from '~/db/schema';
import { invalidateFirstBindEligibility } from '~/core/sync/history-incarnation';
import type { IndexableType } from 'dexie';
import { logicalStoreName, type Or3DB } from '~/db/client';
import { STATIC_FILE_CEILING } from '~~/shared/storage/file-policy';
import { computeHashHex, parseHash } from '~/utils/hash';

/**
 * `WORKSPACE_BACKUP_FORMAT`
 *
 * Purpose:
 * Identifies the JSONL backup stream format.
 */
export const WORKSPACE_BACKUP_FORMAT = 'or3-backup-stream';

/**
 * `WORKSPACE_BACKUP_VERSION`
 *
 * Purpose:
 * Current backup format version.
 */
export const WORKSPACE_BACKUP_VERSION = 1;

export interface WorkspaceBackupTableSummary {
    name: string;
    rowCount: number;
    inbound: boolean;
}

export interface WorkspaceBackupHeaderLine {
    type: 'meta';
    format: typeof WORKSPACE_BACKUP_FORMAT;
    version: typeof WORKSPACE_BACKUP_VERSION;
    databaseName: string;
    databaseVersion: number;
    createdAt: string;
    tables: WorkspaceBackupTableSummary[];
}

export interface WorkspaceBackupRowsLine {
    type: 'rows';
    table: string;
    rows: Array<unknown>;
}

export interface WorkspaceBackupTableStartLine {
    type: 'table-start';
    table: string;
}

export interface WorkspaceBackupTableEndLine {
    type: 'table-end';
    table: string;
}

export interface WorkspaceBackupEndLine {
    type: 'end';
}

export type WorkspaceBackupLine =
    | WorkspaceBackupHeaderLine
    | WorkspaceBackupRowsLine
    | WorkspaceBackupTableStartLine
    | WorkspaceBackupTableEndLine
    | WorkspaceBackupEndLine;

export interface WorkspaceBackupProgress {
    completedTables: number;
    totalTables: number;
    completedRows: number;
    totalRows: number;
}

const internalTables = new Set([
    'sync_state', 'pending_ops', 'tombstones', 'sync_runs', 'snapshot_staging',
    'sync_quarantine', 'file_transfers', 'chat_request_recoveries',
    'image_previews', 'file_cache_access',
]);

const draft = z.object({
    version: z.literal(1), text: z.string(), updatedAt: z.number(),
    attachments: z.array(z.object({ hash: z.string() })), largeTextBlocks: z.array(z.object({})),
});
const draftRow = z.object({
    id: z.string(), account_key: z.string(), tab_id: z.string(), updated_at: z.number(), draft,
});
const rowSchemas: Record<string, z.ZodType> = {
    projects: ProjectSchema, threads: ThreadSchema, messages: MessageSchema,
    posts: PostSchema, kv: KvSchema, attachments: AttachmentSchema,
    file_meta: FileMetaSchema, notifications: NotificationSchema,
    workspace_tab_drafts: draftRow,
    workspace_draft_versions: draftRow.extend({
        writer_id: z.string(), sequence: z.number().int(), kind: z.enum(['version', 'state', 'retired']),
        draft: draft.nullable(),
    }),
    file_blobs: z.object({ hash: z.string().min(1), blob: z.object({ data: z.string(), type: z.string() }) }),
};

const scopedTables = new Set(['kv', 'notifications', 'workspace_tab_drafts', 'workspace_draft_versions']);

export function captureBackupPolicy() {
    const localOnly = getLocalOnlyKvNames();
    const session = getLocalWorkspaceSession();
    const principal = session?.authenticated ? session.user?.id : undefined;
    const local = !session?.authenticated && useRuntimeConfig().public.ssrAuthEnabled !== true;
    const notificationOwner = principal || (local ? FALLBACK_NOTIFICATION_USER_ID : undefined);
    const draftOwner = principal || (local ? 'local' : undefined);
    return (table: string, row: unknown): boolean => {
        if (internalTables.has(table)) return false;
        const record = row as { user_id?: unknown; account_key?: unknown } | null;
        if (table === 'notifications') return !!notificationOwner && record?.user_id === notificationOwner;
        if (table === 'workspace_tab_drafts' || table === 'workspace_draft_versions') {
            return !!draftOwner && record?.account_key === draftOwner;
        }
        return !isLocalOnlyKvChange(table, '', row, localOnly);
    };
}

type BackupPolicy = ReturnType<typeof captureBackupPolicy>;

export function validateBackupTables(db: Or3DB, names: ReadonlySet<string>) {
    if (db.tables.some(table => {
        const name = logicalStoreName(table.name);
        return !internalTables.has(name) && !names.has(name);
    })) throw new Error('Replace backup must include every database table before existing data can be cleared.');
}

/** A forged owner field must never grant overwrite access to an existing private key. */
export async function checkBackupDestination(table: Dexie.Table, keys: IndexableType[], portable: BackupPolicy) {
    const name = logicalStoreName(table.name);
    if (!scopedTables.has(name) || !keys.length) return;
    const existing = await table.bulkGet(keys);
    if (existing.some(row => row !== undefined && !portable(name, row))) {
        throw new Error('Backup conflicts with a protected local record.');
    }
}

const decodedFile = z.object({ hash: z.string().min(1), blob: z.instanceof(Blob) });

export function validateBackupRow(name: string, row: unknown, decoded = false) {
    // Older prompt edits allowed a blank title. Both importers persist the
    // decoded row itself, so repair just that field before normal validation.
    if (
        name === 'posts' && row && typeof row === 'object' &&
        'postType' in row && row.postType === 'prompt' &&
        'title' in row && typeof row.title === 'string' && !row.title.trim()
    ) {
        row.title = UNTITLED_PROMPT;
    }
    const schema = decoded && name === 'file_blobs' ? decodedFile : rowSchemas[name];
    if (!schema?.safeParse(row).success) throw new Error(`Invalid row in table "${name}".`);
}

export async function validateBackupBlob(hash: string, blob: Blob) {
    if (blob.size > STATIC_FILE_CEILING) throw new Error('Local restore cannot import files larger than 50 MiB.');
    await verifyOriginalHash(hash, blob);
}

async function verifyOriginalHash(hash: string, blob: Blob, sha256Digest?: Uint8Array) {
    const identity = parseHash(hash);
    if (!identity) return;
    const actual = identity.algorithm === 'sha256' && sha256Digest
        ? bytesToHex(sha256Digest)
        : await computeHashHex(blob, identity.algorithm);
    if (actual !== identity.hex) {
        throw new Error(`Backup original failed its content hash check: ${hash}`);
    }
}

export async function clearLocalBackupTables(db: Or3DB, portable: BackupPolicy) {
    for (const table of db.tables) {
        const name = logicalStoreName(table.name);
        if (scopedTables.has(name)) {
            await table.filter(row => portable(name, row)).delete();
        } else {
            await table.clear();
        }
    }
    if (db.tables.some(table => logicalStoreName(table.name) === 'sync_state')) {
        await db.table('sync_state').put({ id: 'sync_history', historyIncarnation: null, phase: 'unbound', resetTarget: null,
            firstBindEligible: false, cursor: 0, lastSyncAt: 0, deviceId: '' });
    }
}

const DEFAULT_EXPORT_LIMIT = 500;
const FILE_BLOBS_MAX_ROWS_PER_BATCH = 20;
const FILE_BLOBS_MAX_SERIALIZED_BYTES = 256 * 1024; // ~256 KB per JSONL line
const MAX_IMPORT_LINE_CHARS = 128 * 1024 * 1024;

// A page of documents or messages can exceed the reader limit even when
// every row fits. Serialize each row once and keep both snapshot passes aligned.
const ROW_BATCH_TARGET_CHARS = 1024 * 1024;

function* serializeSnapshotLines(line: WorkspaceBackupLine): Generator<string> {
    if (line.type !== 'rows' || line.table === 'file_blobs') {
        yield JSON.stringify(line);
        return;
    }
    const prefix = `{"type":"rows","table":${JSON.stringify(line.table)},"rows":[`;
    const suffix = ']}';
    const parts: string[] = [];
    let length = prefix.length + suffix.length;
    for (const row of line.rows) {
        const serialized = JSON.stringify(row);
        if (parts.length && length + 1 + serialized.length > ROW_BATCH_TARGET_CHARS) {
            yield prefix + parts.join(',') + suffix;
            parts.length = 0;
            length = prefix.length + suffix.length;
        }
        length += serialized.length + (parts.length ? 1 : 0);
        if (length > MAX_IMPORT_LINE_CHARS) {
            throw new Error(`A record in "${line.table}" exceeds the local backup line size limit.`);
        }
        parts.push(serialized);
    }
    if (parts.length) yield prefix + parts.join(',') + suffix;
}

export class WorkspaceBackupFileSizeError extends Error {
    constructor(hash: string, size: number, name?: string) {
        const original = name ? `“${name.slice(0, 100)}” (${hash})` : hash;
        super(
            `File ${original} is ${size.toLocaleString('en-US')} bytes. Local restore supports up to 50 MiB per file. Use a Cloud backup if available, or save the original separately before removing it and retrying.`
        );
    }
}

const textEncoder = new TextEncoder();

interface WorkspaceBackupWriter {
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(reason: unknown): Promise<void>;
}

async function writeLine(
    writer: Pick<WorkspaceBackupWriter, 'write'>,
    line: WorkspaceBackupLine
) {
    const text = JSON.stringify(line) + '\n';
    await writer.write(textEncoder.encode(text));
}

function emitProgress(
    progress: WorkspaceBackupProgress,
    onProgress?: (progress: WorkspaceBackupProgress) => void
) {
    onProgress?.({ ...progress });
}

function base64ToBlob(payload: { data: string; type: string }): Blob {
    if (payload.data.length > Math.ceil(STATIC_FILE_CEILING / 3) * 4) {
        throw new Error('Local restore cannot import a file larger than 50 MiB. Use a Cloud backup for larger files.');
    }
    const binaryString = atob(payload.data);
    const len = binaryString.length;
    if (len > STATIC_FILE_CEILING) throw new Error('Local restore file exceeds 50 MiB.');
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return new Blob([bytes.buffer], { type: payload.type });
}

/**
 * `detectWorkspaceBackupFormat`
 *
 * Purpose:
 * Peeks at a bounded prefix to determine the backup format type.
 */
export async function detectWorkspaceBackupFormat(
    file: Blob
): Promise<'stream' | 'dexie' | 'unknown'> {
    // Dexie exports can be a single enormous line or pretty-printed JSON.
    // Check the JSONL header first so later rows cannot change the format.
    const prefix = await file.slice(0, 16 * 1024).text();
    const firstLine = prefix.split('\n', 1)[0] ?? '';
    try {
        const parsed = JSON.parse(firstLine) as Partial<WorkspaceBackupLine>;
        if (
            parsed.type === 'meta' &&
            parsed.format === WORKSPACE_BACKUP_FORMAT &&
            parsed.version === WORKSPACE_BACKUP_VERSION
        ) {
            return 'stream';
        }
    } catch {
        // A partial or multi-line Dexie header is not a complete JSON line.
    }
    return /"formatName"\s*:\s*"dexie"/u.test(prefix) ? 'dexie' : 'unknown';
}

/**
 * `streamWorkspaceExport`
 *
 * Purpose:
 * Streams a workspace backup to a FileSystem file handle.
 */
export async function streamWorkspaceExport({
    db,
    fileHandle,
    chunkSize = DEFAULT_EXPORT_LIMIT,
    assertCurrent,
    onProgress,
}: {
    db: Or3DB;
    fileHandle: FileSystemFileHandle;
    chunkSize?: number;
    assertCurrent?: () => void;
    onProgress?: (progress: WorkspaceBackupProgress) => void;
}): Promise<void> {
    const portable = captureBackupPolicy();
    const writable = await fileHandle.createWritable();
    const writer: WorkspaceBackupWriter = {
        write: (chunk) => writable.write(chunk as unknown as Blob),
        close: () => writable.close(),
        abort: (reason) => writable.abort(reason),
    };

    await streamWorkspaceExportCore({
        db,
        portable,
        writer,
        chunkSize,
        assertCurrent,
        onProgress,
    });
}

/**
 * `streamWorkspaceExportToWritable`
 *
 * Purpose:
 * Streams a workspace backup to an existing WritableStream writer.
 */
export async function streamWorkspaceExportToWritable({
    db,
    writable,
    chunkSize = DEFAULT_EXPORT_LIMIT,
    assertCurrent,
    onProgress,
}: {
    db: Or3DB;
    writable: WritableStreamDefaultWriter<Uint8Array>;
    chunkSize?: number;
    assertCurrent?: () => void;
    onProgress?: (progress: WorkspaceBackupProgress) => void;
}): Promise<void> {
    const writer: WorkspaceBackupWriter = {
        write: (chunk) => writable.write(chunk),
        close: async () => {
            try {
                await writable.close();
            } finally {
                try {
                    writable.releaseLock();
                } catch {
                    // lock might already be released
                }
            }
        },
        abort: async (reason) => {
            try {
                await writable.abort(reason);
            } finally {
                try {
                    writable.releaseLock();
                } catch {
                    // The stream may already have released its lock.
                }
            }
        },
    };

    await streamWorkspaceExportCore({
        db,
        portable: captureBackupPolicy(),
        writer,
        chunkSize,
        assertCurrent,
        onProgress,
    });
}

async function streamWorkspaceExportCore({
    db,
    portable,
    writer,
    chunkSize,
    assertCurrent,
    onProgress,
}: {
    db: Or3DB;
    portable: BackupPolicy;
    writer: WorkspaceBackupWriter;
    chunkSize: number;
    assertCurrent?: () => void;
    onProgress?: (progress: WorkspaceBackupProgress) => void;
}) {
    const normalizedChunkSize =
        Number.isFinite(chunkSize) && chunkSize > 0
            ? Math.max(1, Math.floor(chunkSize))
            : DEFAULT_EXPORT_LIMIT;

    const hashModule = import('@noble/hashes/sha2.js');
    const snapshot = async (
        sink?: Pick<WorkspaceBackupWriter, 'write'>,
        reportProgress?: (progress: WorkspaceBackupProgress) => void
    ) => {
        const { sha256 } = await hashModule;
        const digestBytes = async (bytes: Uint8Array) => {
            const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
            return subtle
                ? new Uint8Array(
                      await Dexie.waitFor(
                          subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
                      )
                  )
                : sha256(bytes);
        };
        const fingerprint = sha256.create();
        const writeSnapshotLine = async (line: WorkspaceBackupLine) => {
            for (const text of serializeSnapshotLines(line)) {
                const bytes = textEncoder.encode(text + '\n');
                // Export time is informational and differs between the two reads.
                if (line.type !== 'rows' || line.table !== 'file_blobs') {
                    fingerprint.update(
                        await digestBytes(
                            line.type === 'meta'
                                ? textEncoder.encode(JSON.stringify({ ...line, createdAt: '' }) + '\n')
                                : bytes
                        )
                    );
                }
                await sink?.write(bytes);
            }
        };
        const summaries = await Promise.all(
            db.tables.filter(table => !internalTables.has(logicalStoreName(table.name))).map(async (table) => ({
                name: logicalStoreName(table.name),
                inbound: Boolean(table.schema.primKey.keyPath),
                rowCount: scopedTables.has(logicalStoreName(table.name))
                    ? await table.filter(row => portable(logicalStoreName(table.name), row)).count()
                    : await table.count(),
            }))
        );

        const header: WorkspaceBackupHeaderLine = {
            type: 'meta',
            format: WORKSPACE_BACKUP_FORMAT,
            version: WORKSPACE_BACKUP_VERSION,
            databaseName: db.name,
            databaseVersion: db.verno,
            createdAt: new Date().toISOString(),
            tables: summaries,
        };

        const progress: WorkspaceBackupProgress = {
            completedTables: 0,
            totalTables: summaries.length,
            completedRows: 0,
            totalRows: summaries.reduce((sum, t) => sum + t.rowCount, 0),
        };

        await writeSnapshotLine(header);

        for (const summary of summaries) {
            const table = db.table(summary.name);
            await writeSnapshotLine({
                type: 'table-start',
                table: summary.name,
            });

            let lastKey: IndexableType | null = null;
            let hasMore = true;

            const tableChunkSize =
                summary.name === 'file_blobs'
                    ? Math.max(1, Math.min(normalizedChunkSize, FILE_BLOBS_MAX_ROWS_PER_BATCH))
                    : normalizedChunkSize;

            while (hasMore) {
                const collection =
                    lastKey == null
                        ? table.limit(tableChunkSize)
                        : table.where(':id').above(lastKey).limit(tableChunkSize);

                const rows: unknown[] = await collection.toArray();
                if (rows.length === 0) {
                    hasMore = false;
                    break;
                }

                let keys: IndexableType[] | undefined;

                if (summary.name === 'file_blobs') {
                    let chunkPayload: Array<{
                        hash: string;
                        blob: { data: string; type: string };
                    }> = [];
                    let serializedBytes = 0;

                    const flushPayload = async () => {
                        if (!chunkPayload.length) return;
                        const rowsToWrite = chunkPayload;
                        chunkPayload = [];
                        serializedBytes = 0;
                        await writeSnapshotLine({
                            type: 'rows',
                            table: summary.name,
                            rows: rowsToWrite,
                        });
                        progress.completedRows += rowsToWrite.length;
                        emitProgress(progress, reportProgress);
                    };

                    for (const row of rows as Array<{
                        hash: string;
                        blob: Blob;
                    }>) {
                        if (row.blob.size > STATIC_FILE_CEILING) {
                            const metadata = summaries.some(summary => summary.name === 'file_meta')
                                ? await db.file_meta.get(row.hash)
                                : undefined;
                            throw new WorkspaceBackupFileSizeError(row.hash, row.blob.size, metadata?.name);
                        }
                        const bytes = new Uint8Array(await Dexie.waitFor(row.blob.arrayBuffer()));
                        // Cover blob identity, length, MIME type and every byte
                        // without re-encoding binary data during validation.
                        fingerprint.update(
                            await digestBytes(
                                textEncoder.encode(
                                    JSON.stringify({
                                        type: 'file-blob',
                                        hash: row.hash,
                                        mime: row.blob.type,
                                        size: bytes.length,
                                    }) + '\n'
                                )
                            )
                        );
                        const digest = await digestBytes(bytes);
                        fingerprint.update(digest);
                        if (!sink) continue;
                        // Matching snapshot reads alone cannot detect an already
                        // damaged original. Check the same identity as restore.
                        await verifyOriginalHash(row.hash, row.blob, digest);
                        const base64 = { data: bytesToBase64(bytes), type: row.blob.type };
                        chunkPayload.push({
                            hash: row.hash,
                            blob: base64,
                        });
                        serializedBytes +=
                            base64.data.length + base64.type.length + row.hash.length;
                        if (serializedBytes >= FILE_BLOBS_MAX_SERIALIZED_BYTES) {
                            await flushPayload();
                        }
                    }

                    await flushPayload();
                } else if (summary.inbound) {
                    const included = rows.filter(row => portable(summary.name, row));
                    if (included.length) await writeSnapshotLine({
                        type: 'rows',
                        table: summary.name,
                        rows: included,
                    });
                    progress.completedRows += included.length;
                    emitProgress(progress, reportProgress);
                } else {
                    keys = await collection.primaryKeys();
                    const included = keys.map((key, idx) => ({ key, value: rows[idx] }))
                        .filter(row => portable(summary.name, row.value));
                    if (included.length) await writeSnapshotLine({ type: 'rows', table: summary.name, rows: included });
                    progress.completedRows += included.length;
                    emitProgress(progress, reportProgress);
                }

                if (summary.inbound) {
                    const pk = table.schema.primKey;
                    lastKey = Dexie.getByKeyPath(
                        rows[rows.length - 1] as Record<string, unknown>,
                        pk.keyPath ?? pk.name
                    ) as IndexableType;
                } else {
                    const keyList: IndexableType[] = keys ?? (await collection.primaryKeys());
                    lastKey = keyList[keyList.length - 1] ?? null;
                }
                hasMore = rows.length === tableChunkSize;
            }

            await writeSnapshotLine({
                type: 'table-end',
                table: summary.name,
            });

            progress.completedTables += 1;
            emitProgress(progress, reportProgress);
        }
        return fingerprint.digest();
    };

    try {
        assertCurrent?.();
        const exported = await snapshot(writer, onProgress);
        // Prove the streamed records equal one consistent database snapshot.
        // The validation sink performs no I/O: a stalled destination never
        // holds a database read lock or blocks chat persistence in other tabs.
        await db.transaction('r', db.tables, async tx => {
            // An abort stops the keepalive reads Dexie.waitFor uses to deliver
            // digest and Blob results. Reject inside the scope Dexie awaits.
            const native = tx.idbtrans;
            const aborted = new Promise<never>((_, reject) => {
                native.addEventListener('abort', () => {
                    reject(new Error('Backup verification was interrupted.', {
                        cause: native.error,
                    }));
                }, { once: true });
            });
            const verified = await Promise.race([snapshot(), aborted]);
            if (!exported.every((byte, index) => byte === verified[index])) {
                throw new Error(
                    'Workspace changed during export. Wait for current chat or sync activity to finish, then export again.'
                );
            }
        });
        // Even a sink that cannot roll back receives no valid terminal marker
        // when validation fails; the importer rejects its incomplete output.
        assertCurrent?.();
        await writeLine(writer, { type: 'end' });
        assertCurrent?.();
        await writer.close();
    } catch (error) {
        try {
            await writer.abort(error);
        } catch {
            // Preserve the original read, write, or finalization failure.
        }
        throw error;
    }
}

function isValidBackupFormat(
    format: string
): format is typeof WORKSPACE_BACKUP_FORMAT {
    return format === WORKSPACE_BACKUP_FORMAT;
}

function isValidBackupVersion(
    version: number
): version is typeof WORKSPACE_BACKUP_VERSION {
    return version === WORKSPACE_BACKUP_VERSION;
}

/**
 * `peekWorkspaceBackupMetadata`
 *
 * Purpose:
 * Reads the backup header metadata without importing the full file.
 */
export async function peekWorkspaceBackupMetadata(
    file: Blob
): Promise<WorkspaceBackupHeaderLine> {
    for await (const line of iterateLinesFromBlob(file)) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as WorkspaceBackupLine;
        if (parsed.type === 'meta') {
            if (
                !isValidBackupFormat(parsed.format) ||
                !isValidBackupVersion(parsed.version)
            ) {
                throw new Error('Unsupported backup format version.');
            }
            return parsed;
        }
    }
    throw new Error('Backup metadata not found.');
}

/**
 * `importWorkspaceStream`
 *
 * Purpose:
 * Imports a workspace backup stream into the provided Dexie database.
 *
 * Constraints:
 * - Throws when the backup targets a different DB name or newer schema
 */
export async function importWorkspaceStream({
    db,
    file,
    clearTables,
    overwriteValues,
    assertCurrent,
    onProgress,
}: {
    db: Or3DB;
    file: Blob;
    clearTables: boolean;
    overwriteValues: boolean;
    assertCurrent?: () => void;
    onProgress?: (progress: WorkspaceBackupProgress) => void;
}): Promise<void> {
    const portable = captureBackupPolicy();
    const lineIterator = iterateLinesFromBlob(file);
    const firstEntry = await lineIterator.next();
    if (firstEntry.done || !firstEntry.value) {
        throw new Error('Backup file is empty.');
    }
    const header = JSON.parse(firstEntry.value) as WorkspaceBackupHeaderLine;
    if (
        (header.type as string) !== 'meta' ||
        !isValidBackupFormat(header.format) ||
        !isValidBackupVersion(header.version)
    ) {
        throw new Error('Unsupported backup format header.');
    }

    if (header.databaseName !== db.name) {
        throw new Error('Backup targets a different database.');
    }
    if (header.databaseVersion > db.verno) {
        throw new Error('Backup requires a newer app version.');
    }

    const tableByName = new Map(db.tables.map((table) => [logicalStoreName(table.name), table]));
    const inboundMap = new Map(
        header.tables.map((table) => [table.name, table.inbound])
    );
    const expectedRowsByTable = new Map<string, number>();
    for (const table of header.tables) {
        if (
            !table.name ||
            !Number.isSafeInteger(table.rowCount) ||
            table.rowCount < 0 ||
            expectedRowsByTable.has(table.name) ||
            !tableByName.has(table.name)
        ) {
            throw new Error('Backup contains invalid table metadata.');
        }
        expectedRowsByTable.set(table.name, table.rowCount);
    }
    if (clearTables) validateBackupTables(db, new Set(expectedRowsByTable.keys()));

    for (const table of tableByName.values()) {
        if (expectedRowsByTable.has(logicalStoreName(table.name)) && !table.schema.primKey.keyPath) {
            throw new Error(`Backup table "${table.name}" requires an inline primary key.`);
        }
    }

    const progress: WorkspaceBackupProgress = {
        completedRows: 0,
        completedTables: 0,
        totalRows: header.tables.reduce((sum, t) => sum + t.rowCount, 0),
        totalTables: header.tables.length,
    };
    emitProgress(progress, onProgress);

    const handleConflict = async <T>(
        tableName: string,
        operation: () => Promise<T>
    ) => {
        try {
            return await operation();
        } catch (error) {
            if (error instanceof Dexie.BulkError) {
                const failureCount = error.failures.length;
                const firstFailure = error.failures[0];
                const detail = firstFailure
                    ? ` Example: ${String(
                          firstFailure instanceof Error
                              ? firstFailure.message
                              : firstFailure
                      )}`
                    : '';
                const message = `Import hit ${
                    failureCount || 'one or more'
                } key conflicts in table "${tableName}". Enable "Overwrite records on key conflict" or use Replace mode.`;
                const conflictError = new Error(`${message}${detail}`, {
                    cause: error,
                });
                throw conflictError;
            }
            throw error;
        }
    };

    await db.transaction('rw', db.tables, async tx => {
        getHookBridge(db).markSyncTransaction(tx);
        let currentTable: string | null = null;
        let sawEnd = false;
        const completedTables = new Set<string>();
        const importedRowsByTable = new Map<string, number>();
        let sourceKeys = new Set<string>();

        try {
            assertCurrent?.();
            if (clearTables) await clearLocalBackupTables(db, portable);

            for (;;) {
                const next = await Dexie.waitFor(lineIterator.next());
                assertCurrent?.();
                if (next.done) break;
                const raw = next.value.trim();
                if (!raw) continue;

                if (sawEnd) {
                    throw new Error(
                        'Backup contains trailing records after terminal marker.'
                    );
                }

                const entry = JSON.parse(raw) as WorkspaceBackupLine;

                if (entry.type === 'table-start') {
                    if (
                        currentTable ||
                        completedTables.has(entry.table) ||
                        !expectedRowsByTable.has(entry.table)
                    ) {
                        throw new Error(
                            `Invalid table start marker for "${entry.table}".`
                        );
                    }
                    currentTable = entry.table;
                    importedRowsByTable.set(entry.table, 0);
                    sourceKeys = new Set();
                    continue;
                }
                if (entry.type === 'table-end') {
                    if (!currentTable || entry.table !== currentTable) {
                        throw new Error(
                            `Invalid table end marker for "${entry.table}".`
                        );
                    }
                    const expectedRows =
                        expectedRowsByTable.get(currentTable) ?? 0;
                    const importedRows =
                        importedRowsByTable.get(currentTable) ?? 0;
                    if (importedRows !== expectedRows) {
                        throw new Error(
                            `Backup table "${currentTable}" expected ${expectedRows} rows but contained ${importedRows}.`
                        );
                    }
                    completedTables.add(currentTable);
                    currentTable = null;
                    progress.completedTables += 1;
                    emitProgress(progress, onProgress);
                    continue;
                }
                if (entry.type === 'rows') {
                    if (!currentTable || entry.table !== currentTable) {
                        throw new Error('Encountered rows before table start.');
                    }
                    if (!Array.isArray(entry.rows)) {
                        throw new Error(
                            `Invalid rows payload for table "${currentTable}".`
                        );
                    }
                    const table = tableByName.get(currentTable);
                    if (!table) {
                        throw new Error(
                            `Unknown table ${currentTable} in backup.`
                        );
                    }
                    const inbound = inboundMap.get(currentTable) ?? true;
                    const nextRowCount =
                        (importedRowsByTable.get(currentTable) ?? 0) +
                        entry.rows.length;
                    const expectedRows =
                        expectedRowsByTable.get(currentTable) ?? 0;
                    if (nextRowCount > expectedRows) {
                        throw new Error(
                            `Backup table "${currentTable}" contains more rows than declared.`
                        );
                    }
                    importedRowsByTable.set(currentTable, nextRowCount);
                    if (internalTables.has(currentTable)) continue;
                    const name = currentTable;
                    entry.rows = entry.rows.filter(raw => portable(name, inbound ? raw : (raw as { value?: unknown } | null)?.value));
                    // Use the actual table key path, never the header's claim.
                    // JSONL keys are numbers, strings, or arrays of those values.
                    // IndexedDB validation rejects missing/invalid identities; the
                    // serialized key distinguishes types and compound boundaries.
                    const keys: IndexableType[] = [];
                    for (const rawRow of entry.rows) {
                        const row = inbound ? rawRow : (rawRow as { value: unknown }).value;
                        if (!row || typeof row !== 'object') throw new Error(`Invalid row in table "${currentTable}".`);
                        const key: unknown = Dexie.getByKeyPath(row, table.schema.primKey.keyPath!);
                        try { indexedDB.cmp(key as IDBValidKey, key as IDBValidKey); }
                        catch { throw new Error(`Invalid primary key in backup table "${currentTable}".`); }
                        const identity = JSON.stringify(key);
                        if (sourceKeys.has(identity)) throw new Error(`Duplicate primary key in backup table "${currentTable}".`);
                        sourceKeys.add(identity);
                        validateBackupRow(name, row);
                        keys.push(key as IndexableType);
                    }
                    await checkBackupDestination(table, keys, portable);

                    let payload: Record<string, unknown>[];
                    if (currentTable === 'file_blobs') {
                        if (!inbound) throw new Error('Invalid file blob key format.');
                        const typedRows = entry.rows as Array<{
                            hash: string;
                            blob: { data: string; type: string };
                        }>;
                        const decoded: Array<{ hash: string; blob: Blob }> = [];
                        for (const row of typedRows) {
                            const blob = base64ToBlob(row.blob);
                            await Dexie.waitFor(validateBackupBlob(row.hash, blob));
                            decoded.push({ hash: row.hash, blob });
                        }
                        payload = decoded;
                    } else if (inbound) {
                        payload = entry.rows as Record<string, unknown>[];
                    } else {
                        // Tuple backups still write by the validated inline key, not the tuple key.
                        const tuples = entry.rows as Array<{ value: Record<string, unknown> }>;
                        payload = tuples.map((tuple) => tuple.value);
                    }

                    if (overwriteValues) {
                        await table.bulkPut(payload);
                    } else {
                        await handleConflict(currentTable, () => table.bulkAdd(payload));
                    }
                    progress.completedRows += inbound ? payload.length : entry.rows.length;
                    emitProgress(progress, onProgress);
                    continue;
                }

                if (entry.type === 'end') {
                    if (
                        currentTable ||
                        completedTables.size !== expectedRowsByTable.size
                    ) {
                        throw new Error(
                            'Backup ended before all declared tables were complete.'
                        );
                    }
                    sawEnd = true;
                    continue;
                }

                throw new Error('Backup contains an unsupported record type.');
            }

            if (db.tables.some(table => logicalStoreName(table.name) === 'sync_state')) await invalidateFirstBindEligibility(db);
            if (!sawEnd) {
                throw new Error(
                    'Backup is incomplete or truncated: terminal marker missing.'
                );
            }
        } finally {
            try {
                await Dexie.waitFor(lineIterator.return(undefined));
            } catch {
                // ignore iterator cleanup errors
            }
        }
        assertCurrent?.();
    });

    progress.completedRows = progress.totalRows;
    progress.completedTables = progress.totalTables;
    emitProgress(progress, onProgress);
}

async function* iterateLinesFromBlob(blob: Blob): AsyncGenerator<string> {
    const reader = blob
        .stream()
        // Substitution could turn damaged bytes into valid JSON and commit a lossy restore.
        .pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))
        .getReader();
    // A single record can contain a whole base64 file. Scan each decoded
    // chunk once and assemble the record only when its delimiter arrives.
    const fragments: string[] = [];
    let pendingLength = 0;
    try {
        for (;;) {
            const { value: chunk, done } = await reader.read();
            if (done) break;
            let start = 0;
            while (start < chunk.length) {
                const newline = chunk.indexOf('\n', start);
                const end = newline < 0 ? chunk.length : newline;
                pendingLength += end - start;
                if (pendingLength > MAX_IMPORT_LINE_CHARS) {
                    throw new Error('Backup record exceeds the supported line size.');
                }
                let line = chunk.slice(start, end);
                if (newline < 0) {
                    fragments.push(line);
                    break;
                }
                if (fragments.length) {
                    fragments.push(line);
                    line = fragments.join('');
                    fragments.length = 0;
                }
                pendingLength = 0;
                yield line.replace(/\r$/, '');
                start = newline + 1;
            }
        }
        if (pendingLength) {
            yield fragments.join('').replace(/\r$/, '');
        }
    } finally {
        reader.releaseLock();
    }
}
