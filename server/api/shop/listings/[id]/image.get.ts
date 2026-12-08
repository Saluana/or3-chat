import { defineEventHandler, getRouterParam } from 'h3';
import { serveListingImage } from '../../../../shop/listings';
import { shopRead } from '../../../../shop/route';
import { requireShopOpen } from '../../../../shop/service';

export default defineEventHandler(async (event) => {
    await shopRead(event);
    requireShopOpen(event);
    return serveListingImage(event, getRouterParam(event, 'id'));
});
