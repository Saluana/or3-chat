import { createError, defineEventHandler } from 'h3';
import { requireCan } from '../../auth/can';
import { setNoCacheHeaders } from '../../utils/headers';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { checkSyncRateLimit, recordSyncRequest } from '../../utils/sync/rate-limiter';
import { workspaceHomeRequestBytes, WorkspaceHomeWriteSchema, writeWorkspaceHome } from '../../workspaces/chat-home';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireWorkspaceSession } from './_helpers';

export default defineEventHandler(async (event) => {
    setNoCacheHeaders(event);
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    if (session.role !== 'owner' || !session.user || !session.workspace) {
        throw createError({ statusCode: 403, statusMessage: 'Only workspace owners can customize the start screen.' });
    }
    const workspaceId = session.workspace.id;
    requireCan(session, 'workspace.settings.manage', { kind: 'workspace', id: workspaceId });
    enforceRateLimit(event, checkSyncRateLimit(session.user.id, 'workspace:home:write'));
    recordSyncRequest(session.user.id, 'workspace:home:write');
    const input = WorkspaceHomeWriteSchema.safeParse(await readLimitedJsonBody(event, workspaceHomeRequestBytes));
    if (!input.success) throw createError({ statusCode: 400, statusMessage: 'Check the start screen layout and artwork.' });
    if (input.data.workspaceId !== workspaceId) {
        throw createError({ statusCode: 409, statusMessage: 'The active workspace changed.' });
    }
    return writeWorkspaceHome(event, input.data, () =>
        requireStorageWorkspaceAccess(event, session, workspaceId, 'workspace.settings.manage'));
});
