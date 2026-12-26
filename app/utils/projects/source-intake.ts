import { emitWorkspaceAction } from '~/core/hooks/workspace-actions';
import { policyNumber } from '~~/shared/config/operator-policy';
import { createOrRefFile, getFileBlob, changeRefCount } from '~/db/files';
import {
    importWorkspaceFile,
    catalogWorkspaceFile,
} from '~/db/workspace-files';
import {
    saveProjectSource,
    prepareProjectRecordRemoval,
    prepareProjectSourceWrite,
    readProjectWorkspace,
    deleteProjectRecord,
    type ProjectRecord,
} from '~/db/project-workspace';
import { newId, nowSec } from '~/db/util';
import { workspaceRevision } from '~/utils/chat/workspace-items';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { ProjectSourceSchema, PROJECT_POST_TYPES, readPersistedProjectRecord } from '~~/shared/projects/workspace';
import type {
    ProjectSource,
    SourceRevision,
} from '~~/shared/projects/workspace';
import { parseFileHashes } from '~/db/files-util';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { isSupportedRasterMimeType } from '~~/shared/files/file-kind';

interface ProjectUploadOptions {
    background?: boolean;
    /** Captured owner for extraction that outlives the cancellable binding. */
    backgroundScope?: WorkspaceOperationScope;
}

type Extraction =
    | {
          ok: true;
          text: string;
          partial: boolean;
          locations: SourceRevision['locations'];
      }
    | { ok: false; error: string };
async function extract(
    blob: Blob,
    name: string,
    signal: AbortSignal,
): Promise<Extraction> {
    signal.throwIfAborted();
    const maxInputMiB = policyNumber('files.indexing.projectInputMaxMiB', 20);
    const timeoutMs = policyNumber('files.indexing.projectTimeoutMs', 30_000);
    if (blob.size > maxInputMiB * 1024 * 1024)
        return {
            ok: false,
            error: `Extractable uploads are limited to ${maxInputMiB} MiB.`,
        };
    const bytes = await blob.arrayBuffer();
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const worker = new Worker(
            new URL(
                '../../workers/project-extraction.worker.ts',
                import.meta.url,
            ),
            { type: 'module' },
        );
        const finish = () => {
            clearTimeout(timeout);
            signal.removeEventListener('abort', abort);
            worker.terminate();
        };
        const abort = () => {
            finish();
            reject(new DOMException('Extraction cancelled', 'AbortError'));
        };
        const timeout = setTimeout(() => {
            finish();
            resolve({
                ok: false,
                error: `Extraction exceeded ${timeoutMs / 1000} seconds. Retry or use a smaller document.`,
            });
        }, timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = (event: MessageEvent<Extraction | null | undefined>) => {
            // PDF.js also emits its worker protocol's readiness message on this port.
            // Only our extraction result can complete the intake operation.
            if (typeof event.data?.ok !== 'boolean') return;
            finish();
            resolve(event.data);
        };
        worker.onerror = () => {
            finish();
            resolve({
                ok: false,
                error: 'Could not read this file. Try adding it again.',
            });
        };
        worker.postMessage({
            bytes, name,
            maxText: policyNumber('files.indexing.projectExtractedTextMaxMiB', 2) * 1024 * 1024,
            maxInputMiB,
            maxPages: policyNumber('files.indexing.projectPdfMaxPages', 200),
        }, [bytes]);
    });
}

export async function addProjectUpload(
    scope: WorkspaceOperationScope,
    projectId: string,
    file: File,
    replace?: ProjectRecord<ProjectSource>,
    options: ProjectUploadOptions = {},
): Promise<ProjectRecord<ProjectSource>> {
    scope.assertCurrent('write');
    // Attachment filters can replace the picker File. Only the bytes that
    // actually passed canonical intake are safe to send to the extractor.
    let accepted: { hash: string; blob: Blob } | undefined;
    const imported = await importWorkspaceFile(scope, file, file.name, {
        onVerifiedFile(hash, blob) { accepted = { hash, blob }; },
    });
    scope.assertCurrent('write');
    const hash = parseFileHashes(imported.post.file_hashes)[0]!;
    const meta = await scope.db.file_meta.get(hash);
    scope.assertCurrent('write');
    const findExisting = async () => {
        const workspace = await readProjectWorkspace(scope.db, projectId);
        scope.assertCurrent('write');
        return workspace.sources.find(source => source.value.item_id === imported.post.id ||
            source.value.revisions.some(revision => revision.original_hash === hash));
    };
    const existing = await findExisting();
    if (!replace && existing) return existing;
    const revision: SourceRevision = {
        id: newId(),
        item_id: imported.post.id,
        original_hash: hash,
        created_at: nowSec(),
        status: meta?.kind === 'image' && isSupportedRasterMimeType(meta.mime_type) ? 'ready' : 'processing',
        coverage: 'none',
        locations: [],
    };
    let saved: ProjectRecord<ProjectSource>;
    try {
        saved = await saveProjectSource(
            scope,
            projectId,
            {
                version: 1,
                item_id:
                    revision.status === 'ready'
                        ? imported.post.id
                        : (replace?.value.item_id ?? imported.post.id),
                kind: 'file',
                title: replace?.value.title ?? imported.post.title,
                mode: replace?.value.mode ?? 'relevant',
                current_revision_id:
                    revision.status === 'ready'
                        ? revision.id
                        : (replace?.value.current_revision_id ?? revision.id),
                revisions: [...(replace?.value.revisions ?? []), revision],
            },
            replace?.row.id,
            replace?.row ?? null,
        );
    } catch (error) {
        // The transaction refuses duplicate bindings. A concurrent intake of
        // these same bytes may have won since the initial read; reuse its row.
        if (!replace) {
            const concurrent = await findExisting();
            if (concurrent) return concurrent;
        }
        throw error;
    }
    if (revision.status === 'ready') return saved;
    if (options.background) {
        // The Processing lease makes an interrupted extraction retryable.
        const background = options.backgroundScope ?? scope;
        const sameOwner = background.db === scope.db && background.subject === scope.subject &&
            background.generation === scope.generation && background.workspaceId === scope.workspaceId;
        void processSource(background, projectId, saved, revision.id, sameOwner ? accepted : undefined).catch((error) =>
            console.warn('[projects] Source bound; background extraction failed', error));
        return saved;
    }
    return processSource(scope, projectId, saved, revision.id, accepted);
}

export async function processProjectSource(
    scope: WorkspaceOperationScope,
    projectId: string,
    source: ProjectRecord<ProjectSource>,
    revisionId = source.value.current_revision_id,
): Promise<ProjectRecord<ProjectSource>> {
    return processSource(scope, projectId, source, revisionId);
}

async function processSource(
    scope: WorkspaceOperationScope,
    projectId: string,
    source: ProjectRecord<ProjectSource>,
    revisionId: string,
    accepted?: { hash: string; blob: Blob },
): Promise<ProjectRecord<ProjectSource>> {
    let current = source.value.revisions.find((r) => r.id === revisionId)!;
    if (!current.original_hash)
        throw new Error('Source original is unavailable.');
    const originalHash = current.original_hash;
    scope.assertCurrent('write');
    // A fresh clock fences older worker completions and refreshes the bounded
    // Processing lease on retries, including retained historical revisions.
    current = { ...current, status: 'processing', processing_started_at: nowSec() };
    source = await saveProjectSource(scope, projectId, { ...source.value,
        revisions: source.value.revisions.map(revision => revision.id === revisionId ? current : revision),
    }, source.row.id, source.row);
    const meta = await scope.db.file_meta.get(originalHash);
    scope.assertCurrent('write');
    const blob = !meta || meta.deleted ? undefined :
        accepted?.hash === originalHash && accepted.blob.size === meta.size_bytes
            ? accepted.blob : await getFileBlob(originalHash, scope.db);
    scope.assertCurrent('write');
    let result: Extraction =
        !meta || !blob
            ? {
                  ok: false,
                  error: 'Original unavailable offline. Connect and retry.',
              }
            : await extract(blob, meta.name, scope.signal);
    scope.assertCurrent('write');
    if (result.ok && !result.text.trim())
        result = { ok: false, error: 'This file has no readable text.' };
    let textHash: string | undefined;
    try {
        if (result.ok) {
            const textFile = await createOrRefFile(
                new Blob([result.text], { type: 'text/plain' }),
                `${source.value.title}.extracted.txt`,
                { assertCurrent: () => scope.assertCurrent('write') },
            );
            textHash = textFile.hash;
        }
        const next: SourceRevision = result.ok
            ? {
                  ...current,
                  processing_started_at: undefined,
                  text_hash: textHash,
                  status: result.partial ? 'partial' : 'ready',
                  error: undefined,
                  coverage: result.partial ? 'prefix' : 'full',
                  locations: result.locations,
              }
            : {
                  ...current,
                  processing_started_at: undefined,
                  status: 'failed',
                  coverage: 'none',
                  error: result.error.slice(0, 500),
              };
        const saved = await saveProjectSource(
            scope,
            projectId,
            {
                ...source.value,
                ...(result.ok &&
                (current.id === source.value.current_revision_id ||
                    current.id === source.value.revisions.at(-1)?.id)
                    ? {
                          current_revision_id: current.id,
                          item_id: current.item_id ?? source.value.item_id,
                      }
                    : {}),
                revisions: source.value.revisions.map((r) =>
                    r.id === current.id ? next : r,
                ),
            },
            source.row.id,
            source.row,
        );
        emitWorkspaceAction(['project.source:action:processed', { workspaceId: scope.workspaceId, projectId,
            sourceId: saved.row.id, revisionId, status: next.status as 'ready' | 'partial' | 'failed' }]);
        if (result.ok) {
            const catalog = await scope.db.posts.get(
                current.item_id ?? source.value.item_id,
            );
            if (catalog && !catalog.deleted)
                try {
                    await catalogWorkspaceFile(scope, originalHash, {
                        expected: catalog,
                        text: {
                            text: result.text.slice(0, 16000),
                            coverage:
                                result.text.length > 16000 || result.partial
                                    ? 'prefix'
                                    : 'full',
                            indexed_bytes: new TextEncoder().encode(
                                result.text.slice(0, 16000),
                            ).byteLength,
                        },
                    });
                } catch (error) {
                    console.warn(
                        '[projects] Extraction saved; catalog indexing failed',
                        error,
                    );
                }
        }
        return saved;
    } finally {
        if (textHash) await changeRefCount(textHash, -1, scope.db);
    }
}

export async function addProjectDocument(
    scope: WorkspaceOperationScope,
    projectId: string,
    documentId: string,
) {
    const post = await scope.db.posts.get(documentId);
    scope.assertCurrent('write');
    if (!post || post.postType !== 'doc' || !isVisibleWorkspaceItem(post))
        throw new Error('This document is unavailable.');
    const existing = (
        await readProjectWorkspace(scope.db, projectId)
    ).sources.find((source) => source.value.item_id === documentId);
    if (existing) return existing;
    const revision = await workspaceRevision(post);
    return saveProjectSource(scope, projectId, {
        item_id: documentId,
        kind: 'document',
        title: post.title,
        mode: 'relevant',
        current_revision_id: revision,
        revisions: [
            {
                id: revision,
                status: 'ready',
                coverage: 'full',
                created_at: nowSec(),
            },
        ],
    });
}

/**
 * Remove an item's Knowledge binding when the item leaves the project, so its
 * content stops feeding the project's chats. No-op when it has none.
 */
export async function removeProjectKnowledge(
    scope: WorkspaceOperationScope,
    projectId: string,
    itemId: string,
) {
    const binding = (await readProjectWorkspace(scope.db, projectId)).sources
        .find((source) => source.value.item_id === itemId);
    scope.assertCurrent('write');
    if (binding) await deleteProjectRecord(scope, projectId, binding.row);
}

export async function addExistingProjectFile(
    scope: WorkspaceOperationScope,
    projectId: string,
    itemId: string,
    options: ProjectUploadOptions = {},
) {
    const item = await scope.db.posts.get(itemId);
    if (!item || item.postType !== 'or3:file' || !isVisibleWorkspaceItem(item))
        throw new Error('Saved file unavailable.');
    const hash = parseFileHashes(item.file_hashes)[0];
    if (!hash) throw new Error('Original unavailable.');
    const meta = await scope.db.file_meta.get(hash);
    const blob = await getFileBlob(hash, scope.db);
    scope.assertCurrent('write');
    if (!meta || meta.deleted || !blob)
        throw new Error('Original unavailable offline.');
    return addProjectUpload(
        scope,
        projectId,
        new File([blob], meta.name, { type: meta.mime_type }),
        undefined,
        options,
    );
}

// Prepare file access and revision hashing before acquiring the membership
// write lock. The source save joins that lock and owns reference accounting.
export async function prepareProjectKnowledgeChange(
    scope: WorkspaceOperationScope,
    projectId: string,
    itemId: string,
    remove: boolean,
) {
    const readBindings = () => scope.db.posts.where('[postType+title]')
        .equals([PROJECT_POST_TYPES.source, projectId])
        .filter(row => !row.deleted && readPersistedProjectRecord(ProjectSourceSchema, row.content)?.item_id === itemId)
        .toArray();
    const bindings = await readBindings();
    const removals = remove ? await Promise.all(bindings.map(row =>
        prepareProjectRecordRemoval(scope, projectId, row))) : [];
    const item = await scope.db.posts.get(itemId);
    scope.assertCurrent('write');
    if (!item || !isVisibleWorkspaceItem(item)) throw new Error('This source item is unavailable.');
    let addition: ProjectSource | undefined;
    if (!remove && !bindings.length) {
        const document = item.postType === 'doc';
        const hash = document ? undefined : parseFileHashes(item.file_hashes)[0];
        const meta = hash && await scope.db.file_meta.get(hash);
        if (!document && (!hash || !meta || meta.deleted || !await getFileBlob(hash, scope.db)))
            throw new Error('Original unavailable offline.');
        const revision = document ? await workspaceRevision(item) : newId();
        const ready = document || (meta && meta.kind === 'image' && isSupportedRasterMimeType(meta.mime_type));
        addition = ProjectSourceSchema.parse({
            item_id: itemId, kind: document ? 'document' : 'file', title: item.title, mode: 'relevant',
            current_revision_id: revision,
            revisions: [{
                id: revision, created_at: nowSec(), status: ready ? 'ready' : 'processing',
                coverage: document ? 'full' : 'none',
                ...(!document && { item_id: itemId, original_hash: hash }),
            }],
        });
    }
    scope.assertCurrent('write');
    const prepared = addition && await prepareProjectSourceWrite(scope, projectId, addition);
    let saved: ProjectRecord<ProjectSource> | undefined;
    return {
        async commit() {
            if (JSON.stringify(await readBindings()) !== JSON.stringify(bindings)
                || JSON.stringify(await scope.db.posts.get(itemId)) !== JSON.stringify(item))
                throw new Error('Project Knowledge changed. Reload and try again.');
            for (const removal of removals) await removal.commit();
            if (prepared) saved = { row: await prepared.commit(), value: prepared.value };
        },
        async afterCommit() {
            await prepared?.afterCommit();
            for (const removal of removals) await removal.afterCommit();
            if (saved?.value.revisions[0]?.status === 'processing') {
                void processProjectSource(scope, projectId, saved, saved.value.current_revision_id)
                    .catch(error => console.warn('[projects] Source bound; background extraction failed', error));
            }
        },
    };
}
