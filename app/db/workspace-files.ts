import { parseDocumentFileHashes } from '~/utils/documents/document-content';
import { policyNumber } from '../../shared/config/operator-policy';
import { PostSchema, type Post } from './schema';
import { createOrRefFile, changeRefCount, changeFileRefRows, notifyFileRefChanges, type FileRefNotification, getFileBlob } from './files';
import { FileOriginalUnavailableError, parseFileHashes } from './files-util';
import { getWriteTxTableNames, nextClock, nowSec } from './util';
import { useHooks } from '~/core/hooks/useHooks';
import { classifyFileKind } from '~~/shared/files/file-kind';
import { isValidHash } from '~/utils/hash';
import type { TipTapDocument } from '~/types/database';
import type { PluginFileLifecycle, PluginFileOperation, PluginSavedFile } from '@or3/plugin-sdk';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { assertExplorerQueueCapacity } from './explorer-admission';
import { workspaceRevision } from '~/utils/chat/workspace-items';
import {
    FILE_CATALOG_POST_TYPE, mergeWorkspaceItemMetadata, workspaceItemMetadata,
    type WorkspaceItemMetadata,
} from '~~/shared/posts/workspace-item';

const TEXT_BYTES = policyNumber('files.indexing.workspaceTextPrefixKiB', 64) * 1024;
type ExtractedText = { text: string; coverage: 'full' | 'prefix' | 'none'; indexed_bytes: number };

/** Decode a bounded prefix; stream mode retains an incomplete final code point. */
export async function extractWorkspaceFileText(blob: Blob, name: string): Promise<ExtractedText> {
    const unavailable: ExtractedText = { text: '', coverage: 'none', indexed_bytes: 0 };
    if (!/\.(txt|md|csv)$/iu.test(name)) return unavailable;
    try {
        const slice = blob.slice(0, TEXT_BYTES);
        const buffer = typeof slice.arrayBuffer === 'function' ? await slice.arrayBuffer()
            : await new Promise<ArrayBuffer>((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(reader.error);
                reader.onload = () => resolve(reader.result as ArrayBuffer);
                reader.readAsArrayBuffer(slice);
            });
        const prefix = blob.size > TEXT_BYTES;
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer, { stream: prefix });
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return unavailable;
        return { text, coverage: prefix ? 'prefix' : 'full', indexed_bytes: new TextEncoder().encode(text).byteLength };
    } catch { return unavailable; }
}

export function workspaceFileId(hash: string): string {
    if (!isValidHash(hash)) throw new Error('Invalid file hash.');
    // Preserve the exact storage key and existing catalog IDs, including bare MD5.
    return `workspace-file-${hash.replace(':', '-')}`;
}

const changed = () => Object.assign(new Error('This item changed. Read it again.'), { code: 'conflict' });

/** Bounded immutable metadata; originals and native document content stay out of events. */
export async function workspaceFileSnapshot(scope: WorkspaceOperationScope, post: Post): Promise<PluginSavedFile> {
    scope.assertCurrent();
    const hash = post.postType === FILE_CATALOG_POST_TYPE ? parseFileHashes(post.file_hashes)[0] : undefined;
    const meta = hash ? await scope.db.file_meta.get(hash) : undefined;
    scope.assertCurrent();
    const revision = await workspaceRevision(post);
    scope.assertCurrent();
    return Object.freeze({ id: post.id, workspaceId: scope.workspaceId,
        kind: post.postType === 'doc' ? 'document' : 'file', title: post.title, revision,
        trashed: workspaceItemMetadata(post.meta)?.trashed_at != null, deleted: !!post.deleted,
        file: meta ? Object.freeze({ id: meta.hash, name: meta.name, mimeType: meta.mime_type, size: meta.size_bytes }) : null,
        textCoverage: post.postType === 'doc' ? 'full' : workspaceItemMetadata(post.meta)?.text?.coverage ?? 'none' });
}

async function prepareFileChange(scope: WorkspaceOperationScope, operation: PluginFileOperation,
    before: Post | undefined, after: Post): Promise<PluginFileLifecycle> {
    const event = Object.freeze({ workspaceId: scope.workspaceId, operation,
        before: before ? await workspaceFileSnapshot(scope, before) : null,
        after: await workspaceFileSnapshot(scope, after) });
    const hooks = useHooks();
    const allowed = await hooks.applyFilters('workspace.files:filter:policy', true, event);
    scope.assertCurrent('write');
    if (allowed !== true) throw Object.assign(new Error('File change was rejected by policy.'), { code: 'permission-denied' });
    await hooks.doAction('workspace.files:action:before', event);
    scope.assertCurrent('write');
    return event;
}

async function notify(post: Post, events: readonly PluginFileLifecycle[] = []): Promise<void> {
    for (const event of events) {
        try { await useHooks().doAction('workspace.files:action:after', event); }
        catch (error) { console.warn('[files] Catalog committed; lifecycle notification failed', error); }
    }
    try {
        await useHooks().doAction('db.posts.upsert:action:after', {
            entity: post, tableName: 'posts',
        });
    } catch (error) { console.warn('[files] Catalog committed; notification failed', error); }
}

type CatalogOptions = { text?: ExtractedText; initialText?: ExtractedText; restore?: boolean; expected?: Post; recordingDurationMs?: number };

/** Atomically establish ownership without renaming an existing catalog entry. */
export function catalogWorkspaceFile(scope: WorkspaceOperationScope, hash: string, options: CatalogOptions = {}) {
    return saveCatalogFile(scope, hash, options);
}

async function saveCatalogFile(scope: WorkspaceOperationScope, hash: string, options: CatalogOptions,
    intake?: { consumed: boolean }): Promise<{ post: Post; duplicate: boolean; restored: boolean }> {
    scope.assertCurrent('write');
    const id = workspaceFileId(hash);
    const [meta, existing] = await Promise.all([scope.db.file_meta.get(hash), scope.db.posts.get(id)]);
    scope.assertCurrent('write');
    if (!meta || meta.deleted) throw new Error('This file is unavailable.');
    if (options.expected && JSON.stringify(existing) !== JSON.stringify(options.expected)) throw changed();
    if (existing && (existing.postType !== FILE_CATALOG_POST_TYPE || parseFileHashes(existing.file_hashes).join() !== hash)) {
        throw new Error('File catalog identity conflict.');
    }
    const state = workspaceItemMetadata(existing?.meta);
    mergeWorkspaceItemMetadata(existing?.meta, state ?? { version: 1, trashed_at: null });
    const restored = !!existing && (existing.deleted || state?.trashed_at != null) && options.restore === true;
    const markingRecording = options.recordingDurationMs !== undefined && state?.recording_duration_ms === undefined;
    if (existing && ((!restored && !options.text && !markingRecording) || (existing.deleted && !options.restore))) {
        await notify(existing);
        scope.assertCurrent();
        return { post: existing, duplicate: true, restored: false };
    }
    const text = options.text ?? (!existing ? options.initialText : undefined) ?? { text: existing?.content ?? '', coverage: state?.text?.coverage ?? 'none', indexed_bytes: state?.text?.indexed_bytes ?? 0 };
    const post = PostSchema.parse({ ...(existing ?? {}), id, title: existing?.title ?? meta.name,
        postType: FILE_CATALOG_POST_TYPE, content: text.text, file_hashes: JSON.stringify([hash]),
        meta: mergeWorkspaceItemMetadata(existing?.meta, { ...state, version: 1,
            ...(markingRecording ? { recording_duration_ms: options.recordingDurationMs } : {}),
            trashed_at: restored ? null : state?.trashed_at ?? null,
            text: { coverage: text.coverage, indexed_bytes: text.indexed_bytes } }),
        created_at: existing?.created_at ?? nowSec(), updated_at: nowSec(), deleted: false, clock: nextClock(existing?.clock) });
    // Await extension code outside Dexie transactions, then compare again under the write lock.
    const event = await prepareFileChange(scope, restored ? 'restore' : existing ? 'index' : 'import', existing, post);
    const referenceChanges: FileRefNotification[] = [];
    const result = await scope.db.transaction('rw', getWriteTxTableNames(scope.db, ['posts', 'file_meta']), async () => {
        const [current, currentMeta] = await Promise.all([scope.db.posts.get(id), scope.db.file_meta.get(hash)]);
        scope.assertCurrent('write');
        if (!currentMeta || currentMeta.deleted) throw new Error('This file is unavailable.');
        if (JSON.stringify(current) !== JSON.stringify(existing)) {
            // Concurrent identical intake establishes one owner and retains its chosen title.
            if (!options.expected && !existing && current && !current.deleted && current.postType === FILE_CATALOG_POST_TYPE
                && parseFileHashes(current.file_hashes).join() === hash && workspaceItemMetadata(current.meta)?.trashed_at === null) {
                return { post: current, duplicate: true, restored: false, committed: false };
            }
            throw changed();
        }
        // Transfer an import's temporary reference with the catalog row. A
        // restored Trash entry already owns its bytes, so release the extra.
        const delta = Number(!existing || existing.deleted) - Number(!!intake);
        if (delta) {
            const changed = await changeFileRefRows(hash, delta, scope.db);
            if (changed) referenceChanges.push(changed.notification);
        }
        scope.assertCurrent('write');
        await scope.db.posts.put(post);
        scope.assertCurrent('write');
        return { post, duplicate: !!existing, restored, committed: true };
    });
    if (intake && result.committed) intake.consumed = true;
    // An ordinary import may have won the first insert. Apply the recorder's
    // metadata to that exact revision through the usual policy and write checks.
    if (!result.committed && markingRecording && workspaceItemMetadata(result.post.meta)?.recording_duration_ms === undefined) {
        return saveCatalogFile(scope, hash, { expected: result.post, recordingDurationMs: options.recordingDurationMs }, intake);
    }
    await notifyFileRefChanges(referenceChanges);
    await notify(result.post, result.committed ? [event] : []);
    scope.assertCurrent();
    return { post: result.post, duplicate: result.duplicate, restored: result.restored };
}

export async function importWorkspaceFile(scope: WorkspaceOperationScope, blob: Blob, name: string,
    options: { onDirectUpload?(): void; recordingDurationMs?: number; generatedMedia?: boolean;
        onVerifiedFile?(hash: string, file: Blob): void } = {}) {
    scope.assertCurrent('write');
    if (!name.trim()) throw new Error('Enter a filename.');
    const filtered = await useHooks().applyFilters('files.attach:filter:input', {
        file: blob as File, name, mime: blob.type, size: blob.size, kind: classifyFileKind(blob.type),
    });
    scope.assertCurrent('write');
    if (filtered === false) throw new Error('File upload was rejected by policy.');
    if (options.recordingDurationMs !== undefined && filtered.file !== blob) {
        throw new Error('A file filter changed the recording. The original could not be saved.');
    }
    const generatedMedia = options.generatedMedia && filtered.file === blob;
    blob = filtered.file; name = filtered.name;
    if (!name.trim()) throw new Error('Enter a filename.');
    const text = await extractWorkspaceFileText(blob, name);
    scope.assertCurrent('write');
    const meta = await createOrRefFile(blob, name, {
        assertCurrent: () => scope.assertCurrent('write'),
        generatedMedia,
        onDirectUpload: options.onDirectUpload,
        onVerifiedFile: options.onVerifiedFile,
    });
    // Only a failed or duplicate intake has no catalog commit to take its reference.
    const intake = { consumed: false };
    try {
        scope.assertCurrent('write');
        return await saveCatalogFile(scope, meta.hash, {
            restore: true, recordingDurationMs: options.recordingDurationMs, initialText: text,
        }, intake);
    } finally {
        if (!intake.consumed) await changeRefCount(meta.hash, -1, scope.db);
    }
}

export async function enableWorkspaceFileText(scope: WorkspaceOperationScope, id: string, revision: string): Promise<Post> {
    scope.assertCurrent('write');
    const post = await scope.db.posts.get(id);
    scope.assertCurrent('write');
    if (!post || post.deleted || post.postType !== FILE_CATALOG_POST_TYPE || workspaceItemMetadata(post.meta)?.trashed_at != null) throw new Error('This file is unavailable.');
    if (await workspaceRevision(post) !== revision) throw changed();
    scope.assertCurrent('write');
    const hashes = parseFileHashes(post.file_hashes);
    if (hashes.length !== 1) throw new Error('Invalid file catalog reference.');
    const meta = await scope.db.file_meta.get(hashes[0]!);
    scope.assertCurrent('write');
    if (!meta || meta.deleted) throw new Error('This file is unavailable.');
    const blob = await getFileBlob(meta.hash, scope.db);
    scope.assertCurrent('write');
    if (!blob) throw new FileOriginalUnavailableError();
    const text = await extractWorkspaceFileText(blob, meta.name);
    scope.assertCurrent('write');
    return (await catalogWorkspaceFile(scope, meta.hash, { text, expected: post })).post;
}

export async function updateWorkspaceFile(scope: WorkspaceOperationScope, id: string, revision: string,
    changes: { title?: string; trashed?: boolean }, options?: { explorerBulk?: boolean }): Promise<Post> {
    scope.assertCurrent('write');
    if (changes.trashed === true || changes.title !== undefined) {
        const { settleWorkspaceDocumentEditors } = await import('~/composables/documents/useDocumentEditorSessions');
        const candidate = await scope.db.posts.get(id);
        scope.assertCurrent('write');
        if (candidate?.postType === 'doc') await settleWorkspaceDocumentEditors(id, scope.db);
        scope.assertCurrent('write');
    }
    const base = await scope.db.posts.get(id);
    scope.assertCurrent('write');
    if (!base || base.deleted || ![FILE_CATALOG_POST_TYPE, 'doc'].includes(base.postType)) throw new Error('This item is unavailable.');
    if (await workspaceRevision(base) !== revision) throw changed();
    scope.assertCurrent('write');
    if (changes.title !== undefined && (!changes.title.trim() || changes.title.length > 500)) throw new Error('Enter a title of at most 500 characters.');
    const documents = base.postType === 'doc' && changes.title !== undefined ? await import('./documents') : null;
    const documentUpdate = documents && await documents.prepareDocumentUpdate(base, { title: changes.title!.trim() });
    scope.assertCurrent('write');
    if (documentUpdate && (documentUpdate.row.id !== id || documentUpdate.row.postType !== 'doc' || documentUpdate.row.deleted)) {
        throw new Error('A document hook changed the operation target.');
    }
    const state: WorkspaceItemMetadata = workspaceItemMetadata(base.meta) ?? { version: 1, trashed_at: null };
    const post = PostSchema.parse({ ...(documentUpdate?.row ?? base), title: documentUpdate?.row.title ?? changes.title?.trim() ?? base.title,
        meta: mergeWorkspaceItemMetadata(base.meta, { ...state,
            trashed_at: changes.trashed === undefined ? state.trashed_at : changes.trashed ? nowSec() : null }),
        updated_at: documentUpdate?.row.updated_at ?? nowSec(), clock: documentUpdate?.row.clock ?? nextClock(base.clock) });
    const events: PluginFileLifecycle[] = [];
    if (changes.title !== undefined) events.push(await prepareFileChange(scope, 'rename', base, post));
    if (changes.trashed !== undefined) events.push(await prepareFileChange(scope, changes.trashed ? 'trash' : 'restore', base, post));
    const editorSessions = documentUpdate ? await import('~/composables/documents/useDocumentEditorSessions') : null;
    scope.assertCurrent('write');
    const lease = editorSessions?.leaseWorkspaceDocumentEditors(id, scope.db, {
        title: base.title, content: JSON.parse(base.content) as TipTapDocument,
    });
    // Document hooks can replace images during a rename.
    const syncRefs = post.file_hashes !== base.file_hashes ? documents?.syncDocumentFileRefRows : undefined;
    try {
        const tables = getWriteTxTableNames(scope.db, syncRefs ? ['posts', 'file_meta'] : 'posts');
        const refs = await scope.db.transaction('rw', tables, async () => {
            const current = await scope.db.posts.get(id);
            scope.assertCurrent('write');
            if (JSON.stringify(current) !== JSON.stringify(base)) throw changed();
            if (options?.explorerBulk) await assertExplorerQueueCapacity(scope, 1);
            await scope.db.posts.put(post);
            const changes = syncRefs && await syncRefs(scope.db, base, post);
            scope.assertCurrent('write');
            return changes;
        });
        // Update mounted buffers before notification hooks can trigger another save.
        lease?.accept(post);
        if (refs?.length) await notifyFileRefChanges(refs);
        if (documentUpdate) {
            try { await documentUpdate.afterCommit(); }
            catch (error) { console.warn('[files] Document renamed; notification failed', error); }
        }
        await notify(post, events);
        scope.assertCurrent();
        return post;
    } finally { lease?.release(); }
}

/** Remove item ownership, never original bytes or retained history. */
export async function removeWorkspaceFile(scope: WorkspaceOperationScope, id: string, revision: string): Promise<void> {
    scope.assertCurrent('write');
    const base = await scope.db.posts.get(id);
    scope.assertCurrent('write');
    if (!base || base.deleted || ![FILE_CATALOG_POST_TYPE, 'doc'].includes(base.postType)) throw new Error('This item is unavailable.');
    if (workspaceItemMetadata(base.meta)?.trashed_at == null) throw new Error('Move this entry to Trash before removing it.');
    if (await workspaceRevision(base) !== revision) throw changed();
    scope.assertCurrent('write');
    const hashes = base.postType === 'doc' ? parseDocumentFileHashes(base.file_hashes) : parseFileHashes(base.file_hashes);
    if (base.postType === FILE_CATALOG_POST_TYPE && hashes.length !== 1) throw new Error('Invalid file catalog reference.');
    const removed = PostSchema.parse({ ...base, deleted: true, updated_at: nowSec(), clock: nextClock(base.clock) });
    const event = await prepareFileChange(scope, 'remove', base, removed);
    const referenceChanges: FileRefNotification[] = [];
    await scope.db.transaction('rw', getWriteTxTableNames(scope.db, ['posts', 'file_meta'], { includeTombstones: true }), async () => {
        const current = await scope.db.posts.get(id);
        scope.assertCurrent('write');
        if (JSON.stringify(current) !== JSON.stringify(base)) throw changed();
        await scope.db.posts.put(removed);
        for (const hash of new Set(hashes)) {
            const changed = await changeFileRefRows(hash, -1, scope.db);
            if (changed) referenceChanges.push(changed.notification);
            scope.assertCurrent('write');
        }
        scope.assertCurrent('write');
    });
    await notifyFileRefChanges(referenceChanges);
    await notify(removed, [event]);
    scope.assertCurrent();
}
