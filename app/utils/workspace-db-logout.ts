/**
 * @module app/utils/workspace-db-logout
 *
 * Purpose:
 * Clears workspace-scoped IndexedDB databases on logout based on policy flags.
 *
 * Behavior:
 * - Cloud cleanup targets caches associated with the account signing out
 * - Browser-only cleanup enumerates workspace DB names or uses the cached list
 * - Honors the per-workspace logout policy or the deployment default
 *
 * Constraints:
 * - Uses best-effort deletion and ignores failures
 */

import Dexie from 'dexie';
import { OFFLINE_WORKSPACE_OWNER_PREFIX } from '~/composables/auth/offline-workspace';
import { getDefaultDb } from '~/db/client';
import { getKvByName } from '~/db/kv';

const WORKSPACE_DB_PREFIX = 'or3-db-';
const LOGOUT_POLICY_PREFIX = 'workspace.logout.policy.';
const CACHE_ACCOUNT_PREFIX = 'or3:workspace-cache-account:';
export type WorkspaceLogoutPolicy = 'keep' | 'clear';

/** Track which authenticated account has used a locally cached workspace. */
export function rememberWorkspaceCacheAccount(workspaceId: string, accountId: string): void {
    try {
        const key = `${CACHE_ACCOUNT_PREFIX}${workspaceId}`;
        const previous = localStorage.getItem(key);
        if (previous === accountId || previous === '') return;
        // A workspace database is shared by all accounts that open it on this browser.
        localStorage.setItem(key, previous === null ? accountId : '');
    } catch {
        // Clearing a workspace requires a stored account association.
    }
}

function getAccountWorkspaceDbNames(accountId: string): string[] {
    const names: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith(CACHE_ACCOUNT_PREFIX) && localStorage.getItem(key) === accountId) {
            names.push(`${WORKSPACE_DB_PREFIX}${key.slice(CACHE_ACCOUNT_PREFIX.length)}`);
        }
    }
    return names;
}

function canClearAccountCache(workspaceId: string, accountId: string): boolean {
    const pendingOwner = localStorage.getItem(`${OFFLINE_WORKSPACE_OWNER_PREFIX}${workspaceId}`);
    return localStorage.getItem(`${CACHE_ACCOUNT_PREFIX}${workspaceId}`) === accountId &&
        (pendingOwner === null || pendingOwner === accountId);
}

/**
 * `clearWorkspaceDbsOnLogout`
 *
 * Purpose:
 * Deletes workspace DBs that are configured to be cleared on logout.
 */
export async function clearWorkspaceDbsOnLogout(
    isCurrent: () => boolean = () => true,
    defaultPolicy: WorkspaceLogoutPolicy = 'keep',
    accountId?: string,
): Promise<void> {
    if (!isCurrent()) return;
    const baseDb = getDefaultDb();
    let names: string[] = [];
    try {
        names = accountId ? getAccountWorkspaceDbNames(accountId) : await Dexie.getDatabaseNames();
    } catch {
        if (accountId) return;
        // Fallback to cached workspace list if IndexedDB name enumeration is unavailable.
        try {
            const cached = await getKvByName('workspace.manager.cache', baseDb);
            const parsed = cached?.value
                ? (JSON.parse(cached.value) as {
                      workspaces?: Array<{ _id: string }>;
                  })
                : null;
            names = (parsed?.workspaces ?? []).map(
                (w) => `${WORKSPACE_DB_PREFIX}${w._id}`
            );
        } catch {
            return;
        }
    }

    if (!isCurrent()) return;
    const workspaceDbs = names.filter((name) =>
        name.startsWith(WORKSPACE_DB_PREFIX)
    );

    await Promise.allSettled(
        workspaceDbs.map(async (name) => {
            const workspaceId = name.slice(WORKSPACE_DB_PREFIX.length);
            if (!workspaceId) return;
            const policy = await getKvByName(
                `${LOGOUT_POLICY_PREFIX}${workspaceId}`,
                baseDb
            );
            const selectedPolicy = policy?.value === 'clear' || policy?.value === 'keep' ? policy.value : defaultPolicy;
            if (!isCurrent() || selectedPolicy !== 'clear') return;
            // Another account can open this workspace while the policy read is in flight.
            if (accountId && !canClearAccountCache(workspaceId, accountId)) return;
            await Dexie.delete(name);
            if (accountId && isCurrent() && canClearAccountCache(workspaceId, accountId)) {
                localStorage.removeItem(`${CACHE_ACCOUNT_PREFIX}${workspaceId}`);
            }
        })
    );
}
