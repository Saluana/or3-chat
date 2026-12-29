import { createError, defineEventHandler, getQuery } from 'h3';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireWorkspaceSession } from './_helpers';
import { setNoCacheHeaders } from '../../utils/headers';
import { readWorkspaceModels } from '../../utils/chat/workspace-models';
export default defineEventHandler(async event => {
    setNoCacheHeaders(event);
    const session = await requireWorkspaceSession(event);
    const expected = getQuery(event).workspaceId;
    if (expected !== undefined && expected !== session.workspace!.id)
        throw createError({ statusCode: 409, statusMessage: 'The active workspace changed.' });
    const models = await readWorkspaceModels(event, session.workspace!.id);
    await requireStorageWorkspaceAccess(event, session, session.workspace!.id);
    return models;
});
