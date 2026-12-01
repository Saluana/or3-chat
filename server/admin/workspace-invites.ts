import { createError, type H3Event } from 'h3';
import { getAuthWorkspaceStore } from '../auth/store/registry';
import type { AuthWorkspaceStore } from '../auth/store/types';
import type { AdminRequestContext } from './context';
import { getWorkspaceAccessStore } from './stores/registry';

type InviteMethod = 'createInvite' | 'listInvites' | 'revokeInvite';

export function requireInviteStore<K extends InviteMethod>(providerId: string, method: K) {
    const store = getAuthWorkspaceStore(providerId);
    if (!store || typeof store[method] !== 'function') {
        throw createError({ statusCode: 503, statusMessage: 'Selected auth store does not support invites' });
    }
    return store as AuthWorkspaceStore & Required<Pick<AuthWorkspaceStore, K>>;
}

export async function requireInviteActor(
    event: H3Event,
    context: AdminRequestContext,
    workspaceId: string,
    action: 'invite' | 'action'
) {
    const workspace = await getWorkspaceAccessStore(event).getWorkspace({ workspaceId });
    if (!workspace) throw createError({ statusCode: 404, statusMessage: 'Workspace not found' });
    const userId = context.session?.user?.id ?? workspace.ownerUserId;
    if (!userId) {
        throw createError({ statusCode: 409, statusMessage: `Workspace has no owner to attribute this ${action} to` });
    }
    return userId;
}

export const INVITES_UNAVAILABLE = 'Invites are unavailable because Convex invite functions are not deployed.';

export function isMissingInviteFunction(error: unknown, method: InviteMethod | 'listInvitesInternal') {
    return error instanceof Error && error.message.includes(`Could not find public function for 'workspaces:${method}'`);
}

export function throwInviteMutationError(error: unknown, method: 'createInvite' | 'revokeInvite'): never {
    if (isMissingInviteFunction(error, method)) {
        throw createError({ statusCode: 503, statusMessage: INVITES_UNAVAILABLE });
    }
    throw error;
}
