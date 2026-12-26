/**
 * @module server/api/workspaces/_helpers
 *
 * Purpose:
 * Shared helpers for workspace SSR endpoints.
 */
import type { H3Event } from 'h3';
import { createError, getHeader } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import { resolveSessionContext } from '../../auth/session';
import { requireCan } from '../../auth/can';
import { getAuthWorkspaceStore } from '../../auth/store/registry';
import type { AuthWorkspaceStore } from '../../auth/store/types';
import { useRuntimeConfig } from '#imports';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';

export async function requireWorkspaceSession(
    event: H3Event
): Promise<SessionContext & { authenticated: true }> {
    if (!isSsrAuthEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }

    const session = await resolveSessionContext(event);
    const owner = getHeader(event, 'x-or3-account-id');
    if (owner !== undefined && owner !== session.user?.id) {
        throw createError({ statusCode: 401, statusMessage: 'Workspace session changed' });
    }
    requireCan(session, 'workspace.read', {
        kind: 'workspace',
        id: session.workspace?.id,
    });

    if (!session.authenticated) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    return session as SessionContext & { authenticated: true };
}

export function resolveWorkspaceStore(event: H3Event): AuthWorkspaceStore {
    const config = useRuntimeConfig(event);
    const publicSyncProvider = (
        config.public as { sync?: { provider?: string } }
    ).sync?.provider;
    const serverSyncProvider = (config as { sync?: { provider?: string } }).sync?.provider;
    const storeId =
        publicSyncProvider ||
        serverSyncProvider ||
        'convex';
    const store = getAuthWorkspaceStore(storeId);
    if (!store) {
        throw createError({
            statusCode: 500,
            statusMessage:
                `AuthWorkspaceStore not registered for provider "${storeId}". ` +
                `Install the provider package that registers this store (e.g. or3-provider-${storeId}).`,
        });
    }
    return store;
}

/**
 * Build an authorization context for a workspace the caller belongs to, even
 * when it is not their currently active workspace.
 */
export async function resolveTargetWorkspaceSession(
    session: SessionContext & { authenticated: true },
    store: AuthWorkspaceStore,
    workspaceId: string
): Promise<SessionContext> {
    const userId = session.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    const targetMembership = (await store.listUserWorkspaces(userId)).find(
        (workspace) => workspace.id === workspaceId
    );
    if (!targetMembership) {
        throw createError({ statusCode: 403, statusMessage: 'Forbidden' });
    }

    return {
        ...session,
        workspace: {
            id: targetMembership.id,
            name: targetMembership.name,
        },
        role: targetMembership.role,
    };
}
