import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import type { ConnectorCheck } from '~~/shared/shop/listings';
import { requireAdminApiContext } from '../../../admin/api';
import { parseAdminInput } from '../../../admin/input';
import { checkShopConnector } from '../../../shop/connector-check';
import { requesterIdentity } from '../../../utils/plugins/acquisition/route-identity';
import { checkRateLimit } from '../../../utils/rate-limit';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

const Body = z.object({ url: z.string().trim(), issuer: z.string().trim().optional() }).strict();

export default defineEventHandler(async (event): Promise<ConnectorCheck> => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!(await checkRateLimit(`shop:connector-check:${requesterIdentity(context)}`, { window: 60, max: 10 }))) {
        throw createError({ statusCode: 429, statusMessage: 'Too many connector checks. Wait a minute and try again.' });
    }
    const { url, issuer } = parseAdminInput(Body, await readLimitedJsonBody(event), 'Enter the connector address to check.');
    return checkShopConnector(url, issuer);
});
