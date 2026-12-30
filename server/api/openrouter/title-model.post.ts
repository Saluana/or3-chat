import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { requireSameOriginMutation } from '../../utils/security/mutation-guard';
import { resolveSessionContext } from '../../auth/session';
import { requireAdminAccess, requireAdminOwner } from '../../auth/admin';
import { readFastModelBody, saveFastModel } from '../../utils/ai/save-fast-model';

// The public dashboard can only operate on the signed-in user's active workspace.
// Never use an admin portal cookie or a client-selected target here.
export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!isSsrAuthEnabled(event)) throw createError({ statusCode: 404 });
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-cloud-intent', intentValue: 'mutation', requireJson: true,
    });
    const session = await resolveSessionContext(event);
    requireAdminAccess(session);
    requireAdminOwner(session);
    if (!session.user?.id || !session.workspace?.id) throw createError({ statusCode: 403 });
    const body = await readFastModelBody(event);
    if (body.workspaceId !== session.workspace.id) throw createError({ statusCode: 409 });
    return saveFastModel(event, session, session.workspace.id, body.model);
});
