import { createError, defineEventHandler, getRouterParam } from 'h3';
import { shelfPlugins } from '~~/shared/shop/storefront';
import type { ShopShelfPage } from '~~/shared/shop/view';
import { publicStorefront } from '../../../shop/access';
import { shopPage, shopRead } from '../../../shop/route';
import { catalogItemReader, listedItems, requireShopOpen } from '../../../shop/service';

export default defineEventHandler(async (event): Promise<ShopShelfPage> => {
    const visitor = await shopRead(event);
    requireShopOpen(event);
    const id = getRouterParam(event, 'id');
    const layout = await publicStorefront();
    const shelf = layout?.sections.find((section) => section.kind === 'shelf' && section.visible && section.id === id);
    if (shelf?.kind === 'shelf') {
        const items = shelfPlugins(shelf, await listedItems(event));
        if (items.length) {
            const page = shopPage(event, items);
            return { id: shelf.id, title: shelf.title, subtitle: shelf.subtitle, ...page, items: await catalogItemReader(event, visitor).items(page.items) };
        }
    }
    throw createError({ statusCode: 404, statusMessage: 'This shelf is not in the Shop.' });
});
