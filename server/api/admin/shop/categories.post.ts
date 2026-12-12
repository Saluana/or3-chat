import { defineEventHandler, readBody, setResponseHeader } from 'h3';
import { z } from 'zod';
import { ShopTaxonomySchema } from '~~/shared/shop/storefront';
import { requireAdminApiContext } from '../../../admin/api';
import { parseAdminInput } from '../../../admin/input';
import { saveTaxonomy } from '../../../shop/storefront';
import { requesterIdentity } from '../../../utils/plugins/acquisition/route-identity';

const Body = z.object({ expectedRevision: z.number().int().nonnegative(), value: ShopTaxonomySchema }).strict();

export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const body = parseAdminInput(Body, await readBody(event), 'Give every category and tag its own name.');
    return saveTaxonomy(body.expectedRevision, body.value, requesterIdentity(context));
});
