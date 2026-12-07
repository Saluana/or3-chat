import { defineEventHandler, getQuery } from 'h3';
import { marketplaceListing } from '~~/shared/plugins/marketplace-display';
import type { ShopPluginDetails } from '~~/shared/shop/view';
import { shopPluginId, shopRead } from '../../../shop/route';
import { requireShopOpen, shopPlugin } from '../../../shop/service';
import { acquisitionConfig } from '../../../utils/plugins/acquisition/config';
import { readCatalogEntry } from '../../../utils/plugins/marketplace/service';

export default defineEventHandler(async (event): Promise<ShopPluginDetails> => {
    const visitor = await shopRead(event);
    const listingOnly = getQuery(event).listing === '1';
    if (listingOnly) requireShopOpen(event);
    const plugin = await shopPlugin(event, visitor, shopPluginId(event), listingOnly ? 'listing' : 'details');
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
