import { appendResponseHeader, createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { enforceRateLimit } from '../../../utils/rate-limit/enforce';
import { checkSyncRateLimit, recordSyncRequest } from '../../../utils/sync/rate-limiter';
import { readWorkspaceHomeArtwork } from '../../../workspaces/chat-home';
import { requireStorageWorkspaceAccess } from '../../../utils/storage/workspace-access';
import { requireWorkspaceSession } from '../_helpers';

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const session = await requireWorkspaceSession(event);
    if (!session.user || !session.workspace) throw createError({ statusCode: 403, statusMessage: 'Forbidden' });
    enforceRateLimit(event, checkSyncRateLimit(session.user.id, 'workspace:home:media'));
    recordSyncRequest(session.user.id, 'workspace:home:media');
    const { bytes, mime } = await readWorkspaceHomeArtwork(event, session.workspace.id, getRouterParam(event, 'id'));
    await requireStorageWorkspaceAccess(event, session, session.workspace.id);
    if (mime === 'text/plain') {
        setResponseHeader(event, 'Content-Security-Policy', "default-src 'none'; sandbox");
    } else setResponseHeader(event, 'Cache-Control', 'private, max-age=3600, immutable');
    appendResponseHeader(event, 'Vary', 'Cookie, Authorization');
    setResponseHeader(event, 'Content-Type', mime);
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    return bytes;
});
