import { defineEventHandler, getRouterParam } from 'h3';
import { requireAdminApiContext } from '../../../../admin/api';
import { serveBannerImage } from '../../../../shop/banner-images';
import { readStorefront } from '../../../../shop/storefront';

export default defineEventHandler(async (event) => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    const saved = await readStorefront();
    return serveBannerImage(event, getRouterParam(event, 'id'), saved?.storefront ?? null, true);
});
