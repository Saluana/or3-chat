import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { ShopStoreError } from '../../../shop/files';
import { readStorefront, readTaxonomy } from '../../../shop/storefront';

/** The saved storefront, categories and tags. A damaged file is reported here, never replaced. */
export default defineEventHandler(async (event) => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    try {
        const [front, groups] = await Promise.all([readStorefront(), readTaxonomy()]);
        return {
            storefront: { revision: front?.revision ?? 0, value: front?.storefront ?? null },
            taxonomy: { revision: groups.revision, value: groups.taxonomy },
        };
    } catch (error) {
        if (!(error instanceof ShopStoreError)) throw error;
        throw createError({ statusCode: 409, statusMessage: `${error.message}.`, data: { code: error.code } });
    }
});
