/** Shared by preview, manual cleanup and scheduled work. */
export const STORAGE_BATCH_LIMIT = 25;
export const S3_RETENTION_SECONDS = 30 * 86_400;
export function storageRetentionSeconds(providerId: string) {
    return providerId === 's3' ? S3_RETENTION_SECONDS : 7 * 86_400;
}

export function retentionWorkspaces() {
    const workspaces = [...new Set((process.env.OR3_STORAGE_RETENTION_WORKSPACES ?? '').split(',').map(value => value.trim()).filter(Boolean))];
    if (workspaces.length > 100 || workspaces.some(id => !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
        throw new Error('Invalid OR3_STORAGE_RETENTION_WORKSPACES (maximum 100 workspace IDs)');
    }
    return workspaces;
}

export function cleanupAllowed(provider: string, workspaceId: string) {
    return provider === 'fs' || (provider === 's3' &&
        process.env.OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED === 'true' &&
        retentionWorkspaces().includes(workspaceId));
}
