import { subscribeActiveWorkspaceDb } from '~/db/client';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { MediaKind } from '~~/shared/or-media/types';

const limit = 64 * 1024 * 1024;
type Preview = { blob: Blob; filename: string; hash: string };
const entries = new Map<string, Preview & { expires: number; timer: ReturnType<typeof setTimeout> }>();
const key = (scope: WorkspaceOperationScope, job: string, id: string) =>
    JSON.stringify([scope.generation, scope.workspaceId, scope.subject, job, id]);

function discard(id: string) {
    clearTimeout(entries.get(id)?.timer);
    entries.delete(id);
}

let unsubscribe: (() => void) | undefined;
export function offerPreview(scope: WorkspaceOperationScope, job: string, id: string, preview: Preview) {
    if (preview.blob.size > limit) return;
    unsubscribe ??= subscribeActiveWorkspaceDb(() => {
        for (const id of entries.keys()) discard(id);
    });
    const token = key(scope, job, id);
    discard(token);
    let total = preview.blob.size;
    for (const item of entries.values()) total += item.blob.size;
    for (const [id, item] of entries) {
        if (entries.size < 8 && total <= limit) break;
        total -= item.blob.size;
        discard(id);
    }
    entries.set(token, { ...preview, expires: Date.now() + 60_000, timer: setTimeout(() => discard(token), 60_000) });
}

// One handoff to the originating card. Subsequent mounts check Files normally.
export function takePreview(scope: WorkspaceOperationScope, job: string, id: string, kind: MediaKind) {
    const token = key(scope, job, id);
    const item = entries.get(token);
    if (!item) return;
    discard(token);
    if (item.expires <= Date.now() || !item.blob.type.startsWith(kind + '/')) return;
    try { scope.assertCurrent(); } catch { return; }
    return item;
}
