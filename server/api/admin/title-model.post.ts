import { defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../admin/api';
import { resolveAdminWorkspaceTarget } from '../../admin/workspace-target';
import { readFastModelBody, saveFastModel } from '../../utils/ai/save-fast-model';

/** Saves the workspace fast model after checking it against its own router's catalog. */
export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const context = await requireAdminApiContext(event, { ownerOnly: true, mutation: true, allowWorkspaceAdmin: true });
    const body = await readFastModelBody(event);
    const workspaceId = resolveAdminWorkspaceTarget(context, body.workspaceId);
    return saveFastModel(event, context.session, workspaceId, body.model);
});
