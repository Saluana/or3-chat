import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createError, getQuery, setResponseHeader, type H3Event } from 'h3';
import { z } from 'zod';
import {
    SHOP_LISTING_IMAGE_MAX_BYTES, ShopListingContentSchema, ShopListingIdSchema, type ShopListingChange, type ShopListingContent,
} from '~~/shared/shop/listings';
import { pluginGroups, type ShopTaxonomy } from '~~/shared/shop/storefront';
import type { ShopListing } from '~~/shared/shop/view';
import { decodeShopImage, shopImageCached } from './banner-images';
import { shopConnectorUrl } from './connector-check';
import { mapShopFiles, readShopFile, shopFileCache, shopPath, ShopStoreError, withShopLock, writeShopFile } from './files';
import { readTaxonomy, writeTaxonomy } from './storefront';

const maxListings = 500;
const listingPath = (id: string) => shopPath('listings', `${id}.json`);
const decodeLogo = (image: string) => decodeShopImage(image, SHOP_LISTING_IMAGE_MAX_BYTES);
function isConnectorAddress(value: string) {
    try {
        return Boolean(shopConnectorUrl(value));
    } catch {
        return false;
    }
}
const timestamp = z.number().int().nonnegative();
const ListingRecord = z.object({
    schemaVersion: z.literal(1),
    id: ShopListingIdSchema,
    requestId: z.uuid(),
    revision: z.number().int().min(1),
    listed: z.boolean(),
    listedAt: timestamp.nullable(),
    updatedBy: z.string().min(1).max(256),
    updatedAt: timestamp,
    image: z.string().max(4 * Math.ceil(SHOP_LISTING_IMAGE_MAX_BYTES / 3) + 32).optional(),
});
const validListing = ({ id, content, listed, listedAt }: {
    id: string; content: { kind: 'prompt' } | Pick<Extract<ShopListingContent, { kind: 'connector' }>, 'kind' | 'connector'>;
    listed: boolean; listedAt: number | null;
}) => id.startsWith(`${content.kind}.`) && (!listed || listedAt !== null) && (content.kind === 'prompt'
    || [content.connector.url, content.connector.issuer].every(address => address === undefined || isConnectorAddress(address)));
const ListingFile = ListingRecord.extend({ content: ShopListingContentSchema }).strict().refine(validListing);
// Skip prompt body validation, description processing and base64 decoding on display-only scans.
const [prompt, connector] = ShopListingContentSchema.options;
const ListingCard = ListingRecord.extend({
    content: z.discriminatedUnion('kind', [
        prompt.omit({ description: true, text: true }).strip(),
        connector.omit({ description: true }).strip(),
    ]),
}).strict().refine(validListing);
type Card = z.infer<typeof ListingCard>;
type Listing = z.infer<typeof ListingFile>;

async function readListing(id: string, checkImage = true): Promise<Listing | null> {
    const listing = await readShopFile(listingPath(id), ListingFile, 'listing-invalid');
    if (checkImage && listing?.image !== undefined && !decodeLogo(listing.image)) {
        throw new ShopStoreError('listing-invalid', 'The listing logo is damaged');
    }
    if (listing && listing.id !== id) {
        throw new ShopStoreError('listing-invalid', `The listing for ${id} has a different id`);
    }
    return listing;
}

export async function findListing(id: string): Promise<Listing | null> {
    if (!ShopListingIdSchema.safeParse(id).success) return null;
    try {
        return await readListing(id);
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        return null;
    }
}

/** A damaged entry stays on disk and does not hide the other listings. */
export function listListings() {
    return scanListings(readListing);
}

const cards = shopFileCache<ShopListing | null>(maxListings);

export function listingCard(id: string, taxonomy: ShopTaxonomy) {
    const path = listingPath(ShopListingIdSchema.parse(id));
    return cards([path, shopPath('categories.json')], async () => {
        const card = await readShopFile(path, ListingCard, 'listing-invalid');
        if (card && card.id !== id) throw new ShopStoreError('listing-invalid', 'Mismatched listing ID');
        return card && publicListing(card, taxonomy);
    });
}

export function listListingCards(taxonomy: ShopTaxonomy) {
    return scanListings(id => listingCard(id, taxonomy));
}

async function scanListings<T extends object>(read: (id: string) => Promise<T | null>): Promise<{ listings: T[]; damagedListings: string[] }> {
    const names = await fs.readdir(shopPath('listings')).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const listings: T[] = [];
    const damagedListings: string[] = [];
    const entries = await mapShopFiles(names.sort(), async (name) => {
        const id = name.endsWith('.json') ? name.slice(0, -5) : '';
        if (!ShopListingIdSchema.safeParse(id).success) return null;
        try {
            return await read(id);
        } catch (error) {
            if (!(error instanceof ShopStoreError)) throw error;
            return id;
        }
    });
    for (const entry of entries) {
        if (typeof entry === 'string') damagedListings.push(entry);
        else if (entry) listings.push(entry);
    }
    return { listings, damagedListings };
}

function listingDisplay(listing: Card, taxonomy: ShopTaxonomy, admin: boolean) {
    const { id, content, listed, listedAt, updatedAt } = listing;
    const { name, summary, publisherName, externalCostNote, icon } = content;
    return {
        pluginId: id,
        name, summary, publisherName, externalCostNote, listed,
        listedAt: listedAt ?? updatedAt,
        ...pluginGroups(taxonomy, id, 'other'),
        icon: {
            name: icon,
            ...(listing.image ? { image: `/api/${admin ? 'admin/' : ''}shop/listings/${id}/image?v=${listing.revision}` } : {}),
        },
    };
}

export function publicListing(listing: Card, taxonomy: ShopTaxonomy): ShopListing {
    const { content } = listing;
    const display = listingDisplay(listing, taxonomy, false);
    return content.kind === 'prompt' ? { ...display, kind: content.kind }
        : { ...display, kind: content.kind, connector: content.connector };
}

export function adminListing(listing: Listing, taxonomy: ShopTaxonomy) {
    const { content } = listing;
    const display = {
        ...listingDisplay(listing, taxonomy, true),
        revision: listing.revision,
        description: content.description,
        developerCategory: { id: 'other' as const, name: 'Other' as const },
    };
    return content.kind === 'prompt' ? { ...display, kind: content.kind, text: content.text }
        : { ...display, kind: content.kind, connector: content.connector };
}

function refuse(statusCode: number, code: string, statusMessage: string): never {
    throw createError({ statusCode, statusMessage, data: { code } });
}

export function invalidListingImage(): never {
    refuse(400, 'listing_image_invalid', 'Choose a valid PNG, JPEG or WebP logo up to 128 KiB and 4096 pixels on each side.');
}

export function invalidConnectorAddress(field: 'url' | 'issuer'): never {
    refuse(400, `connector_${field}`, 'Enter the service’s secure https:// address, without a password or private network address.');
}

function normalizeContent(content: ShopListingContent): ShopListingContent {
    if (content.kind === 'prompt') return content;
    const { signIn, clientId, issuer } = content.connector;
    const address = (field: 'url' | 'issuer', value: string) => {
        try {
            return shopConnectorUrl(value);
        } catch {
            return invalidConnectorAddress(field);
        }
    };
    const url = address('url', content.connector.url).href;
    const issuerUrl = issuer ? address('issuer', issuer) : undefined;
    return { ...content, connector: {
        url, signIn,
        ...(signIn === 'members' && clientId ? {
            clientId,
            // OAuth metadata compares issuer identifiers verbatim, including a root slash.
            ...(issuerUrl ? { issuer: issuerUrl.pathname === '/' && !issuer?.endsWith('/') ? issuerUrl.origin : issuerUrl.href } : {}),
        } : {}),
    } };
}

type Groups = { categoryId: string; tagIds: string[] };
const sameGroups = (a: Groups, b: Groups) => a.categoryId === b.categoryId && a.tagIds.length === b.tagIds.length && a.tagIds.every((id) => b.tagIds.includes(id));

function newListingId({ kind, name }: ShopListingContent, requestId: string) {
    const slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '');
    const suffix = createHash('sha256').update(requestId).digest('hex').slice(0, 8);
    return `${kind}.${slug || kind}-${suffix}`;
}

export async function changeListing(change: ShopListingChange, actor: string) {
    try {
        return await withShopLock('storefront', async () => {
            const { revision, taxonomy } = await readTaxonomy();
            const creating = change.action === 'save' && change.id === null;
            const id = change.action === 'save'
                ? change.id ?? newListingId(change.content, change.requestId.toLowerCase())
                : change.id;
            if (creating) {
                const { listings, damagedListings } = await listListings();
                const replay = listings.find((listing) => listing.requestId === change.requestId.toLowerCase());
                if (replay) return adminListing(replay, taxonomy);
                if (listings.length + damagedListings.length >= maxListings) {
                    refuse(400, 'listing_limit', 'The Shop can hold up to 500 prompt and connector listings.');
                }
            }
            // Read the candidate directly so a damaged file can never be replaced.
            const current = await readListing(id);
            if (creating && current) refuse(409, 'listing_id_used', 'This listing already exists. Open it or start a new listing.');
            if (!creating && !current) refuse(404, 'listing_missing', 'This listing no longer exists.');
            if ((current?.revision ?? 0) !== change.expectedRevision) {
                refuse(409, 'listing_conflict', 'Someone else changed this listing. Load the latest version and try again.');
            }
            const previousGroups = taxonomy.plugins[id];
            if (change.action === 'delete') {
                // An unused taxonomy entry is harmless if the process stops during deletion.
                await fs.unlink(listingPath(id));
                if (previousGroups) {
                    delete taxonomy.plugins[id];
                    await writeTaxonomy(revision + 1, taxonomy, actor);
                }
                return { ok: true as const };
            }

            const now = Date.now();
            const updated = {
                revision: change.expectedRevision + 1,
                listed: change.listed,
                listedAt: current?.listedAt ?? (change.listed ? now : null),
                updatedAt: now,
                updatedBy: actor,
            };
            if (change.action === 'visibility') {
                if (!current) refuse(404, 'listing_missing', 'This listing no longer exists.');
                const listing = { ...current, ...updated };
                await writeShopFile(listingPath(id), listing);
                return adminListing(listing, taxonomy);
            }

            if (current && current.content.kind !== change.content.kind) {
                refuse(400, 'listing_kind', 'A listing cannot change its kind.');
            }
            const content = normalizeContent(change.content);
            const image = change.image === undefined ? current?.image : change.image ?? undefined;
            if (typeof change.image === 'string' && !decodeLogo(change.image)) invalidListingImage();
            let groups: Groups = { categoryId: change.categoryId, tagIds: [...new Set(change.tagIds)] };
            if (current && change.expectedGroups) {
                const { category, tags } = pluginGroups(taxonomy, id, 'other');
                const saved = { categoryId: category, tagIds: tags.map((tag) => tag.id) };
                if (sameGroups(groups, change.expectedGroups)) groups = saved;
                else if (!sameGroups(saved, change.expectedGroups) && !sameGroups(saved, groups)) {
                    refuse(409, 'listing_conflict', 'Someone else changed this listing’s category or tags. Load the latest version and try again.');
                }
            }
            const { categoryId, tagIds } = groups;
            if (!taxonomy.categories.some(({ id }) => id === categoryId) ||
                tagIds.some((id) => !taxonomy.tags.some((tag) => tag.id === id))) {
                refuse(400, 'group_missing', 'Choose an existing category and tags.');
            }

            const listing = {
                schemaVersion: 1 as const, id, requestId: current?.requestId ?? change.requestId.toLowerCase(),
                ...updated, content, image,
            };
            if (previousGroups?.categoryId !== categoryId || !sameGroups({ categoryId, tagIds: previousGroups.tagIds }, groups)) {
                // A new listing only becomes visible once its category and tags exist.
                taxonomy.plugins[id] = groups;
                await writeTaxonomy(revision + 1, taxonomy, actor);
            }
            await writeShopFile(listingPath(id), listing);
            return adminListing(listing, taxonomy);
        });
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        refuse(409, error.code, error.code === 'listing-invalid'
            ? 'This listing is damaged. Restore it from a backup.'
            : 'Shop categories or tags could not be read. Restore them from a backup.');
    }
}

async function readLogo(id: string) {
    const listing = await readListing(id, false).catch(() => null);
    const image = listing?.image && decodeLogo(listing.image);
    return listing && image ? { ...image, revision: listing.revision, listed: listing.listed } : null;
}

// At most 4 MiB of decoded logo bytes. A replacement or unlisting changes the file stamp.
const logos = shopFileCache<Awaited<ReturnType<typeof readLogo>>>(32);

export async function serveListingImage(event: H3Event, id: string | undefined, admin = false): Promise<Buffer | undefined> {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const missing = () => createError({ statusCode: 404, statusMessage: 'Listing image not found.' });
    if (!id || !ShopListingIdSchema.safeParse(id).success) throw missing();
    const image = await logos([listingPath(id)], () => readLogo(id));
    const version = getQuery(event).v;
    if (!image || (!admin && !image.listed) || (version !== undefined && version !== String(image.revision))) throw missing();
    if (!admin && version && shopImageCached(event, id + '-' + version)) return;
    setResponseHeader(event, 'Content-Type', image.contentType);
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    return image.bytes;
}
