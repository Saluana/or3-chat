/**
 * @module app/utils/logout-cleanup
 *
 * Purpose:
 * Centralizes client-side cleanup on logout to avoid leaving behind
 * user-scoped credentials, caches, or workspace databases.
 *
 * Behavior:
 * - Stops the sync engine if present
 * - Clears workspace databases based on per-workspace logout policy
 * - Removes OpenRouter keys and cached flags from KV/local/session storage
 *
 * Constraints:
 * - Best-effort; failures are swallowed to avoid blocking logout
 * - Client-only storage is guarded by `typeof localStorage !== 'undefined'`
 *
 * Non-Goals:
 * - Server-side session invalidation
 * - Auth provider logout flows
 */

import { useRuntimeConfig } from '#imports';
import type { NuxtApp } from 'nuxt/app';
import { getDefaultDb, getWorkspaceGeneration } from '~/db/client';
import { clearPersistedUserApiKey, getUserApiKeyGeneration } from '~/core/auth/useUserApiKey';
import { clearWorkspaceDbsOnLogout } from '~/utils/workspace-db-logout';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { stopWorkspacePluginsAndAwait } from '~/composables/plugins/workspace-plugin-coordinator';
import { stopAllPortableClientsAndAwait } from '~/composables/plugins/portable-client-runtime';
import { clearPrivateCaches } from './private-cache-reset';

type SyncEngine = { stop?: () => Promise<void> | void };

interface LogoutApp {
    $config?: NuxtApp['$config'];
    $syncEngine?: SyncEngine;
}

interface LogoutCleanupOptions {
    /**
     * Keep device-local plugin secrets during startup reconciliation.
     * An explicit authenticated -> signed-out transition still clears them.
     */
    preservePluginSecrets?: boolean;
    /** Startup can follow an expired session with unsynced edits. */
    preserveWorkspaceCaches?: boolean;
    /** Verified account from immediately before a confirmed Cloud sign-out. */
    workspaceAccountId?: string;
    /**
     * Keep the short-lived PKCE markers while the OpenRouter callback is
     * exchanging its authorization code. The callback clears them itself.
     */
    preserveOpenRouterPkce?: boolean;
}

const confirmedLogouts = new WeakMap<SessionPayload, Promise<void>>();
const pendingConfirmedLogouts = new WeakMap<LogoutApp, Promise<void>>();

/** Both the workspace watcher and a reload-bound auth event can observe this logout. */
export function cleanupConfirmedLogout(
    payload: SessionPayload,
    nuxtApp: LogoutApp,
    workspaceAccountId: string | undefined,
    confirm?: () => Promise<boolean>,
): Promise<void> {
    const existing = confirmedLogouts.get(payload);
    if (existing) return existing;

    const cleanup: Promise<void> = (async () => {
        if (confirm && !(await confirm())) return;
        await Promise.all([
            logoutCleanup(nuxtApp, { workspaceAccountId }),
            stopWorkspacePluginsAndAwait(),
        ]);
    })().finally(() => {
        if (pendingConfirmedLogouts.get(nuxtApp) === cleanup) pendingConfirmedLogouts.delete(nuxtApp);
    });
    confirmedLogouts.set(payload, cleanup);
    pendingConfirmedLogouts.set(nuxtApp, cleanup);
    return cleanup;
}

/** Device plugin credentials have no account namespace; clear before teardown awaits. */
export function clearDevicePluginSecrets(): void {
    try {
        if (typeof localStorage === 'undefined') return;
        for (let index = localStorage.length - 1; index >= 0; index -= 1) {
            const key = localStorage.key(index);
            if (key && (/^or3\.plugin\..+\.secret\./u.test(key) || key.startsWith('or3.plugin.secret.'))) {
                localStorage.removeItem(key);
            }
        }
    } catch {
        // Best-effort when browser storage is unavailable.
    }
}

/**
 * `logoutCleanup`
 *
 * Purpose:
 * Performs local cleanup steps for logout.
 *
 * Behavior:
 * - Stops `$syncEngine` if provided
 * - Clears workspace DBs flagged for removal on logout
 * - Clears OpenRouter API keys and transient flags
 */
export async function logoutCleanup(
    nuxtApp?: LogoutApp,
    options?: LogoutCleanupOptions,
) {
    // The Clerk provider's sign-out bridge also calls this entry point.
    const pending = nuxtApp && !options ? pendingConfirmedLogouts.get(nuxtApp) : undefined;
    if (pending) return pending;
    options ??= {};
    const principalId = options.workspaceAccountId;
    const config = (nuxtApp?.$config ?? useRuntimeConfig()).public;
    const defaultLogoutPolicy = config.ssrAuthEnabled && config.clearWorkspaceOnLogout === true ? 'clear' : 'keep';
    if (!options.preservePluginSecrets) clearDevicePluginSecrets();
    clearPrivateCaches();
    // Clear memory and invalidate pending reads before the first await. Start
    // the captured, guarded delete now so late cleanup cannot erase a new key.
    const clearApiKey = clearPersistedUserApiKey().catch(() => {
        // Best-effort; memory is already cleared even if storage fails.
    });

    const syncEngine = nuxtApp?.$syncEngine;
    const keyGeneration = getUserApiKeyGeneration();
    let workspaceGeneration = getWorkspaceGeneration();
    const isCurrent = () =>
        keyGeneration === getUserApiKeyGeneration() &&
        workspaceGeneration === getWorkspaceGeneration();
    let targetDefaultDb: ReturnType<typeof getDefaultDb> | undefined;
    try {
        targetDefaultDb = getDefaultDb();
    } catch {
        // Storage can be unavailable; credential invalidation still happened.
    }

    try {
        // Revoke portable activation handles before clearing the session. The
        // server TTL remains the fallback if the browser is already offline.
        await stopAllPortableClientsAndAwait();
    } catch {
        // Best-effort; logout must still clear local state.
    }

    if (!isCurrent()) return;
    try {
        await syncEngine?.stop?.();
    } catch {
        // Best-effort; sync engine may already be stopped.
    }

    await clearApiKey;
    if (!isCurrent()) return;
    if (!options.preserveWorkspaceCaches && (!config.ssrAuthEnabled || options.workspaceAccountId)) {
        await clearWorkspaceDbsOnLogout(isCurrent, defaultLogoutPolicy, options.workspaceAccountId, () => {
            // Only accept the single generation change caused by our own detach.
            workspaceGeneration++;
        });
    }
    if (!isCurrent()) return;

    // Clear local/session storage auth remnants and transient caches
    if (typeof localStorage !== 'undefined') {
        const keys = [
            ...(config.ssrAuthEnabled === true ? [] : ['openrouter_api_key']),
            'or3:server-route-available',
            'or3:background-streaming-available',
            'or3.tools.enabled',
            'last_selected_model',
            'openrouter_model_catalog_v1',
        ];
        if (!options.preserveOpenRouterPkce) {
            keys.push(
                'openrouter_state',
                'openrouter_code_verifier',
                'openrouter_code_method',
            );
        }
        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            if (key?.startsWith('or3:bg-client-tool:')) {
                // Logout does not atomically cancel server jobs. Remove all
                // result/identity data while retaining evidence that this
                // opaque call may have executed before a later sign-in.
                localStorage.setItem(key, JSON.stringify({ state: 'running' }));
            }
        }
        keys.forEach((key) => localStorage.removeItem(key));
    }
    if (typeof sessionStorage !== 'undefined') {
        if (!options.preserveOpenRouterPkce) {
            [
                'openrouter_state',
                'openrouter_code_verifier',
                'openrouter_code_method',
            ].forEach((key) => sessionStorage.removeItem(key));
        }
    }

    // Clear cached workspace list
    try {
        if (targetDefaultDb) {
            const table = targetDefaultDb.kv;
            await targetDefaultDb.transaction('rw', table, async () => {
                const row = await table.where('name').equals('workspace.manager.cache').first();
                if (!row?.value || !isCurrent()) return;
                const cache = JSON.parse(row.value) as { accountId?: unknown } | null;
                if (cache && typeof cache === 'object' && cache.accountId === principalId) {
                    await table.delete(row.id);
                }
            });
        }
    } catch {
        // Best-effort.
    }
}
