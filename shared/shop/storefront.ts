import { z } from 'zod';
import { PLUGIN_LIBRARY_CATEGORIES, PLUGIN_LIBRARY_CATEGORY_LABELS } from '../plugins/library-categories';
import { ShopPluginIdSchema } from './contracts';
import { SHOP_ITEM_KINDS, type ShopItemKind } from './listings';

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const unique = (values: readonly string[]) => new Set(values).size === values.length;

export function shopPluginPath(pluginId: string): string {
    return `/shop/${encodeURIComponent(pluginId)}`;
}

export function shopShelfPath(id: string): string {
    return `/shop/shelves/${encodeURIComponent(id)}`;
}

const ShopGroupSchema = z.object({ id: Id, name: z.string().trim().min(1).max(40) }).strict();
export type ShopGroup = z.infer<typeof ShopGroupSchema>;

const groups = (max: number) => z.array(ShopGroupSchema).max(max)
    .refine((items) => unique(items.map(({ id }) => id)))
    .refine((items) => unique(items.map(({ name }) => name.toLocaleLowerCase())), 'Each name can only be used once.');

/** This site's own categories and tags. A plugin without a choice here uses its developer's category. */
export const ShopTaxonomySchema = z
    .object({
        categories: groups(60),
        tags: groups(200),
        plugins: z.record(ShopPluginIdSchema, z.object({ categoryId: Id.optional(), tagIds: z.array(Id).max(20).refine(unique) }).strict()),
    })
    .strict();
export type ShopTaxonomy = z.infer<typeof ShopTaxonomySchema>;

/** Every category a developer can choose, so each one always has a place in the Shop. */
export const DEFAULT_SHOP_CATEGORIES: readonly ShopGroup[] = PLUGIN_LIBRARY_CATEGORIES.map((id) => ({ id, name: PLUGIN_LIBRARY_CATEGORY_LABELS[id] }));

export function pluginGroups(taxonomy: ShopTaxonomy, pluginId: string, developerCategory: string) {
    const choice = taxonomy.plugins[pluginId];
    const category = taxonomy.categories.find(({ id }) => id === (choice?.categoryId ?? developerCategory));
    return {
        category: category?.id ?? 'other',
        categoryName: category?.name ?? PLUGIN_LIBRARY_CATEGORY_LABELS.other,
        tags: taxonomy.tags.filter(({ id }) => choice?.tagIds.includes(id)),
    };
}

/** Bundled banner artwork. `ShopBanner.vue` draws each one. */
export const SHOP_BANNER_ARTWORKS = [
    { id: 'shapes', label: 'Shapes' },
    { id: 'sunrise', label: 'Sunrise' },
    { id: 'blocks', label: 'Blocks' },
    { id: 'orbit', label: 'Orbit' },
] as const;
export type ShopBannerArtwork = (typeof SHOP_BANNER_ARTWORKS)[number]['id'];

export const SHOP_BANNER_IMAGE_MAX_BYTES = 1024 * 1024;
export const SHOP_BANNER_IMAGE_MAX_DIMENSION = 4096;
export const SHOP_BANNER_IMAGE_SAVE_MAX_BYTES = 8 * SHOP_BANNER_IMAGE_MAX_BYTES;
export const SHOP_BANNER_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const ShopBannerImageIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

export function shopBannerImageSrc(image: string | undefined, admin = false): string | undefined {
    if (!image) return;
    if (admin && SHOP_BANNER_IMAGE_TYPES.some((type) => image.startsWith(`data:${type};base64,`))) return image;
    if (ShopBannerImageIdSchema.safeParse(image).success) {
        return admin ? `/api/admin/shop/banner-images/${image}` : `/api/shop/banner-images/${image}`;
    }
}

export const ShopShelfSchema = z
    .object({
        id: Id,
        title: z.string().trim().min(1).max(60),
        subtitle: z.string().trim().max(140),
        visible: z.boolean(),
        source: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('manual'), pluginIds: z.array(ShopPluginIdSchema).max(50).refine(unique) }).strict(),
            z.object({ kind: z.literal('category'), id: Id }).strict(),
            z.object({ kind: z.literal('tag'), id: Id }).strict(),
            z.object({ kind: z.literal('newest') }).strict(),
            z.object({ kind: z.literal('type'), type: z.enum(SHOP_ITEM_KINDS) }).strict(),
        ]),
    })
    .strict();
export type ShopShelf = z.infer<typeof ShopShelfSchema>;

const BannerUrl = z.string().max(2048).refine((value) => {
    if (!/^https?:\/\/[^/?#]+/i.test(value) || /[\\\s\p{Cc}]/u.test(value)) return false;
    try {
        const url = new URL(value);
        return !url.username && !url.password && !/^https?:\/\/[^/?#]*@/i.test(value);
    } catch {
        return false;
    }
}, 'Enter an absolute HTTP or HTTPS URL without credentials.');
export const ShopBannerDestinationSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('url'), url: BannerUrl }).strict(),
    z.object({ kind: z.literal('plugin'), pluginId: ShopPluginIdSchema }).strict(),
]);
export type ShopBannerDestination = z.infer<typeof ShopBannerDestinationSchema>;

const BannerFields = z.object({
    visible: z.boolean(),
    headline: z.string().trim().min(1).max(80),
    artwork: z.enum(SHOP_BANNER_ARTWORKS.map(({ id }) => id)),
}).strict();
const BannerSectionSchema = BannerFields.extend({
    kind: z.literal('banner'),
    id: Id,
    image: z.string().min(1).max(Math.ceil(SHOP_BANNER_IMAGE_MAX_BYTES / 3) * 4 + 'data:image/jpeg;base64,'.length).optional(),
    destination: ShopBannerDestinationSchema.optional(),
});
const ShelfSectionSchema = ShopShelfSchema.extend({ kind: z.literal('shelf') });
const ShopSectionSchema = z.discriminatedUnion('kind', [BannerSectionSchema, ShelfSectionSchema]);
export type ShopBannerSection = z.infer<typeof BannerSectionSchema>;
export type ShopSection = z.infer<typeof ShopSectionSchema>;

export const SHOP_MAX_SHELVES = 20;
export const SHOP_MAX_BANNERS = 20;
export const SHOP_MAX_SECTIONS = SHOP_MAX_SHELVES + SHOP_MAX_BANNERS;

const OrderedStorefrontSchema = z.object({
    sections: z.array(ShopSectionSchema).max(SHOP_MAX_SECTIONS)
        .refine((sections) => unique(sections.map(({ id }) => id)), 'Each section needs its own ID.')
        .refine((sections) => sections.filter(({ kind }) => kind === 'shelf').length <= SHOP_MAX_SHELVES, 'Too many shelves.')
        .refine((sections) => sections.filter(({ kind }) => kind === 'banner').length <= SHOP_MAX_BANNERS, 'Too many banners.'),
}).strict();
export type ShopStorefront = z.infer<typeof OrderedStorefrontSchema>;

/** Older saved layouts used one banner above all shelves. Convert them on read. */
const LegacyStorefrontSchema = z.object({
    banner: BannerFields,
    shelves: z.array(ShopShelfSchema).max(SHOP_MAX_SHELVES).refine((shelves) => unique(shelves.map(({ id }) => id))),
}).strict().transform(({ banner, shelves }): ShopStorefront => {
    let bannerId = 'banner';
    for (let suffix = 1; shelves.some(({ id }) => id === bannerId); suffix++) bannerId = `banner-${suffix}`;
    return {
        sections: [
            { ...banner, id: bannerId, kind: 'banner' },
            ...shelves.map((shelf) => ({ ...shelf, kind: 'shelf' as const })),
        ],
    };
});

export const ShopStorefrontSchema = z.union([OrderedStorefrontSchema, LegacyStorefrontSchema]);
export const SavedShopStorefrontSchema = ShopStorefrontSchema.refine(({ sections }) => sections.every(
    (section) => section.kind !== 'banner' || !section.image || ShopBannerImageIdSchema.safeParse(section.image).success,
));

export const SHOP_SHELF_PREVIEW_SIZE = 4;

export interface ShelfPlugin {
    pluginId: string;
    kind: ShopItemKind;
    name: string;
    category: string;
    tags: readonly ShopGroup[];
    listedAt: number;
}

export function shelfPlugins<T extends ShelfPlugin>({ source }: ShopShelf, plugins: readonly T[]): T[] {
    if (source.kind === 'manual') return source.pluginIds.flatMap((id) => plugins.find(({ pluginId }) => pluginId === id) ?? []);
    const byName = (a: T, b: T) => a.name.localeCompare(b.name);
    if (source.kind === 'newest') return [...plugins].sort((a, b) => b.listedAt - a.listedAt || byName(a, b));
    return plugins.filter((plugin) => source.kind === 'type' ? plugin.kind === source.type
        : source.kind === 'category' ? plugin.category === source.id
        : plugin.tags.some(({ id }) => id === source.id)).sort(byName);
}

export interface ShopFront<T> {
    sections: (ShopBannerSection | {
        kind: 'shelf';
        id: string;
        title: string;
        subtitle: string;
        visible: boolean;
        items: T[];
        total: number;
    })[];
}

/** Preview keeps hidden and empty sections so admins can see everything they are arranging. */
export function shopFront<T extends ShelfPlugin>({ sections }: ShopStorefront, plugins: readonly T[], preview = false): ShopFront<T> {
    const front: ShopFront<T> = { sections: [] };
    for (const section of sections) {
        if (!section.visible && !preview) continue;
        if (section.kind === 'banner') {
            const { destination, ...banner } = section;
            const canLink = destination?.kind !== 'plugin' || preview
                || plugins.some(({ pluginId }) => pluginId === destination.pluginId);
            front.sections.push(canLink ? section : banner);
            continue;
        }
        const { kind, id, title, subtitle, visible } = section;
        const items = shelfPlugins(section, plugins);
        if (items.length || preview) {
            front.sections.push({ kind, id, title, subtitle, visible, items: preview ? items : items.slice(0, SHOP_SHELF_PREVIEW_SIZE), total: items.length });
        }
    }
    return front;
}
