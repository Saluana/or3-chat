import { defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { SHOP_BANNER_IMAGE_SAVE_MAX_BYTES, ShopStorefrontSchema } from '~~/shared/shop/storefront';
import { requireAdminApiContext } from '../../../admin/api';
import { parseAdminInput } from '../../../admin/input';
import { saveStorefront } from '../../../shop/storefront';
import { requesterIdentity } from '../../../utils/plugins/acquisition/route-identity';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

const BODY_MAX_BYTES = 4 * Math.ceil(SHOP_BANNER_IMAGE_SAVE_MAX_BYTES / 3) + 512 * 1024;

const Body = z.object({ expectedRevision: z.number().int().nonnegative(), value: ShopStorefrontSchema }).strict();

export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const body = parseAdminInput(Body, await readLimitedJsonBody(event, BODY_MAX_BYTES), 'Give each banner a headline and every shelf a title. For a banner link, choose a plugin or enter an HTTP or HTTPS URL.');
    return saveStorefront(body.expectedRevision, body.value, requesterIdentity(context));
});
