import { createError, setResponseHeader, type H3Event } from 'h3';
import { requireAdminApiContext } from '../api';
import { requireCan, requireSession } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';

export async function requireLibraryAccess(event: H3Event) {
    const session = await resolveSessionContext(event);
    requireSession(session);
    const userId = session.user?.id;
    const workspaceId = session.workspace?.id;
    if (!userId || !workspaceId) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    requireCan(session, 'workspace.read', { kind: 'workspace', id: workspaceId });
    await requireAdminApiContext(event, { superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    return { userId, workspaceId };
}
