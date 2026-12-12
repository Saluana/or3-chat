import { defineEventHandler } from 'h3';
import { z } from 'zod';
import { shopChange, shopPluginId } from '../../../../shop/route';
import { setUpOwnedPlugin } from '../../../../shop/service';

const Body = z.object({ workspaceId: z.string().min(1) }).strict();

export default defineEventHandler(async (event) => {
    const { visitor } = await shopChange(event, Body);
    return setUpOwnedPlugin(event, visitor, shopPluginId(event));
});
