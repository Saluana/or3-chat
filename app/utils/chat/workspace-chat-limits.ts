import { ChatLimitsSchema, type ChatLimits } from '~~/shared/chat/chat-limits';
import { workspaceSettingCache } from '~/utils/workspace-setting-cache';

const cache = workspaceSettingCache<ChatLimits>('chat-limits');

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
