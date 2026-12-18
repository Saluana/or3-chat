import {
    PORTABLE_FILE_COUNT, acceptsPortableFile, portableFileBatch,
    type PortableFileOperation,
} from '@or3/plugin-sdk';
import { resolveUploads, uploadPattern } from '~~/shared/chat/upload-references';
import { workspaceFileId } from '~/db/workspace-files';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { getFileBlob } from '~/db/files';
import { parseFileHashes } from '~/db/files-util';
import { workspaceFilesAvailable, type WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { FILE_CATALOG_POST_TYPE, isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';

type WorkspaceFile = { id: string; name: string; mimeType: string; size: number; hash: string; width?: number; height?: number };

function assertFilesAvailable(scope: WorkspaceOperationScope) {
    scope.assertCurrent();
    if (!workspaceFilesAvailable()) throw new Error('Saved workspace files are unavailable.');
}

export async function readPortableWorkspaceFile(scope: WorkspaceOperationScope, id: string): Promise<WorkspaceFile | null> {
    assertFilesAvailable(scope);
    const post = await scope.db.posts.get(id);
    scope.assertCurrent();
    if (!post || post.postType !== FILE_CATALOG_POST_TYPE || !isVisibleWorkspaceItem(post)) return null;
    const hashes = parseFileHashes(post.file_hashes);
    const meta = hashes.length === 1 ? await scope.db.file_meta.get(hashes[0]!) : undefined;
    scope.assertCurrent();
    if (!meta || meta.deleted) return null;
    return { id, hash: meta.hash, name: post.title || meta.name, mimeType: meta.mime_type, size: meta.size_bytes, width: meta.width, height: meta.height };
}

export async function listPortableWorkspaceFiles(scope: WorkspaceOperationScope, operation: PortableFileOperation, query: string) {
    assertFilesAvailable(scope);
    const needle = query.trim().toLowerCase();
    const files: WorkspaceFile[] = [];
    // Files IDs are derived from their content hash. Page the primary index
    // so a prefix of nonmatching MIME types cannot hide later matches.
    let after = 'workspace-file-';
    while (files.length < 100) {
        const rows = await scope.db.posts.where('id').between(after, 'workspace-file-\uffff', false, false)
            .filter(row => row.postType === FILE_CATALOG_POST_TYPE && isVisibleWorkspaceItem(row)
                && (!needle || row.title.toLowerCase().includes(needle))).limit(100).toArray();
        assertFilesAvailable(scope);
        if (!rows.length) break;
        const hashes = rows.map(row => parseFileHashes(row.file_hashes));
        const metas = await scope.db.file_meta.bulkGet(hashes.map(refs => refs.length === 1 ? refs[0]! : ''));
        assertFilesAvailable(scope);
        for (const [index, row] of rows.entries()) {
            const meta = metas[index];
            if (!meta || meta.deleted) continue;
            const file = { id: row.id, hash: meta.hash, name: row.title || meta.name, mimeType: meta.mime_type, size: meta.size_bytes };
            if (acceptsPortableFile(operation, file)) files.push(file);
            if (files.length === 100) break;
        }
        if (rows.length < 100) break;
        after = rows[rows.length - 1]!.id;
    }
    return files;
}

export async function readPortableWorkspaceFiles(scope: WorkspaceOperationScope, refs: unknown, operation: PortableFileOperation) {
    assertFilesAvailable(scope);
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > (operation.multiple ? PORTABLE_FILE_COUNT : 1)
        || refs.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)) {
        throw new Error('Provide valid saved file IDs from this workspace.');
    }
    const candidates = await Promise.all(refs.map(id => readPortableWorkspaceFile(scope, id)));
    const metadata = candidates.map(file => {
        if (!file || !acceptsPortableFile(operation, file)) throw new Error('A saved file is unavailable or has an unsupported type.');
        return file;
    });
    portableFileBatch(metadata, operation.multiple);
    const files: File[] = [];
    for (const item of metadata) {
        assertFilesAvailable(scope);
        const blob = await getFileBlob(item.hash, scope.db, { localOnly: navigator.onLine === false });
        const current = await readPortableWorkspaceFile(scope, item.id);
        assertFilesAvailable(scope);
        if (!blob) throw new Error(`The original for ${item.name} is unavailable. Connect and try again.`);
        if (!current || current.hash !== item.hash || current.size !== item.size || blob.size !== item.size) {
            throw new Error('A saved file changed. Select it again.');
        }
        files.push(new File([blob], item.name, { type: item.mimeType }));
    }
    return files;
}

/** Match refs against the actual user turn, before reading any original. */
export async function portableChatFileAccess(scope: WorkspaceOperationScope, context: ToolExecutionContext,
    requested: readonly unknown[] = [], options?: { allowThreadUploads?: boolean }) {
    if (!context.messageId) throw new Error('This call has no authorized file references.');
    const assistant = await scope.db.messages.get(context.messageId);
    const turnId = (assistant?.data as { turn_id?: unknown } | undefined)?.turn_id;
    const user = typeof turnId === 'string' ? await scope.db.messages.get(turnId) : undefined;
    scope.assertCurrent('write');
    if (!assistant || assistant.role !== 'assistant' || assistant.deleted || assistant.thread_id !== context.threadId
        || !user || user.role !== 'user' || user.deleted || user.thread_id !== context.threadId) {
        throw new Error('The originating user turn is unavailable.');
    }
    const hashes = parseFileHashes(user.file_hashes);
    const attached = hashes.map(workspaceFileId);
    const content = (user.data as { content?: unknown } | null)?.content;
    const explicit = typeof content === 'string' ? content.match(/\bworkspace-file-(?:sha256-|md5-)?[a-f0-9]+\b/giu) ?? [] : [];
    const allowed = new Set([...attached, ...explicit]);
    const attachments = new Map(attached.map((id, i) => [id, hashes[i]!]));
    const labels = new Map<string, string>();
    if (options?.allowThreadUploads === true && context.threadId && requested.some(ref => typeof ref === 'string' &&
        (uploadPattern.test(ref) || ref === 'latest:upload' || (!hashes.length && ref === 'attachment:1')))) {
        const { resolveThreadProjection } = await import('~/utils/chat/compaction/history');
        const { messages } = await resolveThreadProjection(context.threadId, scope.db, context.messageId);
        const uploads = await resolveUploads(context.threadId, messages.filter(row => row.id !== user.id), hashes);
        scope.assertCurrent('write');
        for (const ref of requested) {
            if (typeof ref !== 'string') continue;
            const hash = uploads.get(ref);
            if (!hash) continue;
            const id = workspaceFileId(hash);
            labels.set(ref, id);
            attachments.set(id, hash);
        }
    }
    function resolve(ref: unknown) {
        if (typeof ref === 'string' && labels.has(ref)) return labels.get(ref);
        const index = typeof ref === 'string' ? /^attachment:([1-9][0-9]*)$/u.exec(ref) : null;
        const id = index ? attached[Number(index[1]) - 1] : ref;
        return typeof id === 'string' && allowed.has(id) ? id : undefined;
    }
    return { resolve, attachments };
}

export async function resolvePortableChatFileIds(scope: WorkspaceOperationScope, context: ToolExecutionContext, raw: unknown) {
    if (!Array.isArray(raw)) throw new Error('This call has no authorized file references.');
    const { resolve } = await portableChatFileAccess(scope, context, raw);
    return raw.map((ref: unknown) => {
        const id = resolve(ref);
        if (!id) {
            throw new Error('Attach the file or include its saved file ID in your message before running this tool.');
        }
        return id;
    });
}
