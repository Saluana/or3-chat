import { useRuntimeConfig } from '#imports';

/** Older deployments stream provisional metadata before transferring bytes. */
export function usesVersionedUploads(): boolean {
    try {
        return (useRuntimeConfig().public.storage as { versionedUploads?: boolean } | undefined)?.versionedUploads === true;
    } catch { return false; }
}

export class PendingCloudDeleteError extends Error {
    constructor() {
        super('Wait for the deletion to finish syncing, then try restoring again.');
    }
}

/** Recognize immutable object paths, including configured provider prefixes.
 * Authorization and exact path validation always happen on the server.
 */
export function isGenerationStorageId(value: unknown): value is string {
    return typeof value === 'string' && /(?:^|\/)or3-generations-v1\//.test(value);
}
