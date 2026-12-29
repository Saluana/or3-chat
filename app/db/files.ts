/**
 * @module app/db/files
 *
 * Purpose:
 * Local file metadata and blob storage with deduplication and hook integration.
 *
 * Responsibilities:
 * - Deduplicate files by content hash
 * - Store file metadata and blobs in IndexedDB
 * - Emit hook actions and filters for file lifecycle events
 *
 * Non-responsibilities:
 * - Remote storage synchronization
 * - File rendering or UI workflows
 *
 * Hook Points:
 * - `db.files.create:filter:input`
 * - `db.files.create:action:before`
 * - `db.files.create:action:after`
 * - `db.files.get:filter:output`
 * - `db.files.refchange:action:after`
 * - `db.files.delete:action:soft:before`
 * - `db.files.delete:action:soft:after`
 * - `db.files.delete:action:hard:before`
 * - `db.files.delete:action:hard:after`
 * - `db.files.restore:action:before`
 * - `db.files.restore:action:after`
 *
 * @see docs/core-hook-map.md for hook conventions
 */
import { hasHeldHistoryResetForHashes } from '~/core/sync/sync-quarantine';
import { hasJournaledDraftAttachment } from './workspace-draft-recovery';
import { listDocumentDraftFileHashes } from '~/utils/documents/document-recovery';
import Dexie from 'dexie';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration } from './client';
import { useHooks } from '../core/hooks/useHooks';
import { parseOrThrow, nowSec, nextClock, getWriteTxTableNames } from './util';
import { FileMetaCreateSchema, FileMetaSchema, type FileMeta } from './schema';
import { computeFileHash } from '../utils/hash';
import { reportError, err, showWarningToast } from '../utils/errors';
import type {
    DbCreatePayload,
    DbDeletePayload,
    FileEntity,
    CoreHookPayloadMap,
} from '../core/hooks/hook-types';
import { useRuntimeConfig } from '#imports';
import {
    classifyFileBlob,
    classifyFileKind,
    normalizeFileMimeType,
    resolveStoredFileKind,
    type FileKind,
} from '~~/shared/files/file-kind';
import { parseDocumentFileHashes } from '~/utils/documents/document-content';
import { DEFAULT_FILE_POLICY, STATIC_FILE_CEILING } from '~~/shared/storage/file-policy';
import { getVerifiedFilePolicy, isCloudFileStorageConfigured, isCloudFileStorageEnabled, loadFilePolicy } from '~/core/storage/file-policy';
import { isGenerationStorageId, PendingCloudDeleteError } from '~/core/storage/generation';
import { usableFileBlob } from '~/core/storage/file-cache';
import { warmSelectedImage } from '~/utils/files/image-previews';
import { reclaimImagePreviewBytes } from './image-previews';
import { captureImageOwner } from '~/utils/files/image-originals';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getOfflineWorkspace } from '~/composables/auth/offline-workspace';

/** Capture the owner before extension callbacks can yield or switch workspaces. */
function captureFileWrite() {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const accountId = getLocalWorkspaceSession()?.user?.id;
    return { db, assertCurrent() {
        if (getDb() !== db || getWorkspaceGeneration() !== generation ||
            getLocalWorkspaceSession()?.user?.id !== accountId) {
            throw new Error('The workspace changed while updating files.');
        }
    } };
}

function assertFileUnchanged(current: FileMeta | undefined, expected: FileMeta | undefined): void {
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new Error('This file changed. Read it again before updating it.');
    }
}

/** Derived counts cannot authorize deletion; live ownership rows are authoritative. */
async function assertFilesUnreferenced(db: ReturnType<typeof getDb>, hashes: string[]): Promise<void> {
    if (await hasHeldHistoryResetForHashes(db, hashes)) throw new Error('Review saved changes from before server recovery before deleting attachment bytes.');
    const drafts = listDocumentDraftFileHashes(db.name);
    if (hashes.some(hash => drafts.has(hash))) throw new Error('This file is referenced by an unsaved document draft.');
    const targets = new Set(hashes);
    // Ownership includes every persisted hash, even beyond today's message limit.
    const retained = (row: { deleted?: boolean; file_hashes?: string | null }) =>
        !row.deleted && !!row.file_hashes && parseDocumentFileHashes(row.file_hashes).some(hash => targets.has(hash));
    if (await db.messages.filter(retained).first() || await db.posts.filter(retained).first()) {
        throw new Error('This file is still referenced by retained workspace content.');
    }
    // An unsent draft keeps its attachments only as hash references.
    if ((db as Partial<typeof db>).workspace_tab_drafts && await db.workspace_tab_drafts
        .filter((row: { draft?: { attachments?: Array<{ hash: string }> } | null }) => row.draft?.attachments?.some(attachment => targets.has(attachment.hash)) ?? false).first()) {
        throw new Error('This file is attached to an unsent draft. Send or discard the draft first.');
    }
    if ((db as Partial<typeof db>).workspace_draft_versions && await db.workspace_draft_versions.where('kind').equals('version')
        .filter((row: { kind: string; draft?: { attachments?: Array<{ hash: string }> } | null }) => row.kind === 'version' && (row.draft?.attachments?.some(attachment => targets.has(attachment.hash)) ?? false)).first()) {
        throw new Error('This file is attached to a saved draft version. Review it in chat Settings → Saved drafts and discard it there first.');
    }
    if ((db as Partial<typeof db>).workspace_draft_versions && await hasJournaledDraftAttachment(db, getActiveWorkspaceId() ?? 'local', targets)) {
        throw new Error('This file is attached to an unsaved draft. Send or discard the draft first.');
    }
}

// Default max file size (20MB) - can be overridden by config
const DEFAULT_MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;

function resolveConfiguredMaxFileSize(): number {
    try {
        const runtimeConfig = useRuntimeConfig();
        const candidate = Number(
            (runtimeConfig.public as { or3?: { limits?: { maxFileSizeBytes?: number } } }).or3
                ?.limits?.maxFileSizeBytes
        );
        if (Number.isFinite(candidate) && candidate > 0) {
            return Math.floor(candidate);
        }
    } catch {
        // Runtime config unavailable; keep fallback.
    }
    return DEFAULT_MAX_FILE_SIZE_BYTES;
}

function localStorageWarning() {
    try {
        const { or3 } = useRuntimeConfig().public as {
            or3?: { limits?: { localStorageQuotaMB?: number | string } };
        };
        const limit = Number(or3?.limits?.localStorageQuotaMB);
        if (limit > 0) return limit;
    } catch { /* Local DB calls can also run without a Nuxt context. */ }
}

// Get max file size from OR3 config
function getMaxFileSizeBytes(): number {
    return Math.min(STATIC_FILE_CEILING, resolveConfiguredMaxFileSize());
}

const FILE_TABLE = 'files';

/**
 * Metadata fields can be absent on rows created before the generic-file
 * rollout. Keep that legacy shape explicit so callers do not cast incomplete
 * records to the current FileMeta type.
 */
type LegacyFileMetaInput = {
    kind?: FileKind;
    mime_type?: string;
};

function toFileEntity(meta: FileMeta): FileEntity {
    return {
        hash: meta.hash,
        name: meta.name,
        mime: meta.mime_type,
        size: meta.size_bytes,
        // Rows written before the generic-file rollout have no `kind`. Derive
        // that legacy value from MIME metadata instead of defaulting them to
        // trusted image handling.
        kind: resolveStoredFileKind(meta),
        ref_count: meta.ref_count,
    };
}

export { resolveStoredFileKind } from '~~/shared/files/file-kind';

function applyFileEntityToMeta<
    T extends Record<string, unknown> & LegacyFileMetaInput,
>(
    meta: T,
    entity: Omit<FileEntity, 'kind'> & { kind?: FileEntity['kind'] }
): T {
    return {
        ...meta,
        hash: entity.hash,
        name: entity.name,
        mime_type: entity.mime,
        size_bytes: entity.size,
        kind: entity.kind ?? resolveStoredFileKind(meta),
        ref_count:
            entity.ref_count ?? (meta as { ref_count?: number }).ref_count,
    } as T;
}

function createFileDeletePayload(
    meta: FileMeta | undefined,
    hash: string
): DbDeletePayload<FileEntity> {
    const entity = meta
        ? toFileEntity(meta)
        : {
              hash,
              name: hash,
              mime: 'application/octet-stream',
              size: 0,
              kind: 'file' as const,
              ref_count: 0,
          };
    return {
        entity,
        id: entity.hash,
        tableName: FILE_TABLE,
    };
}

/** Hook-free reference update for callers owning an atomic write transaction. */
export async function changeFileRefRows(hash: string, delta: number, db = getDb(), restore = false,
    uploaded?: Pick<FileMeta, 'storage_id' | 'storage_provider_id'>) {
    // Dexie's declaration omits the absent outside-transaction case.
    const transaction = Dexie.currentTransaction as typeof Dexie.currentTransaction | undefined;
    if (!transaction || transaction.db !== db || transaction.mode !== 'readwrite')
        throw new Error('File references require their captured write transaction.');
    const meta = await db.file_meta.get(hash);
    if (!meta) return undefined;
    const reviving = restore && meta.deleted;
    if ((isGenerationStorageId(meta.storage_id) && (reviving || uploaded) && uploaded?.storage_id !== meta.storage_id) ||
        (isGenerationStorageId(uploaded?.storage_id) && meta.storage_id && uploaded.storage_id !== meta.storage_id)) {
        throw new Error('The Cloud file changed. Refresh before restoring it.');
    }
    const tombstone = reviving ? await db.tombstones.get(`file_meta:${hash}`) : undefined;
    const next = {
        ...meta,
        ...(uploaded && { storage_id: uploaded.storage_id, storage_provider_id: uploaded.storage_provider_id }),
        ...(reviving ? { deleted: false, deleted_at: undefined } : {}),
        kind: resolveStoredFileKind(meta),
        ref_count: Math.max(reviving ? 1 : 0, meta.ref_count + delta),
        updated_at: nowSec(),
        clock: nextClock(Math.max((meta as Partial<FileMeta>).clock ?? 0, tombstone?.clock ?? 0)),
    };
    await db.file_meta.put(next);
    const notification: CoreHookPayloadMap['db.files.refchange:action:after'][0] = {
        before: toFileEntity(meta), after: toFileEntity(next), delta,
    };
    return { row: next, notification };
}

export type FileRefNotification = CoreHookPayloadMap['db.files.refchange:action:after'][0];

/** Each live message owns its attachments independently, once per hash. */
export async function changeMessageFileRefs(db: ReturnType<typeof getDb>, messages: { file_hashes?: string | null }[], delta: 1 | -1) {
    const counts = new Map<string, number>();
    for (const message of messages) {
        for (const hash of new Set(parseDocumentFileHashes(message.file_hashes).filter(Boolean))) {
            counts.set(hash, (counts.get(hash) ?? 0) + delta);
        }
    }
    const changes: FileRefNotification[] = [];
    for (const [hash, count] of counts) {
        const changed = await changeFileRefRows(hash, count, db);
        if (changed) changes.push(changed.notification);
    }
    return changes;
}

/** Deliver committed reference changes; notification failures cannot undo writes. */
export async function notifyFileRefChanges(changes: FileRefNotification[]): Promise<void> {
    const hooks = useHooks();
    for (const change of changes) {
        try { await hooks.doAction('db.files.refchange:action:after', change); }
        catch (error) { console.warn('[files] References committed; notification failed', error); }
    }
}

/** Standalone reference update. Outer transactions use changeFileRefRows instead. */
async function changeRefCount(
    hash: string,
    delta: number,
    db = getDb()
): Promise<FileMeta | undefined> {
    const changed = await db.transaction(
        'rw',
        getWriteTxTableNames(db, 'file_meta'),
        () => changeFileRefRows(hash, delta, db)
    );
    if (changed) await notifyFileRefChanges([changed.notification]);
    return changed?.row;
}

/**
 * Purpose:
 * Create a file entry or reference an existing entry by hash.
 *
 * Behavior:
 * Computes a hash, increments ref count if it exists, or stores metadata and
 * blob data if it is new. Emits hooks during creation.
 *
 * Constraints:
 * - Enforces max file size limit.
 * - Requires browser APIs for blob hashing and storage.
 *
 * Large Cloud files commit directly from the selected disk file before publication;
 * `owner.onDirectUpload` runs when that upload starts.
 */
export async function createOrRefFile(
    file: Blob,
    name: string,
    owner?: {
        assertCurrent(): void;
        onDirectUpload?(): void;
        generatedMedia?: boolean;
        onVerifiedFile?(hash: string, file: Blob): void;
    }
): Promise<FileMeta> {
    return (await createOrRefFileWithStatus(file, name, owner)).meta;
}

export async function createOrRefFileWithStatus(
    file: Blob,
    name: string,
    owner?: Parameters<typeof createOrRefFile>[2]
): Promise<{ meta: FileMeta; created: boolean }> {
    const warning = localStorageWarning();
    const { db, assertCurrent } = captureFileWrite();
    const imageOwner = (file as Partial<Blob>).type?.startsWith('image/') ? captureImageOwner(db) : undefined;
    const assertCurrentDb = () => {
        owner?.assertCurrent();
        assertCurrent();
    };
    assertCurrentDb();
    async function releaseIfOwnerChanged(meta: FileMeta): Promise<void> {
        try { assertCurrentDb(); }
        catch (error) {
            await changeRefCount(meta.hash, -1, db);
            throw error;
        }
    }
    const dev = import.meta.dev;
    const hasPerf = typeof performance !== 'undefined';
    const markId =
        dev && hasPerf
            ? `filestore-${Date.now()}-${Math.random().toString(36).slice(2)}`
            : undefined;
    if (markId && hasPerf) performance.mark(`${markId}:start`);
    const offline = getOfflineWorkspace();
    const offlineWorkspaceId = offline && offline.workspaceId === getActiveWorkspaceId() && isCloudFileStorageConfigured()
        ? offline.workspaceId : null;
    const cloud = isCloudFileStorageEnabled();
    const queue = cloud || import.meta.client ? (await import('~/core/storage/transfer-queue')).getStorageTransferQueue() : null;
    const workspaceId = offlineWorkspaceId ?? queue?.getWorkspaceId();
    if (cloud && (!queue || !workspaceId)) throw new Error('Cloud storage is not ready. Please retry.');
    const policy = offlineWorkspaceId ? getVerifiedFilePolicy(offlineWorkspaceId)
        : cloud && workspaceId ? await loadFilePolicy(workspaceId) : undefined;
    assertCurrentDb();
    const localLimit = owner?.generatedMedia ? STATIC_FILE_CEILING : getMaxFileSizeBytes();
    const maxUploadBytes = offline ? Math.min(policy?.maxUploadBytes ?? Infinity, localLimit)
        : policy?.maxUploadBytes ?? localLimit;
    if (file.size > maxUploadBytes) throw err('ERR_FILE_TOO_LARGE', 'File exceeds the upload size limit.', { source: 'storage' });
    const direct = Boolean(!offline && policy && file.size > policy.maxCachedFileBytes);
    const queueContext = workspaceId && (cloud || offlineWorkspaceId)
        ? { db, workspaceId, accountId: offlineWorkspaceId ? offline?.userId : getLocalWorkspaceSession()?.user?.id,
            assertLocalUpload: offlineWorkspaceId ? assertCurrentDb : undefined } : null;
    // Only direct Cloud uploads require a File. Keep the original Blob for
    // local storage, hashing and the verified preview handoff.
    const upload = direct && owner?.generatedMedia && typeof File !== 'undefined' && !(file instanceof File)
        ? new File([file], name, { type: file.type }) : file;
    if (direct && !(typeof File !== 'undefined' && upload instanceof File)) {
        throw new Error('Save this large generated file to disk, then select it for Cloud upload.');
    }
    const browserStorage = typeof navigator === 'undefined'
        ? undefined : navigator.storage as Partial<StorageManager> | undefined;
    if (!direct && typeof browserStorage?.estimate === 'function') {
        const storage = await browserStorage.estimate();
        assertCurrentDb();
        let projected = (storage.usage ?? 0) + file.size;
        if (storage.quota && projected > storage.quota) {
            projected -= await reclaimImagePreviewBytes(db, projected - storage.quota, assertCurrentDb).catch(() => 0);
            assertCurrentDb();
        }
        if (storage.quota && projected > storage.quota) {
            throw new Error('Browser storage is full. Save your local originals before freeing space, or use Cloud upload.');
        }
        if (warning && projected > warning * 1024 * 1024) {
            showWarningToast('local-storage-warning', 'Local storage usage is high',
                `Estimated browser usage with this file exceeds ${warning} MiB.`);
        }
    }
    assertCurrentDb();
    const hooks = useHooks();
    const declaredMime = normalizeFileMimeType(file.type);
    let kind: FileKind = classifyFileKind(declaredMime);
    // A picker File may refer to a temporary photo rather than own its bytes.
    // Detach small, locally retained images before hashing or saving them.
    // Do not buffer the direct upload path or large originals here.
    const snapshotRaster = !direct && kind === 'image'
        && file.size <= DEFAULT_FILE_POLICY.maxCachedFileBytes
        && typeof File !== 'undefined' && file instanceof File;
    if (snapshotRaster) {
        const bytes = await file.arrayBuffer();
        assertCurrentDb();
        if (bytes.byteLength !== file.size) throw new Error('The selected image could not be read completely.');
        file = new Blob([bytes], { type: declaredMime });
    }
    const retainLocalBlob = async (hash: string) => {
        if (direct) return;
        const current = await db.file_blobs.get(hash);
        assertCurrentDb();
        // Reselecting identical, verified bytes can repair an old picker-backed copy.
        if (!current || (snapshotRaster && kind === 'image'
            && (current.blob instanceof File || current.blob.size !== file.size))) {
            await db.file_blobs.put({ ...current, hash, blob: file });
        }
    };
    let hash: string;
    if (kind === 'image') {
        const [computedHash, classification] = await Promise.all([
            computeFileHash(file),
            classifyFileBlob(file),
        ]);
        hash = computedHash;
        kind = classification.kind;
    } else {
        hash = await computeFileHash(file);
    }
    assertCurrentDb();
    const existing = await db.file_meta.get(hash);
    assertCurrentDb();
    if (existing) {
        let uploaded: FileMeta | undefined;
        if (direct) {
            owner?.onDirectUpload?.();
            if (existing.deleted && isGenerationStorageId(existing.storage_id)) {
                await requireDeleteSynced(existing.hash, db);
                assertCurrentDb();
            }
            uploaded = await queue!.uploadDirect(existing, upload, { db, workspaceId: workspaceId!, accountId: queueContext?.accountId }, assertCurrentDb);
            assertCurrentDb();
        } else if (existing.deleted && isGenerationStorageId(existing.storage_id)) {
            await reserveFileRestore(existing, db, assertCurrentDb);
            uploaded = existing;
        }
        // The supplied bytes have already been hashed. Metadata may have arrived
        // through sync before its original; preserve the original atomically with intake.
        const changed = await db.transaction('rw',
            getWriteTxTableNames(db, 'file_meta', { include: ['sync_quarantine', 'file_blobs', 'file_transfers'], includeTombstones: true }), async () => {
                assertCurrentDb();
                await retainLocalBlob(hash);
                const incremented = await changeFileRefRows(hash, 1, db, true, uploaded);
                if (incremented && !incremented.row.storage_id && !direct && queue && queueContext)
                    await queue.enqueue(hash, 'upload', queueContext);
                assertCurrentDb();
                return incremented;
            });
        if (changed) {
            if (imageOwner && kind === 'image' && changed.row.hash === hash)
                warmSelectedImage(db, changed.row, file, direct, imageOwner);
            await notifyFileRefChanges([changed.notification]);
        }
        const incremented = changed?.row;
        if (incremented) {
            await releaseIfOwnerChanged(incremented);
            if (incremented.hash === hash && incremented.size_bytes === file.size)
                owner?.onVerifiedFile?.(hash, file);
            if (import.meta.dev) {
                console.debug('[files] ref existing', {
                    hash: hash.slice(0, 8),
                    size: incremented.size_bytes,
                    ref_count: incremented.ref_count,
                });
            }
            if (markId && hasPerf) finalizePerf(markId, 'ref', file.size);
            return { meta: incremented, created: false };
        }
    }
    const mime = declaredMime;
    assertCurrentDb();
    // Basic image dimension extraction if image
    let width: number | undefined;
    let height: number | undefined;
    if (kind === 'image') {
        try {
            const bmp = await blobImageSize(file);
            width = bmp?.width;
            height = bmp?.height;
        } catch {
            // Silently ignore image dimension extraction failures
        }
    }
    assertCurrentDb();
    const baseCreate = {
        hash,
        name,
        mime_type: mime,
        kind,
        size_bytes: file.size,
        width,
        height,
        page_count: undefined,
    };
    const filteredEntity = await hooks.applyFilters(
        'db.files.create:filter:input',
        {
            hash,
            name,
            mime,
            size: file.size,
            kind,
            ref_count: 1,
        } as FileEntity
    );
    assertCurrentDb();
    const prepared = parseOrThrow(
        FileMetaCreateSchema,
        applyFileEntityToMeta(baseCreate, filteredEntity)
    );
    const meta = parseOrThrow(FileMetaSchema, prepared);
    const seededMeta = { ...meta, clock: nextClock(meta.clock) };

    let actionPayload: DbCreatePayload<FileEntity> = {
        entity: toFileEntity(seededMeta),
        tableName: FILE_TABLE,
    };

    let storedMeta: FileMeta | null = null;
    let createdNew = false;
    const referenceChanges: FileRefNotification[] = [];
    const wasCreated = (): boolean => createdNew;
    await hooks.doAction('db.files.create:action:before', actionPayload);
    let mergedMeta = parseOrThrow(FileMetaSchema, applyFileEntityToMeta(seededMeta, actionPayload.entity));
    if (direct) {
        owner?.onDirectUpload?.();
        mergedMeta = await queue!.uploadDirect(mergedMeta, upload, { db, workspaceId: workspaceId!, accountId: queueContext?.accountId }, assertCurrentDb);
    }
    assertCurrentDb();
    await db.transaction(
        'rw',
        getWriteTxTableNames(db, 'file_meta', { include: ['sync_quarantine', 'file_blobs', 'file_transfers'], includeTombstones: true }),
        async () => {
        // The initial lookup happens before image metadata/filter work. Recheck
        // under the write transaction so concurrent identical files increment
        // the single canonical row instead of overwriting each other at one.
        const concurrentExisting = await db.file_meta.get(hash);
        if (concurrentExisting) {
            assertCurrentDb();
            await retainLocalBlob(hash);
            const changed = (await changeFileRefRows(hash, 1, db, true, direct ? mergedMeta : undefined))!;
            referenceChanges.push(changed.notification);
            storedMeta = changed.row;
            if (!storedMeta.storage_id && !direct && queue && queueContext)
                await queue.enqueue(hash, 'upload', queueContext);
            assertCurrentDb();
            return;
        }
        // Commit metadata and original bytes together.
        assertCurrentDb();
        await Promise.all([
            db.file_meta.put(mergedMeta),
            ...(!direct ? [db.file_blobs.put({ hash: mergedMeta.hash, blob: file })] : []),
        ]);
        if (!mergedMeta.storage_id && !direct && queue && queueContext)
            await queue.enqueue(mergedMeta.hash, 'upload', queueContext);
        storedMeta = mergedMeta;
        createdNew = true;
        actionPayload = {
            entity: toFileEntity(mergedMeta),
            tableName: FILE_TABLE,
        };
    });
    // Both transaction branches set storedMeta before the write can commit.
    const finalMeta = storedMeta!;
    if (imageOwner && kind === 'image' && finalMeta.hash === hash)
        warmSelectedImage(db, finalMeta, file, direct, imageOwner);
    await notifyFileRefChanges(referenceChanges);
    if (wasCreated()) {
        try { await hooks.doAction('db.files.create:action:after', actionPayload); }
        catch (error) { console.warn('[files] File committed; notification failed', error); }
    }
    await releaseIfOwnerChanged(storedMeta!);
    if (finalMeta.hash === hash && finalMeta.size_bytes === file.size)
        owner?.onVerifiedFile?.(hash, file);
    if (import.meta.dev) {
        console.debug(wasCreated() ? '[files] created' : '[files] ref existing', {
            hash: finalMeta.hash.slice(0, 8),
            size: file.size,
            mime,
        });
    }
    if (markId && hasPerf) {
        finalizePerf(markId, wasCreated() ? 'create' : 'ref', file.size);
    }
    return { meta: finalMeta, created: createdNew };
}

/**
 * Purpose:
 * Fetch file metadata for a content hash.
 *
 * Behavior:
 * Reads metadata and applies output filters.
 *
 * Constraints:
 * - Returns undefined if the row is missing or filtered out.
 *
 * Non-Goals:
 * - Does not fetch blobs.
 */
export async function getFileMeta(hash: string, db = getDb()): Promise<FileMeta | undefined> {
    const hooks = useHooks();
    const meta = await db.file_meta.get(hash);
    if (!meta) return undefined;
    const entity = await hooks.applyFilters(
        'db.files.get:filter:output',
        toFileEntity(meta)
    );
    if (!entity) return undefined;
    return parseOrThrow(FileMetaSchema, applyFileEntityToMeta(meta, entity));
}

/**
 * Purpose:
 * Retrieve the binary blob for a content hash.
 *
 * Behavior:
 * Returns the stored blob if present. Unless localOnly is set, a cache miss
 * attempts to retrieve the original through the transfer queue.
 *
 * Constraints:
 * - May return undefined if blob is not available locally.
 *
 * Non-Goals:
 * - Does not guarantee a remote download.
 */
export async function getFileBlob(hash: string, db = getDb(), options?: { localOnly?: boolean; returnBeforeCache?: boolean }): Promise<Blob | undefined> {
    return options?.localOnly
        ? usableFileBlob(await db.file_blobs.get(hash), db)
        : ensureFileBlob(hash, db, options);
}

/**
 * Return a readable local original or retrieve it through the workspace queue.
 */
export async function ensureFileBlob(
    hash: string,
    db = getDb(),
    options?: { returnBeforeCache?: boolean }
): Promise<Blob | undefined> {
    const row = await db.file_blobs.get(hash);
    const local = await usableFileBlob(row, db);
    if (local) return local;
    if (!import.meta.client) return undefined;
    try {
        const { getStorageTransferQueue } = await import(
            '~/core/storage/transfer-queue'
        );
        if (getDb() !== db) throw new Error('workspace changed while reading file');
        const queue = getStorageTransferQueue();
        if (!queue) return undefined;
        const workspaceId = queue.getWorkspaceId();
        if (!workspaceId || getDb() !== db) return undefined;
        return await queue.ensureDownloadedBlob(hash, { db, workspaceId }, options);
    } catch (error) {
        const { isRecoverableTransferError } = await import(
            '~/core/storage/transfer-queue-support'
        );
        // Expected pre-commit / remote-gap races — no error telemetry.
        if (isRecoverableTransferError(error)) return undefined;
        reportError(error, {
            silent: true,
            tags: { domain: 'storage', stage: 'download' },
        });
        return undefined;
    }
}

/**
 * Purpose:
 * Soft delete a single file metadata row.
 *
 * Behavior:
 * Marks the row as deleted and updates timestamps with hook emission.
 *
 * Constraints:
 * - No-op if the file metadata does not exist.
 *
 * Non-Goals:
 * - Does not remove blobs from storage.
 */
export async function softDeleteFile(hash: string): Promise<void> {
    await softDeleteMany([hash]);
}

/** Mark live metadata deleted and return its hashes. Blob data remains available for restore. */
export function softDeleteMany(hashes: string[]): Promise<string[]> {
    return deleteFileRows(hashes, 'soft');
}

// A server that still sees live metadata will authorize a deduplication hit
// instead of reserving quota for the restore. Do not race a queued delete.
async function requireDeleteSynced(hash: string, db: ReturnType<typeof getDb>) {
    const pendingDelete = await db.pending_ops.where('[tableName+pk]').equals(['file_meta', hash])
        .filter(op => op.operation === 'delete' && op.status !== 'applied' && op.status !== 'discarded').first();
    if (pendingDelete) throw new PendingCloudDeleteError();
}

async function reserveFileRestore(meta: FileMeta, db: ReturnType<typeof getDb>, assertCurrent: () => void) {
    if (!isGenerationStorageId(meta.storage_id)) return;
    await requireDeleteSynced(meta.hash, db);
    const queue = (await import('~/core/storage/transfer-queue')).getStorageTransferQueue();
    assertCurrent();
    const workspaceId = queue?.getWorkspaceId();
    if (!isCloudFileStorageEnabled() || !queue || !workspaceId || workspaceId !== getActiveWorkspaceId()) {
        throw new Error('Connect to your Cloud workspace before restoring this file.');
    }
    await queue.reserveRestore(meta, { db, workspaceId, accountId: getLocalWorkspaceSession()?.user?.id }, assertCurrent);
}

/**
 * Purpose:
 * Restore soft deleted file metadata rows.
 *
 * Behavior:
 * Clears deleted flags and emits restore hooks.
 *
 * Constraints:
 * - Only affects rows currently marked deleted.
 *
 * Non-Goals:
 * - Does not restore missing blobs.
 *
 * @returns Hashes that were actually restored.
 */
export async function restoreMany(hashes: string[]): Promise<string[]> {
    const unique = Array.from(new Set(hashes.filter(Boolean)));
    if (!unique.length) return [];
    const hooks = useHooks();
    const { db, assertCurrent } = captureFileWrite();
    const metas = (await db.file_meta.bulkGet(unique)).filter((meta): meta is FileMeta => !!meta && meta.deleted === true);
    for (const meta of metas) {
        assertCurrent();
        await hooks.doAction('db.files.restore:action:before', toFileEntity(meta));
        await reserveFileRestore(meta, db, assertCurrent);
    }
    const repairQueue = metas.some(meta => !meta.storage_id) && isCloudFileStorageEnabled()
        ? (await import('~/core/storage/transfer-queue')).getStorageTransferQueue() : null;
    const workspaceId = repairQueue?.getWorkspaceId();
    const accountId = getLocalWorkspaceSession()?.user?.id;
    assertCurrent();
    const updates = await db.transaction('rw', getWriteTxTableNames(db, 'file_meta', {
        include: ['file_blobs', 'file_transfers'],
    }), async () => {
        const updates: FileMeta[] = [];
        for (const meta of metas) {
            const current = await db.file_meta.get(meta.hash);
            assertCurrent();
            assertFileUnchanged(current, meta);
            if (!meta.storage_id && repairQueue && workspaceId && accountId && workspaceId === getActiveWorkspaceId()) {
                // Check existing provenance before writing the new restore op.
                await repairQueue.repairRetainedUpload(meta.hash, { db, workspaceId, accountId }, true);
            }
            const tombstone = await db.tombstones.get(`file_meta:${meta.hash}`);
            updates.push({ ...meta, deleted: false, deleted_at: undefined, updated_at: nowSec(),
                // Older stored rows can lack a clock.
                clock: nextClock(Math.max((meta as Partial<FileMeta>).clock ?? 0, tombstone?.clock ?? 0)),
            });
        }
        await db.file_meta.bulkPut(updates);
        assertCurrent();
        return updates;
    });
    for (const meta of updates) {
        try { await hooks.doAction('db.files.restore:action:after', toFileEntity(meta)); }
        catch (error) { console.warn('[files] Restore committed; notification failed', error); }
    }
    return updates.map(meta => meta.hash);
}

/** Remove local metadata and blobs, including orphan blobs whose metadata is missing. */
export function hardDeleteMany(hashes: string[]): Promise<string[]> {
    return deleteFileRows(hashes, 'hard');
}

async function deleteFileRows(hashes: string[], kind: 'soft' | 'hard'): Promise<string[]> {
    const unique = Array.from(new Set(hashes.filter(Boolean)));
    if (!unique.length) return [];
    const hooks = useHooks();
    const { db, assertCurrent } = captureFileWrite();
    const rows = await db.file_meta.bulkGet(unique);
    const live = kind === 'soft' ? rows.filter((meta): meta is FileMeta => !!meta && !meta.deleted) : [];
    const targets = kind === 'soft' ? live.map(meta => meta.hash) : unique;
    const expected = kind === 'soft' ? live : rows;
    const payloads = targets.map((hash, index) => createFileDeletePayload(expected[index], hash));
    for (const payload of payloads) {
        assertCurrent();
        await hooks.doAction(`db.files.delete:action:${kind}:before`, payload);
    }
    assertCurrent();
    const include = ['sync_quarantine', ...(kind === 'hard' ? ['file_blobs'] : []),
        'posts', 'messages', 'workspace_tab_drafts', 'workspace_draft_versions'];
    await db.transaction('rw', getWriteTxTableNames(db, 'file_meta', { include, includeTombstones: true }), async () => {
        const current = await db.file_meta.bulkGet(targets);
        assertCurrent();
        for (let index = 0; index < targets.length; index++) assertFileUnchanged(current[index], expected[index]);
        await assertFilesUnreferenced(db, targets);
        if (kind === 'soft') {
            const now = nowSec();
            await db.file_meta.bulkPut(live.map(meta => ({
                ...meta, deleted: true, deleted_at: now, updated_at: now, clock: nextClock(meta.clock),
            })));
        } else {
            for (const hash of targets) {
                await db.file_meta.delete(hash);
                await db.file_blobs.delete(hash);
            }
        }
        assertCurrent();
    });
    for (const payload of payloads) {
        try { await hooks.doAction(`db.files.delete:action:${kind}:after`, payload); }
        catch (error) { console.warn('[files] Deletion committed; notification failed', error); }
    }
    return targets;
}

/**
 * Purpose:
 * Decrement a file reference count without deleting the file.
 *
 * Behavior:
 * Updates ref count and timestamps with hook emission.
 *
 * Constraints:
 * - Ref count is clamped to zero.
 *
 * Non-Goals:
 * - Does not garbage collect files when ref count reaches zero.
 */
export async function derefFile(hash: string): Promise<void> {
    await changeRefCount(hash, -1);
}

/**
 * Purpose:
 * Standardize file delete errors for reporting.
 *
 * Behavior:
 * Creates an `ERR_DB_WRITE_FAILED` error with file-specific tags.
 *
 * Constraints:
 * - Intended for internal error handling.
 *
 * Non-Goals:
 * - Does not report the error automatically.
 */
export function fileDeleteError(message: string, cause?: unknown) {
    return err('ERR_DB_WRITE_FAILED', message, {
        cause,
        tags: { domain: 'files', stage: 'delete' },
    });
}

/**
 * Purpose:
 * Internal API for adjusting file reference counts.
 *
 * Behavior:
 * Updates ref_count and emits ref change hooks inside a transaction.
 *
 * Constraints:
 * - Exported for composition and tests.
 *
 * Non-Goals:
 * - Does not validate file existence outside the transaction.
 */
export { changeRefCount };

// Lightweight image dimension extraction with timeout to prevent hung operations
const IMAGE_SIZE_TIMEOUT_MS = 5000; // 5s timeout

// Type for the image-like object we create
interface ImageLike {
    src: string;
    naturalWidth: number;
    naturalHeight: number;
    onload: (() => void) | null;
    onerror: (() => void) | null;
}

type ImageConstructor = new () => ImageLike;

function getImageConstructor(value: unknown): ImageConstructor | null {
    return typeof value === 'function' ? (value as ImageConstructor) : null;
}

async function blobImageSize(
    blob: Blob
): Promise<{ width: number; height: number } | undefined> {
    // Guard for non-browser environments where Image constructor is unavailable
    const imageCtor = getImageConstructor((globalThis as { Image?: unknown }).Image);
    if (!imageCtor) {
        return undefined;
    }

    return new Promise((resolve) => {
        const img: ImageLike = new imageCtor();
        let resolved = false;

        // Timeout to prevent hung operations from malformed images
        const timer = setTimeout(() => {
            if (!resolved) {
                resolved = true;
                URL.revokeObjectURL(img.src);
                resolve(undefined);
            }
        }, IMAGE_SIZE_TIMEOUT_MS);

        img.onload = () => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timer);
            const res = { width: img.naturalWidth, height: img.naturalHeight };
            URL.revokeObjectURL(img.src);
            resolve(res);
        };
        img.onerror = () => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timer);
            URL.revokeObjectURL(img.src);
            resolve(undefined);
        };
        img.src = URL.createObjectURL(blob);
    });
}

function finalizePerf(id: string, kind: 'create' | 'ref', bytes: number) {
    try {
        performance.mark(`${id}:end`);
        performance.measure(
            `file:${kind}:bytes=${bytes}`,
            `${id}:start`,
            `${id}:end`
        );
        // Intentionally omit console logging to keep production console clean.
        // The measure is still recorded for performance profiling tools.
    } catch {
        // Perf metric finalize is best-effort only
        reportError(err('ERR_INTERNAL', 'file perf finalize failed'), {
            silent: true,
            tags: { domain: 'files', stage: 'perf_finalize' },
        });
    }
}
