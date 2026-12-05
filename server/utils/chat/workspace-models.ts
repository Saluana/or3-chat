import type { H3Event } from 'h3';
import { createError } from 'h3';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { availableNicknames, AdminWorkspaceModelsSchema, emptyWorkspaceModels, WorkspaceModelChoicesSchema, WORKSPACE_MODEL_CHOICES_KEY,
    WORKSPACE_MODELS_KEY, isModelHidden, type WorkspaceModels } from '~~/shared/ai/workspace-models';

async function readSetting<T>(event: H3Event, workspaceId: string, key: string, schema: { parse(raw: unknown): T }) {
    const raw = await getWorkspaceSettingsStore(event).get(workspaceId, key);
    if (raw == null) return null;
    try { return schema.parse(JSON.parse(raw)); }
    catch { throw createError({ statusCode: 503, statusMessage: 'Workspace model settings are unavailable.' }); }
}

export async function readAdminWorkspaceModels(event: H3Event, workspaceId: string) {
    return await readSetting(event, workspaceId, WORKSPACE_MODELS_KEY, AdminWorkspaceModelsSchema) ?? emptyWorkspaceModels();
}

export async function readWorkspaceModels(event: H3Event, workspaceId: string): Promise<WorkspaceModels> {
    const [admin, choices] = await Promise.all([
        readAdminWorkspaceModels(event, workspaceId),
        readSetting(event, workspaceId, WORKSPACE_MODEL_CHOICES_KEY, WorkspaceModelChoicesSchema),
    ]);
    if (!choices) return admin;
    const policy = { ...admin, ...choices };
    return { ...policy, nicknames: availableNicknames(policy.nicknames, policy), pinned: policy.pinned.filter(id => !isModelHidden(policy, id)),
        defaultModel: policy.defaultModel && !isModelHidden(policy, policy.defaultModel) ? policy.defaultModel : null };
}

export async function requireWorkspaceModel(event: H3Event, workspaceId: string, model: string) {
    if (isModelHidden(await readWorkspaceModels(event, workspaceId), model))
        throw createError({ statusCode: 403, statusMessage: 'This model is not available in this workspace. Choose another model.' });
}
