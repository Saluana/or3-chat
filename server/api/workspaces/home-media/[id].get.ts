import { createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { setNoCacheHeaders } from '../../../utils/headers';
import { enforceRateLimit } from '../../../utils/rate-limit/enforce';
import { checkSyncRateLimit, recordSyncRequest } from '../../../utils/sync/rate-limiter';
import { readWorkspaceHomeArtwork } from '../../../workspaces/chat-home';
import { requireWorkspaceSession } from '../_helpers';

export default defineEventHandler(async (event) => {
    setNoCacheHeaders(event);
    const session = await requireWorkspaceSession(event);
    if (!session.user || !session.workspace) throw createError({ statusCode: 403, statusMessage: 'Forbidden' });
    enforceRateLimit(event, checkSyncRateLimit(session.user.id, 'storage:download'));
    recordSyncRequest(session.user.id, 'storage:download');
    const { bytes, mime } = await readWorkspaceHomeArtwork(event, session.workspace.id, getRouterParam(event, 'id'));
    setResponseHeader(event, 'Content-Type', mime);
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    return bytes;
});
