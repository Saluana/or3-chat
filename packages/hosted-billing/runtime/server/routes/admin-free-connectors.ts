import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireSupportAdmin } from '~~/server/admin/customers';
import { enforceGenericAdminRateLimit } from '~~/server/admin/auth/rate-limit';
import { readLimitedJsonBody } from '~~/server/utils/security/limited-json-body';
import type { FreeConnectorPolicy } from '../../types';
import { freeConnectorsDefault } from '../config';
import { BillingCommandError } from '../store';
import { useBillingService } from '../runtime';

const Policy = z.object({ override: z.boolean().nullable(), previousOverride: z.boolean().nullable() }).strict();

export default defineEventHandler(async (event): Promise<FreeConnectorPolicy> => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (event.method !== 'GET' && event.method !== 'POST') throw createError({ statusCode: 405 });
    const actor = await requireSupportAdmin(event, { mutation: event.method === 'POST' });
    const { store } = useBillingService();
    if (event.method === 'POST') {
        enforceGenericAdminRateLimit(event, 'free-connectors-policy');
        const input = Policy.safeParse(await readLimitedJsonBody(event));
        if (!input.success) throw createError({ statusCode: 400, statusMessage: 'Choose a Free Local Connectors policy.' });
        try { store.setFreeConnectorsOverride(input.data.override, input.data.previousOverride, actor); }
        catch (error) {
            if (error instanceof BillingCommandError) throw createError({ statusCode: error.statusCode, statusMessage: error.message });
            throw error;
        }
    }
    const override = store.freeConnectorsOverride();
    const deploymentDefault = freeConnectorsDefault();
    return { override, deploymentDefault, enabled: override ?? deploymentDefault };
});
