import type { H3Event } from 'h3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import catalog from '../catalog.get';

const mock = vi.hoisted(() => ({
    cards: Array.from({ length: 500 }, (_, index) => ({
        kind: 'plugin', pluginId: `plugin-${index}`,
        name: `Plugin ${String(index).padStart(3, '0')}`,
        summary: '', publisherName: '', tags: [], listedAt: index,
        category: index < 495 ? 'tools' : 'writing',
        featured: index < 2,
    })),
    rendered: vi.fn(),
    publicStorefront: vi.fn(),
}));
vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    getQuery: (event: H3Event) => event.context.query,
}));
vi.mock('../../../shop/access', () => ({
    publicStorefront: mock.publicStorefront,
    taxonomyFor: async () => ({ categories: [{ id: 'tools', name: 'Tools' }, { id: 'writing', name: 'Writing' }] }),
}));
vi.mock('../../../shop/route', () => ({
    shopRead: (event: H3Event) => ({ userId: event.context.userId }),
    shopPage: (event: H3Event, items: unknown[]) => {
        const page = Number((event.context.query as { page?: string }).page) || 1;
        return { items: items.slice((page - 1) * 24, page * 24), page, total: items.length, pageSize: 24 };
    },
}));
vi.mock('../../../shop/service', () => ({
    listedItems: () => mock.cards,
    requireShopOpen: () => {},
    catalogCards: (_: H3Event, { userId }: { userId: string }, cards: typeof mock.cards) => {
        const get = (items: typeof mock.cards) => items.map((item) => {
            mock.rendered(item.pluginId);
            return { ...item, owned: userId === 'owner' };
        });
        return get(cards);
    },
}));

const request = (query: Record<string, string> = {}, userId = 'owner') =>
    catalog({ context: { query, userId } } as unknown as H3Event);

describe('shop catalog page', () => {
    beforeEach(() => {
        mock.rendered.mockClear();
        mock.publicStorefront.mockReset().mockResolvedValue(null);
    });

    it('only personalizes the 24 cards on a search results page, with access per visitor', async () => {
        const own = await request({ search: 'plugin', page: '2' });
        expect(own).toMatchObject({ total: 500, page: 2, featured: [], categoryPreviews: [] });
        expect(own.items).toHaveLength(24);
        expect(own.items[0]).toMatchObject({ pluginId: 'plugin-24', owned: true });
        expect(mock.rendered).toHaveBeenCalledTimes(24);

        const visitor = await request({ search: 'plugin', page: '2' }, 'other');
        expect(visitor.items[0]).toMatchObject({ pluginId: 'plugin-24', owned: false });
        expect(mock.rendered).toHaveBeenCalledTimes(48);
        expect(mock.publicStorefront).not.toHaveBeenCalled();
    });

    it('returns four cards per category on the first home request, with an exact count', async () => {
        const home = await request();
        expect(home.categoryPreviews.map(({ id, items, total }) => [id, items.length, total]))
            .toEqual([['tools', 4, 495], ['writing', 4, 5]]);
        expect(home.featured).toEqual(['plugin-0', 'plugin-1']);
        expect(home.cards).toHaveLength(8);
        expect(home.items).toEqual([]);
        expect(mock.rendered).toHaveBeenCalledTimes(8);
    });

    it('hydrates a saved storefront shelf preview without returning all matching cards', async () => {
        mock.publicStorefront.mockResolvedValue({
            sections: [{ kind: 'shelf', id: 'new', title: 'New', subtitle: '', visible: true, source: { kind: 'newest' } }],
        });
        const home = await request();
        expect(home.featured).toEqual([]);
        expect(home.categoryPreviews).toEqual([]);
        expect(home.storefront?.sections[0]).toMatchObject({ total: 500, items: [
            'plugin-499', 'plugin-498', 'plugin-497', 'plugin-496',
        ] });
        expect(mock.rendered).toHaveBeenCalledTimes(28);
    });
});
