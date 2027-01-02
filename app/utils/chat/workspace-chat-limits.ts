import { ChatLimitsSchema, type ChatLimits } from '~~/shared/chat/chat-limits';
import { workspaceSettingCache } from '~/utils/workspace-setting-cache';
import { isRemoteAccess, workspaceFetch } from '~/utils/remote-access';

const cache = workspaceSettingCache<ChatLimits>('chat-limits');

export function loadWorkspaceChatLimits(workspaceId: string, signal?: AbortSignal) {
    return resolveWorkspaceChatLimits(workspaceId, async shared => {
        if (!isRemoteAccess()) {
            return $fetch<unknown, '/api/chat/limits'>('/api/chat/limits', { query: { workspaceId }, signal: shared });
        }
        const response = await workspaceFetch('/api/chat/limits?workspaceId=' + encodeURIComponent(workspaceId), { signal: shared });
        if (!response.ok) throw Object.assign(new Error('Could not load chat limits from the Mac.'), { response });
        return response.json();
    }, signal);
}

/**
 * Workspace limits bound the client-driven tool loop and saved images. A short
 * per-workspace cache keeps this lookup off most sends, and a transient failure
 * reuses the limits this workspace last returned rather than failing a turn
 * that is already saved. With nothing known yet, the failure still surfaces.
 */
export async function resolveWorkspaceChatLimits(
    workspaceId: string,
    load: (signal?: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
): Promise<ChatLimits> {
    return cache.read(workspaceId, async shared => ChatLimitsSchema.parse(await load(shared)),
        { signal, allowStale: true });
}

export const invalidateWorkspaceChatLimits = cache.invalidate;

/** Test and teardown seam. */
export function clearWorkspaceChatLimitsCache(): void {
    cache.clear();
}
