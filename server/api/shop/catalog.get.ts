import { defineEventHandler, getQuery } from 'h3';
import { shopFront } from '~~/shared/shop/storefront';
import type { ShopCatalogPage } from '~~/shared/shop/view';
import { publicStorefront, taxonomyFor } from '../../shop/access';
import { shopPage, shopRead } from '../../shop/route';
import { listedPlugins, requireShopOpen } from '../../shop/service';

/** Built from this site's own records, so it works while the marketplace is unreachable. */
export default defineEventHandler(async (event): Promise<ShopCatalogPage> => {
    const visitor = await shopRead(event);
    requireShopOpen(event);
    const query = getQuery(event);
    const search = String(query.search ?? '').slice(0, 80).trim().toLocaleLowerCase();
    const category = String(query.category ?? '').slice(0, 64);
    const all = (await listedPlugins(event, visitor)).sort((a, b) => a.name.localeCompare(b.name));
    const matches = all.filter((plugin) =>
        (!category || plugin.category === category) &&
        (!search || [plugin.name, plugin.summary, plugin.publisherName, ...plugin.tags.map((tag) => tag.name)].some((text) => text.toLocaleLowerCase().includes(search))));
    const { categories } = await taxonomyFor(event);
    const storefront = search || category ? null : await publicStorefront();
    return {
        ...shopPage(event, matches),
        featured: all.filter((plugin) => plugin.featured),
        categories: categories.filter(({ id }) => all.some((plugin) => plugin.category === id)),
        storefront: storefront && shopFront(storefront, all),
    };
});
