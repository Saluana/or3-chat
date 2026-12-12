import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { SHOP_LISTING_IMAGE_MAX_BYTES, ShopListingChangeSchema } from '~~/shared/shop/listings';
import { requireAdminApiContext } from '../../../admin/api';
import { changeListing, invalidConnectorAddress, invalidListingImage } from '../../../shop/listings';
import { requesterIdentity } from '../../../utils/plugins/acquisition/route-identity';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

const bodyMaxBytes = 4 * Math.ceil(SHOP_LISTING_IMAGE_MAX_BYTES / 3) + 128 * 1024;

export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const body = ShopListingChangeSchema.safeParse(await readLimitedJsonBody(event, bodyMaxBytes));
    if (!body.success) {
        for (const { path } of body.error.issues) {
            if (path[0] === 'image') invalidListingImage();
            if (path[0] === 'content' && path[1] === 'connector' && (path[2] === 'url' || path[2] === 'issuer')) invalidConnectorAddress(path[2]);
        }
        throw createError({ statusCode: 400, statusMessage: 'Check the listing details and try again.' });
    }
    return changeListing(body.data, requesterIdentity(context));
});
