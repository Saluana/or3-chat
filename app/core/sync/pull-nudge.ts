// Keep the sync engine out of the chat and media chunks on local-only builds.
let wake: ((workspaceId: string) => void) | undefined;

export function bindWorkspaceSyncPull(callback: typeof wake) {
    wake = callback;
}

export function nudgeWorkspaceSyncPull(workspaceId: string | null | undefined) {
    if (workspaceId) wake?.(workspaceId);
}
