import { widgetHtml } from '~~/shared/workspace-chat-home/generated';
import { generatedAssetIds, workspaceHomeAssetPath, type WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { privateCacheEpoch } from '~/utils/private-cache-reset';

// A phone swipe exposes the cached pane before activating it. Keep the saved
// layout in place during the gesture. Desktop only needs to retain sandbox frames.
export function homeForPane(layout: WorkspaceHomeLayout | null | undefined, active: boolean, phone = false) {
    if (!layout) return null;
    return active || phone || generatedAssetIds(layout).size ? layout : null;
}

// The authenticated settings snapshot is replaced on sign-out, refresh and
// publish. Never use a cached asset to satisfy a request from another snapshot.
const designs = new WeakMap<WorkspaceHomeSettings, { epoch: number; entries: Map<string, string | Promise<string>> }>();

export function readDesign(home: WorkspaceHomeSettings | undefined, userId: string | undefined,
    workspaceId: string | undefined, assetId: string, signal?: AbortSignal) {
    const fetchDesign = async (abort?: AbortSignal) => widgetHtml.parse(
        await $fetch<string, string>(workspaceHomeAssetPath(assetId), { responseType: 'text', signal: abort }));
    if (!home || !userId || !workspaceId || !generatedAssetIds(home.layout).has(assetId)) return fetchDesign(signal);
    let snapshot = designs.get(home);
    if (!snapshot) {
        snapshot = { epoch: privateCacheEpoch(), entries: new Map() };
        designs.set(home, snapshot);
    }
    if (snapshot.epoch !== privateCacheEpoch()) return fetchDesign(signal);
    const cache = snapshot.entries;
    const key = JSON.stringify([userId, workspaceId, home.revision, assetId]);
    const pending = cache.get(key);
    if (pending) return pending;
    // Other panes can still need the same bytes after a frame is released.
    const scope = home.designScope;
    const inline = scope?.userId === userId && scope.workspaceId === workspaceId && scope.revision === home.revision
        ? home.designs?.[assetId] : undefined;
    const parsed = inline === undefined ? undefined : widgetHtml.safeParse(inline);
    if (parsed?.success) {
        cache.set(key, parsed.data);
        return parsed.data;
    }
    const request = fetchDesign().then(html => {
        cache.set(key, html);
        return html;
    }).catch(error => {
        cache.delete(key);
        throw error;
    });
    cache.set(key, request);
    return request;
}
