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
 * - Retains an account fence if the policy or cache deletion is interrupted
 */

import { nativeConnection, readInterruption, resetDroppedConnection, SHORT_RETRY_DELAYS_MS } from '~/utils/db/connection';
import Dexie from 'dexie';
import { OFFLINE_WORKSPACE_OWNER_PREFIX, PENDING_LOGOUT_PREFIX } from '~/composables/auth/offline-workspace';
import { evictWorkspaceDb, getActiveWorkspaceId, getDefaultDb, getWorkspaceGeneration } from '~/db/client';
import { getKvByName } from '~/db/kv';

const WORKSPACE_DB_PREFIX = 'or3-db-';
const LOGOUT_POLICY_PREFIX = 'workspace.logout.policy.';
const CACHE_ACCOUNT_PREFIX = 'or3:workspace-cache-account:';
export type WorkspaceLogoutPolicy = 'keep' | 'clear';

const recoveryPrefixes = ['or3:document:v1:', 'or3:document-ai:v1:', 'or3:message-edit:v1:', 'or3:stream:'];

function parseRecoveryKey(key: string): { account: string | null; dbName: string } | null {
    const prefix = recoveryPrefixes.find(candidate => key.startsWith(candidate));
    if (!prefix) return null;
    const suffix = key.slice(prefix.length);
    // Document keys append a document ID to the JSON-encoded account and DB.
    const document = prefix === 'or3:document:v1:' || prefix === 'or3:document-ai:v1:';
    try {
        const scope = JSON.parse(document ? suffix.slice(0, suffix.indexOf(']:') + 1) : suffix) as unknown[];
        if (!Array.isArray(scope)) return null;
        if (prefix === 'or3:stream:' && scope.length === 3 && typeof scope[0] === 'string') {
            return { account: null, dbName: scope[0] };
        }
        if (scope.length >= (document ? 2 : 4) && (scope[0] === null || typeof scope[0] === 'string') && typeof scope[1] === 'string') {
            return { account: scope[0], dbName: scope[1] };
        }
    } catch { /* Ignore malformed keys. */ }
    return null;
}

function clearWorkspaceRecoveryStorage(dbName: string, accountId?: string): void {
    try {
        if (typeof localStorage === 'undefined') return;
        const keysToRemove: string[] = [];
        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            if (!key) continue;
            const parsed = parseRecoveryKey(key);
            if (parsed && parsed.dbName === dbName && (!accountId || parsed.account === accountId)) {
                keysToRemove.push(key);
            }
        }
        for (const key of keysToRemove) localStorage.removeItem(key);
    } catch {
        // Best-effort local recovery cleanup on logout.
    }
}

/** Track which authenticated account has used a locally cached workspace. */
export function rememberWorkspaceCacheAccount(workspaceId: string, accountId: string): void {
    try {
        const key = `${CACHE_ACCOUNT_PREFIX}${workspaceId}`;
        // Do not turn an unresolved, single-owner cache into a shared one.
        if (localStorage.getItem(PENDING_LOGOUT_PREFIX + workspaceId)) return;
        const previous = localStorage.getItem(key);
        if (previous === accountId || previous === '') return;
        // A workspace database is shared by all accounts that open it on this browser.
        localStorage.setItem(key, previous === null ? accountId : '');
    } catch {
        // Clearing a workspace requires a stored account association.
    }
}

function getAccountWorkspaceDbNames(accountId: string): string[] {
    const names = new Set<string>();
    for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key) continue;
        if (key.startsWith(CACHE_ACCOUNT_PREFIX) && localStorage.getItem(key) === accountId) {
            names.add(`${WORKSPACE_DB_PREFIX}${key.slice(CACHE_ACCOUNT_PREFIX.length)}`);
            continue;
        }
        const parsed = parseRecoveryKey(key);
        if (parsed && parsed.account === accountId && parsed.dbName.startsWith(WORKSPACE_DB_PREFIX)) {
            names.add(parsed.dbName);
        }
    }
    return Array.from(names);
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
    onActiveDetached?: () => void,
    onlyWorkspace?: string,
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
                      workspaces?: Array<{ id?: string; _id?: string } | null>;
                  })
                : null;
            names = (parsed?.workspaces ?? []).flatMap((workspace) => {
                const id = workspace?.id ?? workspace?._id;
                return typeof id === 'string' && id ? [`${WORKSPACE_DB_PREFIX}${id}`] : [];
            });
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
            if (!workspaceId || onlyWorkspace && workspaceId !== onlyWorkspace) return;
            const pendingKey = PENDING_LOGOUT_PREFIX + workspaceId;
            const clearDecision = () => {
                if (accountId && isCurrent() && canClearAccountCache(workspaceId, accountId)) {
                    localStorage.removeItem(pendingKey);
                }
            };
            const holdDecision = () => {
                if (accountId && isCurrent() && canClearAccountCache(workspaceId, accountId)) {
                    localStorage.setItem(pendingKey, JSON.stringify({ accountId, defaultPolicy }));
                }
            };
            let selectedPolicy: WorkspaceLogoutPolicy | undefined;
            for (let attempt = 0; isCurrent(); attempt++) {
                const connection = nativeConnection(baseDb);
                try {
                    const policy = await getKvByName(`${LOGOUT_POLICY_PREFIX}${workspaceId}`, baseDb, { required: true });
                    if (!policy) selectedPolicy = defaultPolicy;
                    else if (policy.value === 'clear' || policy.value === 'keep') selectedPolicy = policy.value;
                    break;
                } catch (error) {
                    const delay = SHORT_RETRY_DELAYS_MS[attempt];
                    if (!isCurrent() || delay === undefined || !readInterruption(error)) break;
                    if (connection) resetDroppedConnection(baseDb, error, connection);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
            // Unknown policy is neither a successful "keep" nor permission
            // to purge. Detach the session and retain the account association.
            if (!isCurrent()) return;
            if (!selectedPolicy) {
                if (getActiveWorkspaceId() === workspaceId) {
                    evictWorkspaceDb(workspaceId, { force: true });
                    onActiveDetached?.();
                }
                holdDecision();
                return;
            }
            if (selectedPolicy === 'keep') {
                clearDecision();
                return;
            }
            // Purge account-scoped recovery drafts even if another account also shares the DB cache.
            if (accountId) clearWorkspaceRecoveryStorage(name, accountId);
            // Another account can open this workspace while the policy read is in flight.
            if (accountId && !canClearAccountCache(workspaceId, accountId)) return;
            const active = getActiveWorkspaceId() === workspaceId;
            evictWorkspaceDb(workspaceId, { force: true });
            if (active) onActiveDetached?.();
            if (!isCurrent() || accountId && !canClearAccountCache(workspaceId, accountId)) return;
            // If deletion is interrupted or the tab closes here, the next
            // startup must resolve this account's policy before anyone binds.
            holdDecision();
            await Dexie.delete(name);
            if (!accountId && isCurrent()) clearWorkspaceRecoveryStorage(name);
            if (accountId && isCurrent() && canClearAccountCache(workspaceId, accountId)) {
                clearDecision();
                localStorage.removeItem(`${CACHE_ACCOUNT_PREFIX}${workspaceId}`);
            }
        })
    );
}

/** Finish an unresolved sign-out before the first workspace binding on reload.
 * Only the original single-account cache can be touched, never an active DB.
 */
export async function resumePendingWorkspaceLogout(): Promise<void> {
    const decisions: Array<[string, string]> = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key?.startsWith(PENDING_LOGOUT_PREFIX)) continue;
            const raw = localStorage.getItem(key);
            if (raw) decisions.push([key, raw]);
        }
    } catch { return; }
    for (const [key, raw] of decisions) {
        try {
            const workspaceId = key.slice(PENDING_LOGOUT_PREFIX.length);
            const { accountId, defaultPolicy } = JSON.parse(raw) as { accountId?: unknown; defaultPolicy?: unknown };
            if (!workspaceId || typeof accountId !== 'string' || !accountId ||
                (defaultPolicy !== 'keep' && defaultPolicy !== 'clear')) continue;
            const generation = getWorkspaceGeneration();
            const current = () => getWorkspaceGeneration() === generation && getActiveWorkspaceId() !== workspaceId &&
                localStorage.getItem(key) === raw && canClearAccountCache(workspaceId, accountId);
            if (current()) await clearWorkspaceDbsOnLogout(current, defaultPolicy, accountId, undefined, workspaceId);
        } catch { /* Keep the decision fenced for a later retry. */ }
    }
}
