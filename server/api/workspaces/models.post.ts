import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { WORKSPACE_MODEL_CHOICES_KEY, WorkspaceModelChoicesSchema } from '~~/shared/ai/workspace-models';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { requireCan } from '../../auth/can';
import { setNoCacheHeaders } from '../../utils/headers';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireWorkspaceSession } from './_helpers';

const input = z.object({ workspaceId: z.string().min(1).max(256), models: WorkspaceModelChoicesSchema }).strict();
export default defineEventHandler(async event => {
    setNoCacheHeaders(event);
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    if (session.role !== 'owner') throw createError({ statusCode: 403, statusMessage: 'Only workspace owners can change available models.' });
    const workspace = session.workspace!.id;
    requireCan(session, 'workspace.settings.manage', { kind: 'workspace', id: workspace });
    const parsed = input.safeParse(await readLimitedJsonBody(event, 640 * 1024));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Check the available models, pins and default.' });
    if (parsed.data.workspaceId !== workspace) throw createError({ statusCode: 409, statusMessage: 'The active workspace changed. Reopen model settings.' });
    // The upload can outlast the session check.
    await requireStorageWorkspaceAccess(event, session, workspace, 'workspace.settings.manage');
    await getWorkspaceSettingsStore(event).set(workspace, WORKSPACE_MODEL_CHOICES_KEY, JSON.stringify(parsed.data.models));
    return { ok: true };
});
