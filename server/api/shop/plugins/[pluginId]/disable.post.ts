import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { shopChange, shopPluginId } from '../../../../shop/route';
import { shopPlugin } from '../../../../shop/service';
import { getWorkspaceSettingsStore } from '../../../../admin/stores/registry';
import { ImmutablePluginPackageStore } from '../../../../admin/plugins/package-store';
import { setPluginEnabled } from '../../../../admin/plugins/workspace-plugin-store';
import { revokeHostActivationsForPluginWorkspace } from '../../../../utils/plugins/isolation/activation-registry';

const Body = z.object({ workspaceId: z.string().min(1) }).strict();

export default defineEventHandler(async (event) => {
    const { visitor } = await shopChange(event, Body);
    const { workspaceId } = visitor;
    const pluginId = shopPluginId(event);
    if (!visitor.canManage || !(await shopPlugin(event, visitor, pluginId)).inLibrary) {
        throw createError({ statusCode: 403, statusMessage: 'Workspace plugin management access required' });
    }
    await new ImmutablePluginPackageStore().runPluginOperation(pluginId, async () => {
        await setPluginEnabled(getWorkspaceSettingsStore(event), workspaceId, pluginId, false);
        revokeHostActivationsForPluginWorkspace(pluginId, workspaceId, 'plugin-disabled');
    });
    await event.context.adminHooks?.doAction('admin.plugin:action:disabled', { id: pluginId, workspaceId });
    delete event.context[`__or3_shop_enabled_${workspaceId}`];
    return shopPlugin(event, visitor, pluginId);
});
