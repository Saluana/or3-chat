import { widgetHtml } from '~~/shared/workspace-chat-home/generated';
import { generatedAssetIds, workspaceHomeAssetPath, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';

// Cached panes already stay in the DOM. Preserve their sandbox documents
// across tab changes. Embedded apps still follow their own active lifecycle.
export function homeForPane(layout: WorkspaceHomeLayout | null | undefined, active: boolean) {
    return active || (layout && generatedAssetIds(layout).size) ? layout : null;
}

// The authenticated settings snapshot is replaced on sign-out, refresh and
// publish. Never use a cached asset to satisfy a request from another snapshot.
const designs = new WeakMap<WorkspaceHomeSettings, Map<string, Promise<string>>>();

export function readDesign(home: WorkspaceHomeSettings | undefined, userId: string | undefined,
    workspaceId: string | undefined, assetId: string, signal?: AbortSignal) {
    const fetchDesign = async (abort?: AbortSignal) => widgetHtml.parse(
        await $fetch<string, string>(workspaceHomeAssetPath(assetId), { responseType: 'text', signal: abort }));
    if (!home || !userId || !workspaceId || !generatedAssetIds(home.layout).has(assetId)) return fetchDesign(signal);
    let cache = designs.get(home);
    if (!cache) {
        cache = new Map();
        designs.set(home, cache);
    }
    const key = JSON.stringify([userId, workspaceId, home.revision, assetId]);
    const pending = cache.get(key);
    if (pending) return pending;
    // Other panes can still need the same bytes after a frame is released.
    const request = fetchDesign().catch(error => {
        cache.delete(key);
        throw error;
    });
    cache.set(key, request);
    return request;
}
