/**
 * @module server/api/auth/session.get
 *
 * Purpose:
 * Retrieves the current authentication state for the active request.
 *
 * Responsibilities:
 * - Bootstraps client-side session state during hydration.
 * - Bounds verification by IP and limits anonymous IPs or verified accounts.
 * - Disables caching (`Cache-Control: no-store`) to prevent leakage.
 */
import { defineEventHandler, getRequestHeader, setResponseHeader } from 'h3';
import { resolveSessionContext } from '../../auth/session';
import { resolveEntitlements } from '../../auth/entitlements/registry';
import { templateHostEnabled } from '../../workspace-templates/store';
import { can } from '../../auth/can';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { 
    checkSyncRateLimit, 
    recordSyncRequest,
    getSyncRateLimitStats,
} from '../../utils/sync/rate-limiter';
import { getClientIp, normalizeProxyTrustConfig } from '../../utils/net/request-identity';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { canUseDeviceConnectors, resolveCloudAccess } from '../../cloud/access';
import { readWorkspaceHome } from '../../workspaces/chat-home';

/**
 * GET /api/auth/session
 *
 * Purpose:
 * Session bootstrapper.
 *
 * Behavior:
 * 1. Checks feature flag (`SSR_AUTH_ENABLED`).
 * 2. Bounds verifier traffic and applies anonymous/account limits.
 * 3. Resolves session context from cookies/tokens.
 * 4. Returns session object or null.
 *
 * Security:
 * - Never cached.
 * - Rate limited.
 */
export default defineEventHandler(async (event) => {
    // Session responses must never be cached, including the auth-disabled path.
    setResponseHeader(event, 'Cache-Control', 'no-store');

    // If SSR auth is disabled, always return null session
    if (!isSsrAuthEnabled(event)) {
        return { session: null, appAccessAllowed: false };
    }

    // Get proxy-safe client IP
    const config = useRuntimeConfig();
    const secrets = config.secrets as typeof config.secrets | undefined;
    const proxyConfig = normalizeProxyTrustConfig(config.security.proxy);
    
    const clientIP = getClientIp(event, proxyConfig) || 
        event.node.req.socket.remoteAddress || 
        'unknown';

    const reserve = (key: string, operation: string, showStats = true) => {
        enforceRateLimit(event, checkSyncRateLimit(key, operation));
        recordSyncRequest(key, operation);
        const stats = showStats ? getSyncRateLimitStats(key, operation) : null;
        if (stats) {
            setResponseHeader(event, 'X-RateLimit-Limit', String(stats.limit));
            setResponseHeader(event, 'X-RateLimit-Remaining', String(stats.remaining));
        }
    };
    // Header presence is not identity. It merely decides whether this call
    // could require verification; rejected/absent sessions still share the
    // anonymous budget. Keep a separate ceiling before provider work.
    const hasCredentialHint = Boolean(
        getRequestHeader(event, 'cookie') || getRequestHeader(event, 'authorization')
    );
    const admitted = new Set<string>();
    if (hasCredentialHint) reserve(clientIP, 'auth:session:verify', false);
    else {
        reserve(clientIP, 'auth:session');
        admitted.add('anonymous');
    }

    const session = await resolveSessionContext(event, (identity) => {
        const subject = identity ? JSON.stringify([identity.provider, identity.providerUserId]) : 'anonymous';
        if (admitted.has(subject)) return;
        reserve(identity ? subject : clientIP, identity ? 'auth:session:account' : 'auth:session');
        admitted.add(subject);
    });
    const appAccessAllowed = session.authenticated && can(session, 'workspace.read', {
        kind: 'workspace', id: session.workspace?.id,
    }).allowed;
    const shopEnabled = session.authenticated && useRuntimeConfig(event).public.features.shop.enabled;
    const canManageWorkspacePlugins = appAccessAllowed && Boolean(session.workspace) && can(session, 'plugins.manage', {
        kind: 'workspace', id: session.workspace?.id,
    }).allowed;
    const sync = getActiveSyncGatewayAdapter();
    const workspaceItemCapability = appAccessAllowed && sync?.capabilities?.workspaceItems === 'v1' ? 'v1' : undefined;
    // Independent lookups share one round of latency, including connector access.
    const [entitlements, explorerCapability, cloudAccess, workspaceHome, deviceConnectorsAllowed] = await Promise.all([
        session.authenticated ? resolveEntitlements(event, session).catch(() => []) : [],
        appAccessAllowed && session.workspace && sync
            ? sync.getExplorerCapability
                ? sync.getExplorerCapability(event, { workspaceId: session.workspace.id }).catch(() => undefined)
                : sync.capabilities?.explorer
            : undefined,
        session.authenticated ? resolveCloudAccess(event, session) : undefined,
        appAccessAllowed && session.workspace ? readWorkspaceHome(event, session, session.workspace.id) : undefined,
        appAccessAllowed ? canUseDeviceConnectors(event, session) : false,
    ]);
    const clientSession = session.authenticated
        ? {
              ...session,
              entitlements,
          }
        : null;
    return {
        session: clientSession,
        appAccessAllowed,
        ...(session.authenticated ? { shopEnabled, canManageWorkspacePlugins } : {}),
        ...(workspaceHome ? { workspaceHome } : {}),
        ...(appAccessAllowed && templateHostEnabled(event) ? { workspaceTemplatesEnabled: true } : {}),
        ...(appAccessAllowed && config.auth.offlineWorkspaceAccess === true ? { offlineWorkspaceAccess: true } : {}),
        ...(cloudAccess ? { cloudAccess } : {}),
        ...(deviceConnectorsAllowed ? { deviceConnectorsAllowed: true } : {}),
        ...(secrets?.provider ? { secretStoreEnabled: true } : {}),
        ...(appAccessAllowed && config.sync.enabled === true && typeof sync?.readDocumentPreview === 'function'
            ? { documentPreviewCapability: 'v1' as const } : {}),
        ...(workspaceItemCapability ? { workspaceItemCapability } : {}),
        ...(explorerCapability ? { explorerCapability } : {}),
    };
});
