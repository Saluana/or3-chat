import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { readLimitedJsonBody } from '~~/server/utils/security/limited-json-body';
import { billingUser, billingOperation } from './helpers';
import { useBillingService } from '../runtime';

export default defineEventHandler(async event => {
    const userId = await billingUser(event, 'checkout');
    const input = z.object({
        interval: z.enum(['month', 'year']).default('year'),
        offerId: z.string().uuid().optional(),
    }).strict().safeParse(await readLimitedJsonBody(event, 512));
    if (!input.success) throw createError({ statusCode: 400, statusMessage: 'Invalid billing choice.' });
    return billingOperation(event, async () => ({ url: await useBillingService().checkout(userId, input.data.interval, input.data.offerId) }));
});
