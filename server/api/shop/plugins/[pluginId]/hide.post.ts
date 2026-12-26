import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { forgetShopRecords } from '../../../../shop/access';
import { updateLibraryItem } from '../../../../shop/library';
import { shopChange, shopPluginId } from '../../../../shop/route';
import { shopPlugin } from '../../../../shop/service';

const Body = z.object({ workspaceId: z.string().min(1), hidden: z.boolean() }).strict();

/** Only changes the list. The right and every workspace stay as they are. */
export default defineEventHandler(async (event) => {
    const { visitor, body } = await shopChange(event, Body);
    const pluginId = shopPluginId(event);
    if (!(await shopPlugin(event, visitor, pluginId)).inLibrary) {
        throw createError({ statusCode: 404, statusMessage: 'This plugin is not in My plugins.' });
    }
    await updateLibraryItem(visitor.userId, pluginId, (item) => ({
        ...(item ?? { pluginId, addedAt: Date.now(), grants: [] }),
        hidden: body.hidden,
    }));
    forgetShopRecords(event);
    return { ok: true };
});
