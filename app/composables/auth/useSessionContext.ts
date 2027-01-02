/**
 * Workspace-aware session context composable.
 * Fetches the full session context including workspace info from the server.
 */
import { computed, ref, watch } from 'vue';
import { useFetch, useRequestEvent, useRuntimeConfig, useState } from 'nuxt/app';
import { appendResponseHeader } from 'h3';
import { PROVIDER_PACKAGE_CONTRACTS } from '~~/shared/cloud/provider-compatibility';
import type { ComputedRef, Ref } from 'vue';
import type { SessionContext } from '~/core/hooks/hook-types';
import type { CloudAccess } from '~~/shared/cloud/access';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { fetchClientSession, noteClientSessionRateLimit } from '~/composables/auth/client-session-request';
import { discardBootSession, SESSION_CHECK_TIMEOUT_MS, takeBootSession, useSsrSessionValidatedMarker } from '~/utils/boot-session';
import {
    invalidateOfflineWorkspace,
    readOfflineWorkspaceRecord,
    rememberOfflineWorkspace,
    useOfflineWorkspace,
} from './offline-workspace';

export type SessionPayload = {
    session: SessionContext | null;
    appAccessAllowed: boolean;
    offlineWorkspaceAccess?: boolean;
    workspaceItemCapability?: 'v1';
    documentPreviewCapability?: 'v1';
    explorerCapability?: 'v1';
    secretStoreEnabled?: boolean;
    cloudAccess?: CloudAccess;
    deviceConnectorsAllowed?: true;
    workspaceTemplatesEnabled?: true;
    shopEnabled?: boolean;
    canManageWorkspacePlugins?: boolean;
    workspaceHome?: WorkspaceHomeSettings;
};
type SessionRefreshOptions = {
    dedupe?: 'defer';
    revalidateOfflineWorkspace?: boolean;
    shouldCommit?: (payload: SessionPayload) => boolean | Promise<boolean>;
};
type WorkspaceHomeScope = { userId: string; workspaceId: string };

type SessionContextState = {
    data: ComputedRef<SessionPayload | null>;
    pending: Ref<boolean>;
    error: Ref<Error | null | undefined>;
    refresh: (options?: SessionRefreshOptions) => Promise<SessionPayload | void>;
    applyWorkspaceHome: (scope: WorkspaceHomeScope, settings: WorkspaceHomeSettings) => boolean;
};

// Every client refresh owns a monotonic generation. A later auth/workspace
// refresh supersedes older network work even when responses arrive out of order.
let latestRefreshGeneration = 0;

// Dozens of plugins and components call useSessionContext() while the app
// starts. When no session is cached yet they must share one automatic fetch,
// and after any failed check wait before trying again: otherwise a single
// failing check (a 403, or a 429 from the endpoint's own limit) is repeated by
// every caller and the burst itself exhausts the rate limit.
const AUTO_LOAD_COOLDOWN_MS = 10_000;
const clientPending = ref(false);
const clientError = ref<Error | null>(null);
let latestRequest: Promise<SessionPayload | void> | undefined;
let lastSessionFailureAt = 0;

/** True when SSR auth is disabled — blocks all network requests. */
function isAuthDisabled(): boolean {
    try {
        return useRuntimeConfig().public.ssrAuthEnabled !== true;
    } catch {
        // runtimeConfig unavailable (e.g. outside Nuxt lifecycle) — assume disabled
        return true;
    }
}

/**
 * Server only: copy a successful session check into the rendered payload and
 * mark it validated, so hydration reuses it instead of checking again.
 *
 * Never rely on a deferred watcher here. Vue runs a non-sync watcher created
 * during server component setup once and then stops it, so a check that
 * resolves afterwards would never reach the payload. Commit what is cached now,
 * synchronously on every change, and once the check settles. Returns the
 * commit for callers that refresh the check.
 */
export function syncSsrSessionPayload(
    source: Ref<SessionPayload | null | undefined>,
    settled: PromiseLike<unknown>,
    state: Ref<SessionPayload | null>,
    validated: Ref<boolean>,
): () => void {
    const commit = () => {
        const payload = source.value;
        if (!payload) return;
        state.value = payload;
        validated.value = true;
    };
    commit();
    watch(source, commit, { flush: 'sync' });
    void Promise.resolve(settled).then(commit, () => undefined);
    return commit;
}

/**
 * Fetch workspace-specific session context from the server.
 * - SSR: uses useFetch to hydrate state
 * - Client: uses $fetch to avoid "already mounted" warning
 *
 * Safety: when `ssrAuthEnabled` is false the composable returns static
 * unauthenticated state and never hits the network.
 *
 * On the client, a caller that finds no cached session starts one shared
 * fetch. Pass `autoLoad: false` when the caller will `refresh()` right away
 * anyway, so the same request isn't sent twice.
 */
export function useSessionContext(
    options: { autoLoad?: boolean } = {}
): SessionContextState {
    const state = useState<SessionPayload | null>('auth-session', () => null);
    const pending = import.meta.server ? ref(false) : clientPending;
    const error = import.meta.server ? ref<Error | null>(null) : clientError;

    const data = computed<SessionPayload | null>(() => state.value);
    const offline = useOfflineWorkspace();
    const applyWorkspaceHome: SessionContextState['applyWorkspaceHome'] = ({ userId, workspaceId }, settings) => {
        const current = state.value;
        if (!current?.appAccessAllowed || current.session?.user?.id !== userId
            || current.session.workspace?.id !== workspaceId
            || settings.revision < (current.workspaceHome?.revision ?? 0)) return false;
        state.value = { ...current, workspaceHome: settings };
        return true;
    };

    const refresh = async ({ dedupe, revalidateOfflineWorkspace, shouldCommit }: SessionRefreshOptions = {}) => {
        // Never fetch when auth is disabled (static builds, no server)
        if (isAuthDisabled()) {
            state.value = {
                session: null,
                appAccessAllowed: false,
            };
            return state.value;
        }

        // Offline workspace access is local only. Keep it out of the session
        // state and do not treat it as a successful server validation.
        if (import.meta.client && offline.value && (!revalidateOfflineWorkspace || !navigator.onLine)) return;

        let generation = latestRefreshGeneration;
        let request = latestRequest;
        const canJoin = dedupe === 'defer' && !shouldCommit;
        if (!canJoin || !pending.value || !request) {
            generation = ++latestRefreshGeneration;
            const ownGeneration = generation;
            pending.value = true;
            error.value = null;

            const previousRecord = import.meta.client ? readOfflineWorkspaceRecord() : null;
            const workspaceHomeBeforeRequest = state.value?.workspaceHome;
            const controller = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    const failure = new Error('Your session could not be checked in time. Please retry.');
                    failure.name = 'TimeoutError';
                    controller.abort(failure);
                    reject(failure);
                }, SESSION_CHECK_TIMEOUT_MS);
            });
            const checkSession = async () => {
                if (shouldCommit || revalidateOfflineWorkspace) {
                    discardBootSession();
                    return fetchClientSession(null, controller.signal);
                }
                const bootSession = await takeBootSession(controller.signal);
                controller.signal.throwIfAborted();
                return fetchClientSession(bootSession, controller.signal);
            };
            request = latestRequest = (async () => {
                try {
                    const payload = await Promise.race([checkSession(), deadline]);
                    controller.signal.throwIfAborted();
                    // The budget bounds remote validation. A commit guard may
                    // need to finish saving local drafts before changing scope.
                    clearTimeout(timer);
                    if (ownGeneration !== latestRefreshGeneration) return;
                    const commit = !shouldCommit || await shouldCommit(payload);
                    if (ownGeneration !== latestRefreshGeneration) return;
                    if (!commit) return payload;
                    if (import.meta.client) rememberOfflineWorkspace(payload, previousRecord);
                    const current = state.value;
                    const newerHome = current?.workspaceHome;
                    const sameScope = payload.appAccessAllowed && current?.appAccessAllowed
                        && payload.session?.user?.id === current.session?.user?.id
                        && payload.session?.workspace?.id === current.session?.workspace?.id
                        && payload.session?.role === current.session?.role;
                    state.value = sameScope && newerHome && newerHome !== workspaceHomeBeforeRequest
                        && newerHome.revision > (payload.workspaceHome?.revision ?? 0)
                        ? { ...payload, workspaceHome: newerHome }
                        : payload;
                    offline.value = null;
                    return state.value;
                } catch (err) {
                    if (ownGeneration !== latestRefreshGeneration) return;
                    if (import.meta.client && previousRecord === readOfflineWorkspaceRecord()) {
                        const status = (err as { statusCode?: number } | null)?.statusCode;
                        if (status === 401 || status === 403) {
                            invalidateOfflineWorkspace();
                            offline.value = null;
                        }
                    }
                    if (!import.meta.server) noteClientSessionRateLimit(err);
                    lastSessionFailureAt = Date.now();
                    error.value = err instanceof Error ? err : new Error(String(err));
                    throw err;
                } finally {
                    clearTimeout(timer);
                    if (ownGeneration === latestRefreshGeneration) pending.value = false;
                }
            })();
        }

        // A deferred validation follows the winner if a newer request takes
        // over. Explicit refreshes settle with the shared request state, but
        // only their own result can trigger caller-specific side effects.
        let superseded = false;
        for (;;) {
            try {
                const payload = await request;
                if (generation === latestRefreshGeneration) {
                    return superseded && !canJoin ? undefined : payload;
                }
            } catch (err) {
                if (generation === latestRefreshGeneration) {
                    if (superseded && !canJoin) return;
                    throw err;
                }
            }
            superseded = true;
            generation = latestRefreshGeneration;
            request = latestRequest;
            if (!request) return;
        }
    };

    if (import.meta.server) {
        // Skip server-side fetch when auth is disabled (static prerender)
        if (isAuthDisabled()) {
            return { data, pending, error, refresh, applyWorkspaceHome };
        }

        // Nuxt's internal fetch receives rotated credentials on the server.
        // Only forward the active provider's session cookies to this browser.
        const cookie = PROVIDER_PACKAGE_CONTRACTS[String(useRuntimeConfig().public.authProvider)]?.ssrSessionCookie;
        const event = cookie && useRequestEvent();
        const asyncData = useFetch<SessionPayload>('/api/auth/session', {
            onResponse({ response }) {
                if (!event) return;
                for (const value of response.headers.getSetCookie()) {
                    if (cookie.test(value)) appendResponseHeader(event, 'set-cookie', value);
                }
            },
            key: 'auth-session',
            dedupe: 'defer',
            retry: 0,
            timeout: SESSION_CHECK_TIMEOUT_MS,
        });

        // Hydration can reuse this check instead of repeating it.
        const commit = syncSsrSessionPayload(asyncData.data, asyncData, state, useSsrSessionValidatedMarker());

        return {
            data: computed(() => asyncData.data.value ?? state.value),
            pending: asyncData.pending,
            error: asyncData.error,
            refresh: async ({ dedupe } = {}) => {
                await asyncData.refresh(dedupe ? { dedupe } : undefined);
                commit();
            },
            applyWorkspaceHome,
        };
    }

    if (
        options.autoLoad !== false &&
        !state.value &&
        !offline.value &&
        !pending.value &&
        Date.now() - lastSessionFailureAt > AUTO_LOAD_COOLDOWN_MS
    ) {
        void refresh({ dedupe: 'defer' }).catch(() => undefined);
    }

    return {
        data,
        pending,
        error,
        refresh,
        applyWorkspaceHome,
    };
}

/**
 * Read the current cached session payload without triggering a network request.
 * Safe to call from non-component utilities (returns null when unavailable).
 */
export function getCachedSessionPayload(): SessionPayload | null {
    try {
        const state = useState<SessionPayload | null>('auth-session');
        return state.value ?? null;
    } catch {
        return null;
    }
}

export function getCachedSessionContext(): SessionContext | null {
    return getCachedSessionPayload()?.session ?? null;
}

/** Refresh the existing client session generation during bounded auth recovery. */
export async function refreshCachedSessionContext(): Promise<void> {
    await useSessionContext({ autoLoad: false }).refresh({ dedupe: 'defer' });
}

/** Fence network requests started before entering offline mode or changing identity. */
export function clearClientWorkspaceSession(): void {
    discardBootSession();
    ++latestRefreshGeneration;
    latestRequest = undefined;
    clientPending.value = false;
    clientError.value = null;
    useState<SessionPayload | null>('auth-session', () => null).value = null;
}
