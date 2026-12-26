import { createError } from 'h3';
import { z } from 'zod';
import { DEFAULT_SHOP_CATEGORIES, SavedShopStorefrontSchema, ShopTaxonomySchema, type ShopStorefront, type ShopTaxonomy } from '~~/shared/shop/storefront';
import { pruneBannerImages, storeBannerImages } from './banner-images';
import { readShopFile, shopPath, ShopStoreError, withShopLock, writeShopFile } from './files';

const saved = {
    schemaVersion: z.literal(1),
    revision: z.number().int().min(1),
    updatedBy: z.string().min(1).max(256),
    updatedAt: z.number().int().nonnegative(),
};
const StorefrontFile = z.object({ ...saved, storefront: SavedShopStorefrontSchema }).strict();
const TaxonomyFile = z.object({ ...saved, taxonomy: ShopTaxonomySchema }).strict();
const storefrontPath = () => shopPath('storefront.json');
const taxonomyPath = () => shopPath('categories.json');

/** Null until an administrator saves one. Visitors then see the standard Shop. */
export async function readStorefront(): Promise<{ revision: number; storefront: ShopStorefront } | null> {
    return readShopFile(storefrontPath(), StorefrontFile, 'storefront-invalid');
}

export async function readTaxonomy(): Promise<{ revision: number; taxonomy: ShopTaxonomy }> {
    const file = await readShopFile(taxonomyPath(), TaxonomyFile, 'categories-invalid');
    if (!file) return { revision: 0, taxonomy: defaultTaxonomy() };
    const { categories } = file.taxonomy;
    // A category developers gained since the last save still needs a place.
    const added = DEFAULT_SHOP_CATEGORIES.filter(({ id }) => !categories.some((category) => category.id === id));
    return { revision: file.revision, taxonomy: { ...file.taxonomy, categories: [...categories, ...added] } };
}
export const defaultTaxonomy = (): ShopTaxonomy => ({ categories: [...DEFAULT_SHOP_CATEGORIES], tags: [], plugins: {} });

/** Listing changes already hold the storefront writer lock. */
export function writeTaxonomy(revision: number, taxonomy: ShopTaxonomy, actor: string): Promise<void> {
    return writeShopFile(taxonomyPath(), { schemaVersion: 1, revision, updatedBy: actor, updatedAt: Date.now(), taxonomy });
}

function refuse(code: string, statusMessage: string, statusCode = 409): never {
    throw createError({ statusCode, statusMessage, data: { code } });
}

/** One writer at a time, against the revision the administrator was looking at. */
async function save<T extends object, Current extends { revision: number }>(
    expectedRevision: number,
    actor: string,
    path: string,
    read: () => Promise<Current | null>,
    prepare: (current: Current | null) => Promise<T>,
    afterSave?: (content: T) => Promise<void>,
): Promise<{ revision: number; content: T }> {
    try {
        return await withShopLock('storefront', async () => {
            const current = await read();
            if ((current?.revision ?? 0) !== expectedRevision) {
                refuse('storefront_conflict', 'Someone else saved changes since you opened this page.');
            }
            const revision = expectedRevision + 1;
            const content = await prepare(current);
            await writeShopFile(path, { schemaVersion: 1, revision, updatedBy: actor, updatedAt: Date.now(), ...content });
            await afterSave?.(content);
            return { revision, content };
        });
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        refuse(error.code, `${error.message}.`);
    }
}

export async function saveStorefront(expectedRevision: number, storefront: ShopStorefront, actor: string) {
    const { revision, content } = await save(expectedRevision, actor, storefrontPath(), readStorefront, async (current) => {
        const { taxonomy } = await readTaxonomy();
        const known = { category: taxonomy.categories, tag: taxonomy.tags };
        for (const section of storefront.sections) {
            if (section.kind !== 'shelf') continue;
            const { source } = section;
            if ((source.kind === 'category' || source.kind === 'tag') && !known[source.kind].some(({ id }) => id === source.id)) {
                refuse('shelf_source', `Choose an existing ${source.kind} for every shelf that uses one.`, 400);
            }
        }
        return { storefront: await storeBannerImages(storefront, current?.storefront ?? null) };
    }, async ({ storefront: value }) => {
        // The layout is already committed. A cleanup failure must not report the save as failed.
        try {
            await pruneBannerImages(value);
        } catch (error) {
            console.warn('Could not remove unused Shop banner images.', error);
        }
    });
    return { revision, value: content.storefront };
}

export async function saveTaxonomy(expectedRevision: number, taxonomy: ShopTaxonomy, actor: string) {
    const { revision } = await save(expectedRevision, actor, taxonomyPath(), readTaxonomy, async () => {
        const { taxonomy: current } = await readTaxonomy();
        // Shelves and developers refer to these, so a save can rename and reorder but never drop one.
        for (const kind of ['categories', 'tags'] as const) {
            if (current[kind].some(({ id }) => !taxonomy[kind].some((group) => group.id === id))) {
                refuse('group_missing', 'Existing categories and tags cannot be removed. Reload and try again.', 400);
            }
        }
        for (const { categoryId, tagIds } of Object.values(taxonomy.plugins)) {
            if ((categoryId && !taxonomy.categories.some(({ id }) => id === categoryId)) || tagIds.some((id) => !taxonomy.tags.some((tag) => tag.id === id))) {
                refuse('group_missing', 'A plugin uses a category or tag that does not exist. Reload and try again.', 400);
            }
        }
        return { taxonomy };
    });
    return { revision };
}
