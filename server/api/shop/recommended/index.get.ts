import { defineEventHandler } from 'h3';
import { shopRead } from '../../../shop/route';
import { recommendedPlugins } from '../../../shop/templates';
import { pendingTemplatePluginsForWorkspace } from '../../../workspace-templates/setup';
import { templateHostEnabled } from '../../../workspace-templates/store';

/** Plugins suggested by the template this workspace came from. Works with the Shop closed. */
export default defineEventHandler(async (event) => {
    const visitor = await shopRead(event);
    const pendingPluginIds = visitor.session.role === 'owner' && templateHostEnabled(event)
        ? await pendingTemplatePluginsForWorkspace(event, visitor.userId, visitor.workspaceId) : [];
    return { items: await recommendedPlugins(event, visitor), canManage: visitor.canManage, pendingPluginIds };
});
