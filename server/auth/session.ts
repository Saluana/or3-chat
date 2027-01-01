/**
 * @module server/auth/session.ts
 *
 * Purpose:
 * High-level session resolution for Nitro requests. This module orchestrates
 * the transition from raw request data (cookies/headers) to a fully hydrated
 * internal session context, including workspace and role resolution.
 *
 * Architecture:
 * - **Per-Request Caching**: Results are stored in `event.context` to ensure
 *   consistent session data throughout a single request's lifecycle and avoid
 *   redundant network calls to auth providers or databases.
 * - **Isolation**: Uses a generated `requestId` for cache isolation.
 * - **Live Authorization**: The cross-request cache only saves identity and
 *   provisioning work. Its workspace and role are checked against the store on
 *   every reuse, as is a deployment-admin grant, because another worker may
 *   have changed either.
 * - **Provider-Agnostic**: Delegates to registered `AuthProvider` implementations.
 *
 * Flow:
 * 1. Check if SSR auth is enabled for the request.
 * 2. Attempt to resolve identity from the configured `AuthProvider` (e.g., Clerk).
 * 3. Resolve or provision the workspace/user mapping via the sync backend (Convex).
 * 4. Check for deployment-level administrative privileges.
 * 5. Return and cache the unified `SessionContext`.
 */
import type { H3Event } from 'h3';
import { createError } from 'h3';
import { deleteCookie, getCookie } from 'h3';
import { TEMPLATE_INTENT } from '../workspace-templates/store';
import { LRUCache } from 'lru-cache';
import type { SessionContext } from '~/core/hooks/hook-types';
import type { ProviderSession } from './types';
import { getAuthProvider } from './registry';
import { assertAccountOpen } from '../utils/account-deletion/registry';
import { useRuntimeConfig } from '#imports';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { recordSessionResolution, recordProviderError } from './metrics';
import { CLERK_PROVIDER_ID } from '~~/shared/cloud/provider-ids';
import { getDeploymentAdminChecker } from './deployment-admin';
import {
    clearRejectedTeamCookie,
    evaluateUnknownUserRegistration,
    INVITE_TOKEN_COOKIE,
    resolveRegistrationMode,
} from './registration';
import { emitWebhookSystemHook } from '../utils/webhooks/runtime';
import { provisionWorkspaceDefaults } from '../workspaces/provisioning';

const SESSION_CONTEXT_KEY_PREFIX = '__or3_session_context_';
const REQUEST_ID_KEY = '__or3_request_id';

// Never copy token claims to the public session or the cross-request cache.
// In particular, only the provider session verified on THIS request may
// attest factor age or the Basic Auth session ID for a closure confirmation.
const requestIdentities = new WeakMap<H3Event, ProviderSession>();
export function verifiedAccountSession(event: H3Event) {
    return requestIdentities.get(event);
}
const DEFAULT_SHARED_SESSION_CACHE_TTL_MS = 60_000;
const MAX_SHARED_SESSION_CACHE_ENTRIES = 2_000;

let nextAuthorizationRevision = 1;
let globalAuthorizationRevision = 0;
const identityAuthorizationRevisions = new Map<string, number>();
const storeAuthorizationRevisions = new Map<string, number>();

type SharedSessionCacheEntry = {
    session: SessionContext;
    expiresAtMs: number;
};

const sharedSessionCache = new LRUCache<string, SharedSessionCacheEntry>({
    max: MAX_SHARED_SESSION_CACHE_ENTRIES,
});

function getSharedSessionCacheKey(
    providerId: string,
    providerUserId: string,
    storeId: string
): string {
    return `${providerId}:${providerUserId}:${storeId}`;
}

function getIdentityAuthorizationRevisionKey(
    providerId: string,
    providerUserId: string,
    storeId: string
): string {
    return `${providerId}:${providerUserId}:${storeId}`;
}

/** Internal invalidation stamp for fencing awaited authorization reads. */
export function getAuthorizationRevision(
    providerId: string,
    providerUserId: string,
    storeId: string
): number {
    return Math.max(
        globalAuthorizationRevision,
        storeAuthorizationRevisions.get(storeId) ?? 0,
        identityAuthorizationRevisions.get(
            getIdentityAuthorizationRevisionKey(providerId, providerUserId, storeId)
        ) ?? 0
    );
}

function advanceAuthorizationRevision(): number {
    const revision = nextAuthorizationRevision;
    nextAuthorizationRevision += 1;
    return revision;
}

function clearSharedSessionCacheEntry(
    providerId: string | undefined,
    providerUserId: string | undefined,
    storeId?: string
): void {
    if (!providerId || !providerUserId) {
        if (storeId) {
            const storeSuffix = `:${storeId}`;
            for (const key of sharedSessionCache.keys()) {
                if (key.endsWith(storeSuffix)) {
                    sharedSessionCache.delete(key);
                }
            }
            return;
        }

        sharedSessionCache.clear();
        return;
    }

    if (storeId) {
        sharedSessionCache.delete(
            getSharedSessionCacheKey(providerId, providerUserId, storeId)
        );
        return;
    }

    const prefix = `${providerId}:${providerUserId}:`;
    for (const key of sharedSessionCache.keys()) {
        if (key.startsWith(prefix)) {
            sharedSessionCache.delete(key);
        }
    }
}

/** Neither trust cached access nor report an outage as a sign-out or a lost permission. */
function permissionsUnavailable(stage: string, error: unknown) {
    console.error('[auth:session] Permission check failed:', {
        error: error instanceof Error ? error.message : String(error),
        stage,
    });
    return createError({ statusCode: 503, statusMessage: 'Workspace permissions unavailable' });
}

/** Invalidation reaches only this process, so the store decides whether a cached role still holds. */
async function isMembershipCurrent(session: SessionContext, storeId: string): Promise<boolean> {
    const userId = session.user?.id;
    const workspaceId = session.workspace?.id;
    const { getAuthWorkspaceStore } = await import('./store/registry');
    const store = getAuthWorkspaceStore(storeId);
    if (!store || !userId || !workspaceId) return false;
    const memberships = await store.listUserWorkspaces(userId, workspaceId).catch((error: unknown) => {
        throw permissionsUnavailable('workspace.revalidate', error);
    });
    return memberships.find(workspace => workspace.id === workspaceId)?.role === session.role;
}

function getConfiguredSessionCacheTtlMs(config: ReturnType<typeof useRuntimeConfig>): number {
    const candidate = Number(
        (config.auth as { sessionCacheTtlMs?: unknown } | undefined)
            ?.sessionCacheTtlMs
    );
    if (!Number.isFinite(candidate) || candidate <= 0) {
        return DEFAULT_SHARED_SESSION_CACHE_TTL_MS;
    }
    return Math.floor(candidate);
}

function getSessionCacheTtlMs(
    config: ReturnType<typeof useRuntimeConfig>,
    providerSession: ProviderSession
): number {
    const configured = getConfiguredSessionCacheTtlMs(config);
    const untilProviderExpiry = providerSession.expiresAt.getTime() - Date.now();
    if (!Number.isFinite(untilProviderExpiry) || untilProviderExpiry <= 0) {
        return 1;
    }
    return Math.max(1, Math.min(configured, Math.floor(untilProviderExpiry)));
}

type SessionProvisioningFailureMode =
    | 'throw'
    | 'unauthenticated'
    | 'service-unavailable';

function getSessionProvisioningFailureMode(
    config: ReturnType<typeof useRuntimeConfig>
): SessionProvisioningFailureMode {
    const candidate = (config.auth as { sessionProvisioningFailure?: unknown } | undefined)
        ?.sessionProvisioningFailure;
    if (
        candidate === 'throw' ||
        candidate === 'unauthenticated' ||
        candidate === 'service-unavailable'
    ) {
        return candidate;
    }
    return 'throw';
}

/**
 * Purpose:
 * Resolves the full session context for an H3 event.
 *
 * Behavior:
 * - Automatically caches the result in the event context.
 * - Handles workspace auto-provisioning via the sync backend.
 * - Distinguishes absent identity from a temporarily unavailable provider.
 *
 * @param event - The Nitro request event.
 * @returns A promise resolving to the final `SessionContext`.
 *
 * @example
 * ```ts
 * export default defineEventHandler(async (event) => {
 *   const session = await resolveSessionContext(event);
 *   if (!session.authenticated) {
 *     throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
 *   }
 *   return { user: session.user };
 * });
 * ```
 */
type VerifiedSessionIdentity = { provider: string; providerUserId: string };
type AdmitSessionLookup = (identity: VerifiedSessionIdentity | null) => void;

export async function resolveSessionContext(
    event: H3Event,
    admit?: AdmitSessionLookup
): Promise<SessionContext> {
    return resolveSessionContextAttempt(event, 2, admit);
}

// Provider gateways resolve their session from the event. Keep the original request and
// shared session cache intact when operating on a separately verified workspace membership.
export function eventForWorkspace(event: H3Event, verified: SessionContext): H3Event {
    const provider = useRuntimeConfig().auth.provider || CLERK_PROVIDER_ID;
    const key = SESSION_CONTEXT_KEY_PREFIX + event.context[REQUEST_ID_KEY] + '_' + provider;
    const current = event.context[key] as SessionContext | undefined;
    if (!verified.authenticated || !verified.user || verified.user.id !== current?.user?.id)
        throw createError({ statusCode: 403 });
    return Object.create(event, { context: { value: { ...event.context, [key]: verified } } });
}

async function resolveSessionContextAttempt(
    event: H3Event,
    retriesRemaining: number,
    admit?: AdmitSessionLookup
): Promise<SessionContext> {
    // Generate or retrieve request ID for cache isolation
    let requestId = event.context[REQUEST_ID_KEY] as string | undefined;
    if (!requestId) {
        requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
        event.context[REQUEST_ID_KEY] = requestId;
    }

    // Get provider from config for cache key
    const config = useRuntimeConfig();
    const providerId = config.auth.provider || CLERK_PROVIDER_ID;
    const cacheKey = `${SESSION_CONTEXT_KEY_PREFIX}${requestId}_${providerId}`;

    // Check cache first
    if (event.context[cacheKey]) {
        const cached = event.context[cacheKey] as SessionContext;
        if (cached.authenticated && cached.provider && cached.providerUserId) {
            assertAccountOpen(cached.provider, cached.providerUserId, cached.user?.id);
        }
        admit?.(cached.authenticated && cached.provider && cached.providerUserId ? {
            provider: cached.provider, providerUserId: cached.providerUserId,
        } : null);
        return cached;
    }

    // If SSR auth disabled, return unauthenticated
    if (!isSsrAuthEnabled(event)) {
        const nullSession: SessionContext = { authenticated: false };
        event.context[cacheKey] = nullSession;
        return nullSession;
    }

    // Get provider from config
    const provider = getAuthProvider(providerId);

    if (!provider) {
        admit?.(null);
        const nullSession: SessionContext = { authenticated: false };
        event.context[cacheKey] = nullSession;
        return nullSession;
    }

    // Resolve provider session
    let providerSession: ProviderSession | null = null;
    try {
        providerSession = await provider.getSession(event);
    } catch (error) {
        recordProviderError();
        recordSessionResolution(false);
        // Log structured error for diagnostics
        console.error('[auth:session] Provider session fetch failed:', {
            provider: providerId,
            error: error instanceof Error ? error.message : String(error),
            stage: 'provider.getSession',
        });
        // A provider outage must not look like logout. Deny protected work while
        // giving clients a retryable failure; only a verified absent session is 401.
        if (
            typeof error === 'object' && error !== null &&
            'statusCode' in error &&
            (error.statusCode === 401 || error.statusCode === 403)
        ) {
            admit?.(null);
            throw error;
        }
        if (import.meta.dev) throw error;
        throw createError({
            statusCode: 503,
            statusMessage: 'Identity provider temporarily unavailable',
        });
    }

    if (!providerSession) {
        admit?.(null);
        recordSessionResolution(true);
        const nullSession: SessionContext = { authenticated: false };
        event.context[cacheKey] = nullSession;
        return nullSession;
    }

    // Check persisted closure even on another worker and before invite
    // acceptance or the first lookup capable of recreating a deleted user.
    const checkIdentity = (userId?: string) =>
        assertAccountOpen(providerSession.provider, providerSession.user.id, userId);
    checkIdentity();
    requestIdentities.set(event, providerSession);

    // Only the configured provider can supply an identity. Admit it before
    // workspace/registration work (including invite consumption).
    admit?.({ provider: providerSession.provider, providerUserId: providerSession.user.id });

    const storeId =
        (config.sync as { provider?: string } | undefined)?.provider ||
        (config.public as {
            sync?: { provider?: string };
        }).sync?.provider ||
        'convex';
    const sharedCacheKey = getSharedSessionCacheKey(
        providerSession.provider,
        providerSession.user.id,
        storeId
    );
    const sharedCached = sharedSessionCache.get(sharedCacheKey);
    if (sharedCached) {
        if (sharedCached.expiresAtMs > Date.now()) {
            const checker = getDeploymentAdminChecker(event, sharedCached.session.user?.id);
            const revision = getAuthorizationRevision(providerSession.provider, providerSession.user.id, storeId);
            const readAdminGrant = async () => {
                try {
                    return await checker.checkDeploymentAdmin(providerSession.user.id, providerSession.provider);
                } catch (error) {
                    throw permissionsUnavailable('admin.revalidate', error);
                }
            };
            const [currentAdmin, membershipCurrent] = await Promise.all([
                // A cached grant may have been revoked on another worker.
                sharedCached.session.deploymentAdmin || checker.revalidateCachedSession
                    ? readAdminGrant()
                    : sharedCached.session.deploymentAdmin,
                isMembershipCurrent(sharedCached.session, storeId),
            ]);
            if (membershipCurrent && revision === getAuthorizationRevision(providerSession.provider, providerSession.user.id, storeId)
                && currentAdmin === sharedCached.session.deploymentAdmin) {
                checkIdentity(sharedCached.session.user?.id);
                recordSessionResolution(true);
                event.context[cacheKey] = sharedCached.session;
                if (getCookie(event, TEMPLATE_INTENT)) deleteCookie(event, TEMPLATE_INTENT, { path: '/' });
                return sharedCached.session;
            }
        }
        if (sharedSessionCache.get(sharedCacheKey) === sharedCached) sharedSessionCache.delete(sharedCacheKey);
    }

    // Capture before any store reads. An invalidation must not bless in-flight
    // workspace/role data with the newer revision when it reaches the cache.
    const authorizationRevision = getAuthorizationRevision(
        providerSession.provider, providerSession.user.id, storeId
    );
    const authorizationChanged = () => authorizationRevision !== getAuthorizationRevision(
        providerSession.provider, providerSession.user.id, storeId
    );
    const retryResolution = (): Promise<SessionContext> => retriesRemaining > 0
        ? resolveSessionContextAttempt(event, retriesRemaining - 1, admit)
        : Promise.reject(createError({
            statusCode: 503,
            statusMessage: 'Workspace permissions changed; please retry',
        }));

    // Map provider session to internal user/workspace via the configured AuthWorkspaceStore
    try {
        // Get the configured workspace store based on sync provider
        const { getAuthWorkspaceStore } = await import('./store/registry');
        const store = getAuthWorkspaceStore(storeId);

        if (!store) {
            throw new Error(
                `[auth:session] AuthWorkspaceStore not registered for provider: ${storeId}`
            );
        }

        const registrationMode = resolveRegistrationMode(config);

        let userId: string;
        let teamInvite = false;
        let signupWorkspace: { workspaceId: string; workspaceName: string; created: boolean } | undefined;
        const existingUser = store.getUser
            ? await store.getUser({
                  provider: providerSession.provider,
                  providerUserId: providerSession.user.id,
              })
            : null;

        checkIdentity(existingUser?.userId);
        if (existingUser) {
            userId = existingUser.userId;
        } else {
            const registrationDecision = await evaluateUnknownUserRegistration({
                event,
                store,
                mode: registrationMode,
                email: providerSession.user.email,
                bootstrapEmail: (config.auth as { bootstrapEmail?: string } | undefined)
                    ?.bootstrapEmail,
            });

            if (!registrationDecision.allowed) {
                if (registrationDecision.reason === 'invite_unsupported') {
                    throw createError({
                        statusCode: 503,
                        statusMessage:
                            'Invite-only registration is enabled but the selected auth store does not support invites.',
                    });
                }

                if (registrationDecision.reason === 'invite_secret_missing') {
                    throw createError({
                        statusCode: 503,
                        statusMessage:
                            'Invite-only registration is enabled but invite token secret is not configured.',
                    });
                }

                if (registrationDecision.reason === 'disabled') {
                    throw createError({
                        statusCode: 403,
                        statusMessage:
                            'Registration is currently disabled. Please contact an administrator.',
                    });
                }

                throw createError({
                    statusCode: 403,
                    data: { code: registrationDecision.reason },
                    statusMessage:
                        registrationDecision.reason === 'invite_required'
                            ? 'A valid invite is required to register.'
                            : 'Invite token is invalid or expired.',
                });
            }

            checkIdentity();
            if (registrationDecision.invite) {
                const invite = registrationDecision.invite;
                const signup = 'purpose' in invite.payload;
                teamInvite = !signup;
                const acceptTeamInvite = invite.selectTeamWorkspace ? store.acceptInviteAndProvisionUser : store.acceptInviteWithPersonalWorkspace;
                if (signup ? typeof store.acceptSignupInviteAndProvisionUser !== 'function' : typeof acceptTeamInvite !== 'function') {
                    throw createError({
                        statusCode: 503,
                        statusMessage: 'Auth store missing atomic invite provisioning capability.',
                    });
                }

                const providerEmail =
                    providerSession.user.email?.trim().toLowerCase() ?? '';
                const inviteEmail =
                    registrationDecision.invite.payload.email.trim().toLowerCase();
                if (!providerEmail || providerEmail !== inviteEmail) {
                    throw createError({
                        statusCode: 403,
                        statusMessage: 'This invitation is for a different email address. Check for typos or use the email that received the invite.',
                    });
                }

                let createdUser = false;
                if ('purpose' in invite.payload) {
                    const result = await store.acceptSignupInviteAndProvisionUser!({
                        provider: providerSession.provider, provider_user_id: providerSession.user.id,
                        email: providerEmail, display_name: providerSession.user.displayName,
                        invite_id: invite.payload.invite_id, token_hash: invite.tokenHash,
                    });
                    if (!result.ok) throw createError({ statusCode: 403, statusMessage: 'Invite token is invalid or expired.' });
                    userId = result.user_id;
                    createdUser = result.created;
                    if (result.created) {
                        signupWorkspace = { workspaceId: result.workspace_id, workspaceName: result.workspace_name, created: true };
                    } else {
                        // Replay is a receipt. Resolve current membership without recreating anything.
                        const memberships = await store.listUserWorkspaces(userId);
                        const current = memberships.find(w => w.isActive) ?? memberships[0];
                        if (!current) throw createError({ statusCode: 403, statusMessage: 'Workspace access is unavailable.' });
                        signupWorkspace = { workspaceId: current.id, workspaceName: current.name, created: false };
                    }
                } else {
                    const result = await acceptTeamInvite!.call(store, {
                        provider: providerSession.provider, providerUserId: providerSession.user.id,
                        email: providerEmail, displayName: providerSession.user.displayName,
                        workspaceId: invite.payload.workspaceId, tokenHash: invite.tokenHash,
                    });
                    if (!result.ok) {
                        clearRejectedTeamCookie(event, registrationMode, invite.token);
                        throw createError({ statusCode: 403, statusMessage: 'Invite token is invalid or expired.' });
                    }
                    userId = result.userId;
                    createdUser = result.createdUser;
                    if (result.personalWorkspace) signupWorkspace = { ...result.personalWorkspace, created: true };
                }
                checkIdentity(userId);
                if (createdUser) {
                    try {
                        await emitWebhookSystemHook('auth.user:action:created', {
                            userId, provider: providerSession.provider, email: providerSession.user.email ?? null,
                        });
                    } catch (error) {
                        console.warn('[auth:session] Post-signup hook failed', error);
                    }
                }

                deleteCookie(event, INVITE_TOKEN_COOKIE, {
                    path: '/',
                });
            } else {
                const created = await store.getOrCreateUser({
                    provider: providerSession.provider,
                    providerUserId: providerSession.user.id,
                    email: providerSession.user.email,
                    displayName: providerSession.user.displayName,
                });
                userId = created.userId;
                checkIdentity(userId);
                if (created.firstWorkspace) signupWorkspace = { ...created.firstWorkspace, created: true };
                // Concurrent requests can both miss the initial lookup. Prefer
                // the store's atomic result when the provider supports it.
                if (created.createdUser !== false) {
                    await emitWebhookSystemHook('auth.user:action:created', {
                        userId,
                        provider: providerSession.provider,
                        email: providerSession.user.email ?? null,
                    });
                }
            }
        }

        checkIdentity(userId);
        // Get or create default workspace
        const { workspaceId, workspaceName, created } =
            signupWorkspace ?? await store.getOrCreateDefaultWorkspace(userId);

        checkIdentity(userId);
        // A template supplies its selected plugins during setup in place of site defaults.
        const templateAssigned = getCookie(event, TEMPLATE_INTENT) && await (await import('../workspace-templates/signup'))
            .consumeSignupIntent(event, userId, created && !existingUser && !teamInvite ? workspaceId : undefined);
        if (created && !templateAssigned) {
            checkIdentity(userId);
            try {
                const provisioning = await provisionWorkspaceDefaults(event, workspaceId, { ownerUserId: userId, name: workspaceName });
                if (provisioning.warnings.length) {
                    console.warn('[auth:session] New workspace plugin defaults need attention', {
                        workspaceId, warnings: provisioning.warnings,
                    });
                }
            } catch (error) {
                console.warn('[auth:session] Failed to provision new workspace defaults', {
                    workspaceId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        // Get workspace role
        const role = await store.getWorkspaceRole({ userId, workspaceId });

        if (!role) {
            throw new Error(
                `[auth:session] User ${userId} has no access to workspace ${workspaceId}`
            );
        }

        // Check if user has deployment admin access using the provider-agnostic checker
        const adminChecker = getDeploymentAdminChecker(event, userId);
        const deploymentAdmin = await adminChecker.checkDeploymentAdmin(
            providerSession.user.id,
            providerSession.provider
        );

        if (authorizationChanged()) {
            // Return the retry promise without awaiting inside the provisioning
            // catch: transient contention must never become a signed-out session.
            return retryResolution();
        }

        checkIdentity(userId);
        const workspaceInfo = {
            id: workspaceId,
            name: workspaceName,
            role,
        };

        const sessionContext: SessionContext = {
            authenticated: true,
            provider: providerSession.provider,
            providerUserId: providerSession.user.id,
            user: {
                id: userId,
                email: providerSession.user.email,
                displayName: providerSession.user.displayName,
            },
            workspace: {
                id: workspaceInfo.id,
                name: workspaceInfo.name,
            },
            role: workspaceInfo.role,
            expiresAt: providerSession.expiresAt.toISOString(),
            deploymentAdmin,
            authorizationRevision,
        };

        recordSessionResolution(true);
        // Cache result
        event.context[cacheKey] = sessionContext;
        sharedSessionCache.set(sharedCacheKey, {
            session: sessionContext,
            expiresAtMs: Date.now() + getSessionCacheTtlMs(config, providerSession),
        });
        return sessionContext;
    } catch (error) {
        // An account fence must not be downgraded to a provisioning error
        // or treated as an anonymous session by the failure policy.
        checkIdentity();
        if (authorizationChanged()) return retryResolution();
        recordSessionResolution(false);
        // Log structured error for workspace provisioning failures
        console.error('[auth:session] Workspace provisioning failed:', {
            provider: providerSession.provider,
            userId: providerSession.user.id,
            error: error instanceof Error ? error.message : String(error),
            stage: 'workspace.provision',
        });
        const provisioningFailure = getSessionProvisioningFailureMode(config);

        if (provisioningFailure === 'unauthenticated') {
            console.error('[auth:session] Provisioning failure mode: unauthenticated', {
                provider: providerSession.provider,
                userId: providerSession.user.id,
            });
            const nullSession: SessionContext = { authenticated: false };
            event.context[cacheKey] = nullSession;
            return nullSession;
        }

        if (provisioningFailure === 'service-unavailable') {
            throw createError({
                statusCode: 503,
                statusMessage: 'Service Unavailable',
            });
        }

        throw error;
    }
}

/**
 * Internal API.
 *
 * Purpose:
 * Clear shared cross-request session cache. Intended for tests.
 */
export function _resetSharedSessionCache(): void {
    sharedSessionCache.clear();
    identityAuthorizationRevisions.clear();
    storeAuthorizationRevisions.clear();
    globalAuthorizationRevision = 0;
    nextAuthorizationRevision = 1;
}

/**
 * Internal API.
 *
 * Purpose:
 * Invalidates cross-request session cache for a specific authenticated identity.
 * Use this when workspace membership/selection mutates and the next request must
 * resolve fresh session context immediately.
 */
export function invalidateSharedSessionCacheForIdentity(input: {
    provider?: string;
    providerUserId?: string;
    storeId?: string;
}): void {
    clearSharedSessionCacheEntry(input.provider, input.providerUserId, input.storeId);

    const revision = advanceAuthorizationRevision();
    if (input.provider && input.providerUserId && input.storeId) {
        identityAuthorizationRevisions.set(
            getIdentityAuthorizationRevisionKey(
                input.provider,
                input.providerUserId,
                input.storeId
            ),
            revision
        );
        return;
    }

    if (input.storeId) {
        storeAuthorizationRevisions.set(input.storeId, revision);
        return;
    }

    globalAuthorizationRevision = revision;
}

// Only a server-owned job may open a provider event. No browser session,
// cookies, deployment-admin privileges or request headers are carried over.
export async function backgroundWorkspaceEvent<T = never>(job: import('../utils/background-jobs/types').BackgroundJob,
    input?: { url: string; bytes: Buffer; type: string; method: 'POST' | 'PUT' },
    readAhead?: { previous?: SessionContext; start: (event: H3Event, session: SessionContext) => T }) {
    const { getChatJobExecution } = await import('../utils/background-jobs/types');
    const { getAuthWorkspaceStore } = await import('./store/registry');
    const { requireCan } = await import('./can');
    const { createEvent } = await import('h3');
    const { IncomingMessage, ServerResponse } = await import('node:http');
    const { Socket } = await import('node:net');
    const execution = getChatJobExecution(job);
    const binding = execution?.media;
    const config = useRuntimeConfig();
    const provider = config.auth.provider || CLERK_PROVIDER_ID;
    if (!execution || !binding || !job.syncProviderId || binding.provider !== provider ||
        job.syncProviderId !== config.public.sync.provider) throw createError({ statusCode: 403 });
    const sessionKey = SESSION_CONTEXT_KEY_PREFIX + 'job-' + job.id + '_' + provider;
    const makeSession = (workspace: SessionContext['workspace'], role: SessionContext['role']): SessionContext => ({
        authenticated: true, user: { id: job.userId }, provider, providerUserId: binding.providerUserId, workspace, role,
    });
    function makeEvent(session: SessionContext) {
        const req = new IncomingMessage(new Socket());
        req.method = input?.method ?? 'GET';
        req.url = input?.url ?? '/';
        req.headers = { host: 'localhost', 'x-forwarded-host': 'localhost', 'x-forwarded-proto': 'http', origin: 'http://localhost', 'x-or3-cloud-intent': 'mutation',
            'content-type': input?.type ?? 'application/json', 'content-length': String(input?.bytes.length ?? 0) };
        if (input) req.push(input.bytes);
        req.push(null);
        const event = createEvent(req, new ServerResponse(req));
        // Internal handlers bypass Nitro's onRequest hook. Runtime config needs its request context.
        event.context.nitro = { errors: [] };
        event.context[REQUEST_ID_KEY] = 'job-' + job.id;
        event.context[sessionKey] = session;
        return event;
    }
    // Only speculative reads may use the previous membership. Always check
    // live membership and write access, and restart reads on a role/name change.
    const previous = readAhead?.previous;
    let candidate: { event: H3Event; reads: T } | undefined;
    if (readAhead && previous?.user?.id === job.userId && previous.provider === provider &&
        previous.providerUserId === binding.providerUserId && previous.workspace?.id === execution.workspaceId) {
        assertAccountOpen(provider, binding.providerUserId, job.userId);
        const snapshot = makeSession({ id: execution.workspaceId, name: previous.workspace.name }, previous.role);
        const event = makeEvent(snapshot);
        candidate = { event, reads: readAhead.start(event, snapshot) };
    }
    const store = getAuthWorkspaceStore(job.syncProviderId);
    const member = (await store?.listUserWorkspaces(job.userId, execution.workspaceId))?.find(row => row.id === execution.workspaceId);
    if (!member) throw createError({ statusCode: 403 });
    assertAccountOpen(provider, binding.providerUserId, job.userId);
    const session = makeSession({ id: member.id, name: member.name }, member.role);
    requireCan(session, 'workspace.write', { kind: 'workspace', id: execution.workspaceId });
    if (candidate && previous && previous.role === session.role && previous.workspace?.name === member.name) {
        candidate.event.context[sessionKey] = session;
        return { ...candidate, session };
    }
    const event = makeEvent(session);
    return { event, session, reads: readAhead?.start(event, session) };
}
