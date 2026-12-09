import { defineEventHandler, getQuery } from 'h3';
import { SHOP_ITEM_KINDS } from '~~/shared/shop/listings';
import { SHOP_SHELF_PREVIEW_SIZE, shopFront } from '~~/shared/shop/storefront';
import type { ShopCatalogPage } from '~~/shared/shop/view';
import { publicStorefront, taxonomyFor } from '../../shop/access';
import { shopPage, shopRead } from '../../shop/route';
import { catalogItemReader, listedItems, requireShopOpen } from '../../shop/service';

/** Built from this site's own records, so it works while the marketplace is unreachable. */
export default defineEventHandler(async (event): Promise<ShopCatalogPage> => {
    const visitor = await shopRead(event);
    requireShopOpen(event);
    const query = getQuery(event);
    const search = String(query.search ?? '').slice(0, 80).trim().toLocaleLowerCase();
    const category = String(query.category ?? '').slice(0, 64);
    const all = await listedItems(event);
    const kind = SHOP_ITEM_KINDS.find((value) => query.kind === value);
    const byKind = kind ? all.filter((item) => item.kind === kind) : all;
    const matches = byKind.filter((item) =>
        (!category || item.category === category) &&
        (!search || [item.name, item.summary, item.publisherName, ...item.tags.map((tag) => tag.name)].some((text) => text.toLocaleLowerCase().includes(search))));
    const { categories } = await taxonomyFor(event);
    const page = shopPage(event, matches);
    const home = page.page === 1 && !search && !category && !kind;
    const storefront = home ? await publicStorefront() : null;
    const grouped = new Map<string, (typeof byKind)[number][]>();
    for (const item of byKind) {
        const group = grouped.get(item.category);
        if (group) group.push(item);
        else grouped.set(item.category, [item]);
    }
    const availableCategories = categories.filter(({ id }) => grouped.has(id));
    const reader = catalogItemReader(event, visitor);
    const featured = home && !storefront ? all
        .filter((item): item is Extract<typeof item, { kind: 'plugin' }> => item.kind === 'plugin' && item.featured)
        .slice(0, page.pageSize) : [];
    const front = storefront && shopFront(storefront, all);
    const [items, featuredItems, sections, categoryPreviews] = await Promise.all([
        reader.items(page.items),
        reader.plugins(featured),
        front && Promise.all(front.sections.map(async (section) =>
            section.kind === 'banner' ? section : { ...section, items: await reader.items(section.items) })),
        home && !front && page.total >= 9 ? Promise.all(availableCategories.map(async (group) => {
            const groupItems = grouped.get(group.id)!;
            return { ...group, total: groupItems.length, items: await reader.items(groupItems.slice(0, SHOP_SHELF_PREVIEW_SIZE)) };
        })) : [],
    ]);
    return {
        ...page, items,
        featured: featuredItems,
        categories: availableCategories,
        categoryPreviews,
        kinds: SHOP_ITEM_KINDS.filter((value) => all.some((item) => item.kind === value)),
        storefront: sections && { sections },
    };
});
