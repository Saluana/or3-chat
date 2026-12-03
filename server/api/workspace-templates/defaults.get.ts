import { defineEventHandler } from 'h3';
import { requireWorkspaceSession } from '../workspaces/_helpers';
import { requireTemplateHost } from '../../workspace-templates/access';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import type { Appearance } from '~~/shared/workspace-templates/schema';
export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    const session = await requireWorkspaceSession(event);
    const workspace = session.workspace!.id;
    const settings = getWorkspaceSettingsStore(event);
    const appearance = await settings.get(workspace, 'template.appearance');
    return { workspace, appearance: appearance ? (JSON.parse(appearance) as Appearance) : null };
});
