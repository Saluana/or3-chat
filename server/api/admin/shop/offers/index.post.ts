import { defineEventHandler, readBody, setResponseHeader } from 'h3';
import { z } from 'zod';
import { ShopPluginIdSchema, ShopTermsSchema } from '~~/shared/shop/contracts';
import { ShopListingIdSchema } from '~~/shared/shop/listings';
import { requireAdminApiContext } from '../../../../admin/api';
import { parseAdminInput } from '../../../../admin/input';
import { changeOffer } from '../../../../shop/admin';
import { requesterIdentity } from '../../../../utils/plugins/acquisition/route-identity';

const base = {
    // Prompts and connectors own ids of that form.
    pluginId: ShopPluginIdSchema.refine((id) => !ShopListingIdSchema.safeParse(id).success),
    expectedRevision: z.number().int().nonnegative(),
};
const listing = {
    ...base,
    terms: ShopTermsSchema,
    /** False keeps a plugin hidden while its terms change. */
    listed: z.boolean().default(true),
    featured: z.boolean(),
    /** Exactly what the administrator reviewed. */
    releaseId: z.string().min(1).max(128),
    packageTreeSha256: z.string().regex(/^sha256-[a-f0-9]{64}$/),
    authoritySha256: z.string(),
    licenseExpression: z.string().max(256),
    licenseTextSha256: z.string(),
    selectedAlternative: z.string().max(128).optional(),
    licenseConfirmed: z.boolean(),
};
const Body = z.discriminatedUnion('action', [
    z.object({ action: z.literal('preview'), ...listing }).strict(),
    z.object({ action: z.literal('list'), ...listing }).strict(),
    z.object({ action: z.literal('show'), ...base }).strict(),
    z.object({ action: z.literal('unlist'), ...base }).strict(),
    z.object({ action: z.literal('withdraw'), ...base }).strict(),
]);
export type ShopOfferChange = z.infer<typeof Body>;

export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    return changeOffer(event, parseAdminInput(Body, await readBody(event), 'Refresh the page and try again.'), requesterIdentity(context));
});
