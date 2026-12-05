import { createError, getHeader, setResponseHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import type { SessionContext } from '~/core/hooks/hook-types';
import { can, requireCan } from '../auth/can';
import { resolveSessionContext } from '../auth/session';
import { getAuthWorkspaceStore } from '../auth/store/registry';
import { checkRateLimit } from '../utils/rate-limit';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { isServerProjectExecutionSupported } from '../utils/chat/project-policy';
import { canonicalHistoryContext } from '../utils/chat/canonical-history-context';
import { cloudConnectorMessages, type CloudConnectorFailure } from '~~/shared/chat/cloud-connectors';

export function connectorFailure(status: CloudConnectorFailure, account?: { account: string | null; accountId: string | null }) {
    return createError({ statusCode: status === 'sign-in-expired' ? 409 : status === 'incompatible' ? 422 : 503,
        statusMessage: cloudConnectorMessages[status], message: cloudConnectorMessages[status], data: { status, ...account } });
}
export const denied = () => createError({ statusCode: 403, statusMessage: 'This connector is unavailable for this chat.' });
export const changed = () => createError({ statusCode: 409, statusMessage: 'This connection changed. Refresh and try again.' });

export function connectorAccess(session: SessionContext | null, scope: 'active' | 'owned-template-target' = 'active') {
    if (!session?.authenticated || !session.user?.id || !session.workspace?.id)
        throw createError({ statusCode: 401, statusMessage: 'Sign in to use connectors.' });
    const verifiedSession: SessionContext = session;
    const userId = session.user.id;
    const workspaceId = session.workspace.id;
    const resource = { kind: 'workspace', id: workspaceId };
    requireCan(session, 'workspace.write', resource);
    async function authorize(manage = false) {
        const config = useRuntimeConfig();
        const store = getAuthWorkspaceStore(config.sync.provider || config.public.sync.provider || 'convex');
        if (!store) throw denied();
        const memberships = await store.listUserWorkspaces(userId);
        const current = scope === 'owned-template-target'
            ? memberships.find(row => row.id === workspaceId && row.role === 'owner')
            : memberships.find(row => row.isActive) ?? memberships[0];
        if (current?.id !== workspaceId) throw denied();
        requireCan({ ...verifiedSession, role: current.role }, manage ? 'workspace.settings.manage' : 'workspace.write', resource);
    }
    return { userId, workspaceId, provider: session.provider, authorize,
        canManage: can(session, 'workspace.settings.manage', resource).allowed };
}
export type ConnectorAccess = ReturnType<typeof connectorAccess>;

export async function requireConnectorThread(access: ConnectorAccess, threadId: unknown, signal: AbortSignal, options: { allowProject?: boolean } = {}) {
    signal.throwIfAborted();
    if (typeof threadId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) throw denied();
    await access.authorize();
    const config = useRuntimeConfig();
    const history = canonicalHistoryContext({ subject: access.userId, workspaceId: access.workspaceId,
        threadId, syncProviderId: config.sync.provider || config.public.sync.provider || 'convex',
        signal, permission: 'workspace.write' });
    const result = await history.read({ kind: 'thread', thread_id: threadId });
    if (result.status !== 'ok' || result.thread?.id !== threadId || result.thread.deleted) throw denied();
    if (!options.allowProject && !isServerProjectExecutionSupported(result)) throw denied();
    await access.authorize();
    signal.throwIfAborted();
    return { history, thread: result.thread };
}

export async function connectorRequestAccess(event: H3Event, compareTab: boolean, rateScope = 'cloud-connectors') {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    setResponseHeader(event, 'Referrer-Policy', 'no-referrer');
    if (!isSsrAuthEnabled(event)) throw createError({ statusCode: 404 });
    const access = connectorAccess(await resolveSessionContext(event));
    if (compareTab && getHeader(event, 'x-or3-account') !== JSON.stringify([access.provider, access.userId, access.workspaceId]))
        throw changed();
    // Calls, approvals, list refreshes, job checks and sign-ins share this limit, so a busy agent stays well under it.
    if (!await checkRateLimit(rateScope + ':' + access.userId, { max: 240, window: 60 })) {
        setResponseHeader(event, 'Retry-After', 60);
        throw createError({ statusCode: 429, statusMessage: 'Too many connector requests. Wait a minute and try again.' });
    }
    await access.authorize();
    return access;
}
