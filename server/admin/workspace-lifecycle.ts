import { createError, getRouterParam, type H3Event } from 'h3';
import type { withAdminJournal } from './activity/journal';
import type { AdminRequestContext } from './context';
import { invalidateSharedSessionCacheForIdentity } from '../auth/session';
import { getWorkspaceAccessStore } from './stores/registry';

export async function changeWorkspaceDeletion(
    event: H3Event,
    context: AdminRequestContext,
    action: 'delete' | 'restore',
    journal?: typeof withAdminJournal
) {
    const workspaceId = getRouterParam(event, 'id');
    if (!workspaceId) {
        throw createError({ statusCode: 400, statusMessage: 'Workspace ID is required' });
    }

    const store = getWorkspaceAccessStore(event);
    const mutate = async () => {
        if (action === 'delete') await store.softDeleteWorkspace({ workspaceId, deletedAt: Date.now() });
        else await store.restoreWorkspace({ workspaceId });
        // Membership of every affected principal changes before hooks or journaling finish.
        invalidateSharedSessionCacheForIdentity({});
    };

    const actorId = () => context.principal.kind === 'super_admin'
        ? context.principal.username
        : context.principal.userId;
    if (journal) {
        await journal({
            actor: actorId(),
            action: `workspace.${action}`,
            target: { kind: 'workspace', id: workspaceId },
        }, mutate);
    } else {
        await mutate();
    }

    if (action === 'delete') {
        await event.context.adminHooks?.doAction('admin.workspace:action:deleted', {
            workspaceId,
            deletedBy: { kind: context.principal.kind, id: actorId() },
        });
    }
    return { success: true };
}
