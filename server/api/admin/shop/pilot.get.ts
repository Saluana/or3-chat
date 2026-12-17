import { defineEventHandler, getQuery, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { getWorkspaceAccessStore } from '../../../admin/stores/registry';

/** A remembered preference is a hint only. Never auto-select a customer by name or list order. */
export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const { id } = getQuery(event);
    if (typeof id !== 'string' || !id.trim() || id.length > 256) return null;
    const workspace = await getWorkspaceAccessStore(event).getWorkspace({ workspaceId: id });
    return workspace && workspace.id === id && !workspace.deleted ? { id, name: workspace.name } : null;
});
