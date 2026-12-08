import { defineEventHandler, getQuery } from 'h3';
import { SHOP_ITEM_KINDS } from '~~/shared/shop/listings';
import { shopFront } from '~~/shared/shop/storefront';
import type { ShopCatalogPage, ShopPlugin } from '~~/shared/shop/view';
import { publicStorefront, taxonomyFor } from '../../shop/access';
import { shopPage, shopRead } from '../../shop/route';
import { listedItems, requireShopOpen } from '../../shop/service';

/** Built from this site's own records, so it works while the marketplace is unreachable. */
export default defineEventHandler(async (event): Promise<ShopCatalogPage> => {
    const visitor = await shopRead(event);
    requireShopOpen(event);
    const query = getQuery(event);
    const search = String(query.search ?? '').slice(0, 80).trim().toLocaleLowerCase();
    const category = String(query.category ?? '').slice(0, 64);
    const all = (await listedItems(event, visitor)).sort((a, b) => a.name.localeCompare(b.name));
    const kind = SHOP_ITEM_KINDS.find((value) => query.kind === value);
    const byKind = kind ? all.filter((item) => item.kind === kind) : all;
    const matches = byKind.filter((item) =>
        (!category || item.category === category) &&
        (!search || [item.name, item.summary, item.publisherName, ...item.tags.map((tag) => tag.name)].some((text) => text.toLocaleLowerCase().includes(search))));
    const { categories } = await taxonomyFor(event);
    const storefront = search || category || kind ? null : await publicStorefront();
    return {
        ...shopPage(event, matches),
        featured: all.filter((item): item is ShopPlugin => item.kind === 'plugin' && item.featured),
        categories: categories.filter(({ id }) => byKind.some((item) => item.category === id)),
        kinds: SHOP_ITEM_KINDS.filter((value) => all.some((item) => item.kind === value)),
        storefront: storefront && shopFront(storefront, all),
    };
});
