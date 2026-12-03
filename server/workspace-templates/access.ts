import { createError, setResponseHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { requireWorkspaceSession } from '../api/workspaces/_helpers';
import { getAdminFromCookie } from '../admin/auth/jwt';
import { requireAdminMutation, requireAdminRequest } from '../admin/guard';
import { isAdminEnabled } from '../utils/admin/is-admin-enabled';
import { requireCan } from '../auth/can';
export function requireTemplateHost(event: H3Event) {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!templateHostEnabled(event))
        throw createError({ statusCode: 404, statusMessage: 'Workspace templates are unavailable.' });
}
export async function templateOwner(event: H3Event, expected?: string) {
    requireTemplateHost(event);
    const session = await requireWorkspaceSession(event);
    if (
        !session.workspace ||
        !session.user ||
        session.role !== 'owner' ||
        (expected && expected !== session.workspace.id)
    )
        throw createError({
            statusCode: 403,
            statusMessage: 'Open a workspace you own to publish a template.',
        });
    requireCan(session, 'workspace.settings.manage', { kind: 'workspace', id: session.workspace.id });
    const official = isAdminEnabled(event) && !!(await getAdminFromCookie(event));
    if (official) {
        requireAdminRequest(event);
        requireAdminMutation(event);
    }
    return { official, session, workspace: session.workspace.id, user: session.user.id };
}

export function templateHostEnabled(event: H3Event) {
    const config = useRuntimeConfig(event).public;
    return (
        config.ssrAuthEnabled && config.authProvider === 'basic-auth' && config.sync?.provider === 'sqlite'
    );
}
