import { createError, defineEventHandler, getQuery } from 'h3';
import { marketplaceListing } from '~~/shared/plugins/marketplace-display';
import type { ShopPluginDetails } from '~~/shared/shop/view';
import { taxonomyFor } from '../../../shop/access';
import { findListing, publicListing } from '../../../shop/listings';
import { shopPluginId, shopRead } from '../../../shop/route';
import { requireShopOpen, shopPlugin } from '../../../shop/service';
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
    const plugin = await shopPlugin(event, visitor, id, listingOnly ? 'listing' : 'details').catch((error: unknown) => {
        // Private details stay available for owned plugins when the storefront is closed.
        if ((error as { statusCode?: number } | null)?.statusCode === 404) requireShopOpen(event);
        throw error;
    });
    const entry = (await readCatalogEntry(plugin.pluginId).catch(() => null)) as Record<string, unknown> | null;
    const media = marketplaceListing(entry?.listing as Record<string, unknown> | undefined, acquisitionConfig().registryOrigin);
    return {
        plugin,
        detailsAvailable: entry !== null,
        description: typeof entry?.description === 'string' ? entry.description.slice(0, 20_000) : '',
        screenshots: media.screenshots,
        ...(media.sourceUrl ? { sourceUrl: media.sourceUrl } : {}),
    };
});
