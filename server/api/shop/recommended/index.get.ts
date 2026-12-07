import { defineEventHandler } from 'h3';
import { shopRead } from '../../../shop/route';
import { recommendedPlugins } from '../../../shop/templates';

/** Plugins suggested by the template this workspace came from. Works with the Shop closed. */
export default defineEventHandler(async (event) => {
    const visitor = await shopRead(event);
    return { items: await recommendedPlugins(event, visitor), canManage: visitor.canManage };
});
