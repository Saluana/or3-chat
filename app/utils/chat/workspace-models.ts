import type { WorkspaceModelChoices } from '~~/shared/ai/workspace-models';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { isRemoteAccess, workspaceFetch } from '~/utils/remote-access';

const path = '/api/workspaces/models';

export async function fetchWorkspaceModels(workspaceId?: string) {
    if (!isRemoteAccess()) return $fetch<unknown, typeof path>(path, { query: { workspaceId } });
    if (!workspaceId) throw new Error('No active workspace.');
    const response = await workspaceFetch(path + '?workspaceId=' + encodeURIComponent(workspaceId));
    if (!response.ok) throw new Error('Could not load workspace models from the Mac.');
    return response.json();
}

export async function saveWorkspaceModels(workspaceId: string, models: WorkspaceModelChoices) {
    const body = { workspaceId, models };
    if (!isRemoteAccess()) return $fetch<void, typeof path>(path, {
        method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT }, body,
    });
    const response = await workspaceFetch(path, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error('Could not save workspace models on the Mac.');
    await response.body?.cancel();
}
