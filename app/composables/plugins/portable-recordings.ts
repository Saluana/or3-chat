import { getActiveWorkspaceId } from '~/db/client';
import type { Post } from '~/db/schema';
import { getFileBlob } from '~/db/files';
import { parseFileHashes } from '~/db/files-util';
import { importWorkspaceFile } from '~/db/workspace-files';
import { captureWorkspaceOperation, workspaceFilesAvailable, type WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { FILE_CATALOG_POST_TYPE, workspaceItemMetadata } from '~~/shared/posts/workspace-item';

export interface RecordingMetadata {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    createdAt: number;
    durationMs: number;
}

export function captureRecordingScope(assertCurrent: () => void): WorkspaceOperationScope {
    assertCurrent();
    const scope = captureWorkspaceOperation({ subject: null, workspaceId: getActiveWorkspaceId() ?? 'local',
        threadId: 'voice-recorder', messageId: null, requestId: 'recording', callId: 'recording',
        abortSignal: new AbortController().signal });
    const assertWorkspace = scope.assertCurrent;
    scope.assertCurrent = access => {
        assertCurrent();
        assertWorkspace(access);
        if (!workspaceFilesAvailable()) throw new Error('Files is unavailable in this workspace.');
    };
    scope.assertCurrent();
    return scope;
}

function duration(post: Post) {
    const state = workspaceItemMetadata(post.meta);
    const ms = state?.recording_duration_ms;
    if (post.postType === FILE_CATALOG_POST_TYPE && !post.deleted && state?.trashed_at === null
        && typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= 300_000) return ms;
}

async function metadata(scope: WorkspaceOperationScope, post: Post): Promise<RecordingMetadata | undefined> {
    const durationMs = duration(post);
    const hashes = parseFileHashes(post.file_hashes);
    if (!durationMs || hashes.length !== 1) return;
    const file = await scope.db.file_meta.get(hashes[0]!);
    scope.assertCurrent();
    if (!file || file.deleted || file.mime_type !== 'audio/wav') return;
    return { id: post.id, name: post.title, mimeType: file.mime_type, size: file.size_bytes,
        createdAt: post.created_at * 1000, durationMs };
}

export async function listRecordings(scope: WorkspaceOperationScope, id?: string): Promise<RecordingMetadata[]> {
    scope.assertCurrent();
    if (!workspaceFilesAvailable()) throw new Error('Files is unavailable in this workspace.');
    return scope.db.transaction('r', [scope.db.posts, scope.db.file_meta], async () => {
        const posts = id === undefined
            ? await scope.db.posts.orderBy('created_at').reverse().filter(post => duration(post) !== undefined).limit(20).toArray()
            : [await scope.db.posts.get(id)];
        const rows = await Promise.all(posts.map(post => post && metadata(scope, post)));
        scope.assertCurrent();
        return rows.filter((row): row is RecordingMetadata => !!row);
    });
}

export async function saveRecording(scope: WorkspaceOperationScope, file: File, durationMs: number): Promise<RecordingMetadata> {
    scope.assertCurrent('write');
    if (file.type !== 'audio/wav' || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 300_000) {
        throw new Error('The recording has no usable audio.');
    }
    const { post } = await importWorkspaceFile(scope, file, file.name, { recordingDurationMs: durationMs });
    const saved = await metadata(scope, post);
    if (!saved) throw new Error('The recording is unavailable in Files.');
    return saved;
}

export async function readRecordingAudio(scope: WorkspaceOperationScope, id: string): Promise<Blob> {
    const [recording] = await listRecordings(scope, id);
    if (!recording) throw new Error('This recording is unavailable.');
    const row = await scope.db.posts.get(id);
    const hash = parseFileHashes(row?.file_hashes)[0];
    scope.assertCurrent();
    if (!hash) throw new Error('This recording is unavailable.');
    const blob = await getFileBlob(hash, scope.db);
    const [current] = await listRecordings(scope, id);
    if (!current || !blob || blob.size !== current.size) throw new Error('The original recording is unavailable. Connect and try again.');
    return blob;
}
