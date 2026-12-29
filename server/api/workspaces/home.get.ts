import { createError, defineEventHandler, getQuery } from 'h3';
import { setNoCacheHeaders } from '../../utils/headers';
import { readWorkspaceHome } from '../../workspaces/chat-home';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireWorkspaceSession } from './_helpers';

export default defineEventHandler(async (event) => {
    setNoCacheHeaders(event);
    const session = await requireWorkspaceSession(event);
    const workspaceId = session.workspace!.id;
    const expected = getQuery(event).workspaceId;
    if (expected !== undefined && expected !== workspaceId) {
        throw createError({ statusCode: 409, statusMessage: 'The active workspace changed.' });
    }
    const home = await readWorkspaceHome(event, session, workspaceId);
    await requireStorageWorkspaceAccess(event, session, workspaceId);
    return home;
});
