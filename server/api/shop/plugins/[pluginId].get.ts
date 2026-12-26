import { createError, defineEventHandler, getQuery } from 'h3';
import { marketplaceListing } from '~~/shared/plugins/marketplace-display';
import type { ShopPluginDetails } from '~~/shared/shop/view';
import { taxonomyFor } from '../../../shop/access';
import { findListing, publicListing } from '../../../shop/listings';
import { shopPluginId, shopRead } from '../../../shop/route';
import { requireShopOpen, shopPluginView } from '../../../shop/service';
import { acquisitionConfig } from '../../../utils/plugins/acquisition/config';
import { readCatalogEntry } from '../../../utils/plugins/marketplace/service';

export default defineEventHandler(async (event): Promise<ShopPluginDetails> => {
    const visitor = await shopRead(event);
    const listingOnly = getQuery(event).listing === '1';
    if (listingOnly) requireShopOpen(event);
    const id = shopPluginId(event);
    const listing = await findListing(id);
    if (listing) {
        requireShopOpen(event);
        if (!listing.listed) throw createError({ statusCode: 404, statusMessage: 'This plugin is not in the Shop.' });
        return {
            plugin: publicListing(listing, await taxonomyFor(event)),
            detailsAvailable: true,
            description: listing.content.description,
            screenshots: [],
            ...(listing.content.kind === 'prompt' ? { promptText: listing.content.text } : {}),
        };
    }
    const { plugin, publicMedia } = await shopPluginView(event, visitor, id, listingOnly ? 'listing' : 'details').catch((error: unknown) => {
        // Private details stay available for owned plugins when the storefront is closed.
        if ((error as { statusCode?: number } | null)?.statusCode === 404) requireShopOpen(event);
        throw error;
    });
    // A private package supplies its own summary. Never look up its ID in the public catalog.
    if (!publicMedia) return { plugin, detailsAvailable: true, description: '', screenshots: [] };
    // Local terms and permissions never wait for the remote registry.
    const media = shopMedia(id, plugin.version, getQuery(event).media === '1');
    return media ? { plugin, ...await media }
        : { plugin, detailsAvailable: true, mediaPending: true, description: '', screenshots: [] };
});

type Media = Omit<ShopPluginDetails, 'plugin'>;
const cache = new Map<string, { expires: number; result: Media | Promise<Media> }>();

/** Share only public display fields. Review, acquisition and billing reads stay fresh. */
function shopMedia(id: string, version: string | null, load: boolean): Media | Promise<Media> | undefined {
    const origin = acquisitionConfig().registryOrigin;
    const key = JSON.stringify([origin, id, version]);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
        return !load && cached.result instanceof Promise ? undefined : cached.result;
    }
    if (!load) return;
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    const result = readCatalogEntry(id).then((value): Media => {
        const entry = value as Record<string, unknown> | null;
        const media = marketplaceListing(entry?.listing as Record<string, unknown> | undefined, origin);
        return {
            detailsAvailable: entry !== null,
            description: typeof entry?.description === 'string' ? entry.description.slice(0, 20_000) : '',
            screenshots: media.screenshots,
            ...(media.sourceUrl ? { sourceUrl: media.sourceUrl } : {}),
        };
    }).catch((): Media => ({ detailsAvailable: false, description: '', screenshots: [] }));
    cache.set(key, { result, expires: Date.now() + 60_000 });
    void result.then(media => {
        const entry = cache.get(key);
        if (entry?.result !== result) return;
        if (media.detailsAvailable) entry.result = media;
        else cache.delete(key);
    });
    return result;
}
