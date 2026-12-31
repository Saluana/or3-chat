import { workspaceFetch } from '~/utils/remote-access';
import { useRuntimeConfig } from '#imports';
import { FilePolicySchema, type FilePolicy } from '~~/shared/storage/file-policy';
import { withStorageDeadline } from './storage-request';
import { hasCloudAccess } from '~/core/cloud/access';
import { getOfflineWorkspace } from '~/composables/auth/offline-workspace';

const verifiedPolicies = new Map<string, FilePolicy>();

type PolicyListener = (workspaceId: string, policy: FilePolicy) => void;
const listeners = new Set<PolicyListener>();

export function subscribeVerifiedFilePolicy(listener: PolicyListener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function isCloudFileStorageConfigured(): boolean {
    try {
        const config = useRuntimeConfig().public;
        return config.ssrAuthEnabled === true && (config.storage as { enabled?: boolean } | undefined)?.enabled === true;
    } catch { return false; }
}

/** Cloud writes require access; existing remote files remain readable after expiry. */
export function isCloudFileStorageEnabled(): boolean {
    return isCloudFileStorageConfigured() && !getOfflineWorkspace() && hasCloudAccess();
}

/** Canonical sync also forbids unsafe local replacement when storage is disabled. */
export function isCloudWorkspaceBackupEnabled(): boolean {
    try {
        const config = useRuntimeConfig().public;
        return config.ssrAuthEnabled === true && (config.sync as { enabled?: boolean } | undefined)?.enabled === true;
    } catch { return false; }
}

export function getVerifiedFilePolicy(workspaceId: string): FilePolicy | undefined {
    return verifiedPolicies.get(workspaceId);
}

export function isCurrentCachePolicy(workspaceId: string, policy: FilePolicy): boolean {
    const current = verifiedPolicies.get(workspaceId);
    return !current || (current.maxCacheBytes === policy.maxCacheBytes &&
        current.maxCachedFileBytes === policy.maxCachedFileBytes && current.retentionDays === policy.retentionDays);
}

type PolicyRequest = { controller: AbortController; result: Promise<FilePolicy>; readers: number };
const pendingPolicies = new Map<string, PolicyRequest>();

/** Session transitions invalidate in-flight authority. Keep previously verified
 * workspace settings available for offline local intake only. */
export function cancelFilePolicyRequests() {
    for (const request of pendingPolicies.values()) request.controller.abort();
    pendingPolicies.clear();
}

export async function loadFilePolicy(workspaceId: string, signal?: AbortSignal): Promise<FilePolicy> {
    signal?.throwIfAborted();
    // Local intake can proceed offline after this workspace's settings were
    // verified. Uploads still pass the server's current policy on reconnect.
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const policy = verifiedPolicies.get(workspaceId);
        if (policy) return policy;
        throw new Error('Connect once to load this workspace’s file storage settings.');
    }
    let pending = pendingPolicies.get(workspaceId);
    if (!pending) {
        const controller = new AbortController();
        const result = withStorageDeadline(async requestSignal => {
            const response = await workspaceFetch(`/api/storage/policy?workspaceId=${encodeURIComponent(workspaceId)}`, {
                cache: 'no-store', signal: requestSignal,
            });
            if (!response.ok) throw new Error('File storage settings are unavailable. Please retry.');
            return FilePolicySchema.parse(await response.json());
        }, controller.signal).then(policy => {
            controller.signal.throwIfAborted();
            const changed = !verifiedPolicies.has(workspaceId) || !isCurrentCachePolicy(workspaceId, policy);
            verifiedPolicies.set(workspaceId, policy);
            if (changed) {
                for (const listener of listeners) {
                    try { listener(workspaceId, policy); } catch { /* Maintenance cannot block file access. */ }
                }
            }
            return policy;
        }).finally(() => {
            if (pendingPolicies.get(workspaceId)?.controller === controller) pendingPolicies.delete(workspaceId);
        });
        pending = { controller, result, readers: 0 };
        pendingPolicies.set(workspaceId, pending);
    }
    pending.readers++;
    try {
        // One cancelled upload must not abort another reader's policy check.
        return await (signal ? withStorageDeadline(() => pending.result, signal) : pending.result);
    } finally {
        if (--pending.readers === 0 && pendingPolicies.get(workspaceId) === pending) {
            pendingPolicies.delete(workspaceId);
            pending.controller.abort();
        }
    }
}
