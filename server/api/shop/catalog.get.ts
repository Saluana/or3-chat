import { defineEventHandler, getQuery } from 'h3';
import { SHOP_ITEM_KINDS } from '~~/shared/shop/listings';
import { SHOP_SHELF_PREVIEW_SIZE, shopFront } from '~~/shared/shop/storefront';
import type { ShopCatalogResponse } from '~~/shared/shop/view';
import { publicStorefront, taxonomyFor } from '../../shop/access';
import { shopPage, shopRead } from '../../shop/route';
import { catalogCards, listedItems, requireShopOpen } from '../../shop/service';

/** Built from this site's own records, so it works while the marketplace is unreachable. */
export default defineEventHandler(async (event): Promise<ShopCatalogResponse> => {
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
    const featured = home && !storefront ? all
        .filter((item): item is Extract<typeof item, { kind: 'plugin' }> => item.kind === 'plugin' && item.featured)
        .slice(0, page.pageSize) : [];
    const front = storefront && shopFront(storefront, all);
    const rows = home && !front && page.total >= 9 ? availableCategories.map(group => {
        const entries = grouped.get(group.id)!;
        return { ...group, total: entries.length, items: entries.slice(0, SHOP_SHELF_PREVIEW_SIZE) };
    }) : [];
    const main = rows.length ? [] : page.items;
    const visible = new Map(main.map(item => [item.pluginId, item]));
    const shelves = front?.sections.flatMap(section => section.kind === 'shelf' ? section.items : []) ?? [];
    for (const item of [...featured, ...shelves, ...rows.flatMap(row => row.items)]) visible.set(item.pluginId, item);
    const cards = await catalogCards(event, visitor, [...visible.values()]);
    const byId = new Map(cards.map(card => [card.pluginId, card]));
    const ids = (items: typeof main) => items.map(item => item.pluginId).filter(id => byId.has(id));
    const mainIds = new Set(ids(main));
    return {
        ...page,
        items: cards.filter(card => mainIds.has(card.pluginId)),
        cards: cards.filter(card => !mainIds.has(card.pluginId)),
        featured: ids(featured),
        categories: availableCategories,
        categoryPreviews: rows.map(row => ({ ...row, items: ids(row.items) })),
        kinds: SHOP_ITEM_KINDS.filter((value) => all.some((item) => item.kind === value)),
        storefront: front && { sections: front.sections.map(section =>
            section.kind === 'banner' ? section : { ...section, items: ids(section.items) }) },
    };
});
