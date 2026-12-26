import { defineEventHandler, getRouterParam } from 'h3';
import { requireAdminApiContext } from '../../../../../admin/api';
import { serveListingImage } from '../../../../../shop/listings';

export default defineEventHandler(async (event) => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    return serveListingImage(event, getRouterParam(event, 'id'), true);
});
