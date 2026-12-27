/** POST {offerId, route, expiresAt} → {expiresAt}. A computer says it is ready to link. */
import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { linkOfferSchema, linkOffers } from '../../../../shared/agents/server/link-offers';
import { requireAgentsAccount } from '../_request';
import { assertUserOpen } from '../../../utils/account-deletion/registry';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

export default defineEventHandler(async (event) => {
    const { account, enabled, generation } = await requireAgentsAccount(event, { name: 'offer-create', perMinute: 10 });
    if (!enabled) {
        linkOffers.clear();
        throw createError({ statusCode: 403, statusMessage: 'Agents is turned off on this site.' });
    }
    assertUserOpen(account);
    const parsed = linkOfferSchema.safeParse(await readLimitedJsonBody(event, 2048));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'That link offer is not valid.' });
    const result = linkOffers.add(account, parsed.data, generation, Date.now());
    switch (result.status) {
        case 'ok':
            return { expiresAt: result.expiresAt };
        case 'expired':
            throw createError({ statusCode: 410, statusMessage: 'That link offer has ended.' });
        case 'too-many':
            setResponseHeader(event, 'Retry-After', 120);
            throw createError({ statusCode: 429, statusMessage: 'Too many computers are waiting to link.' });
        case 'conflict':
            throw createError({ statusCode: 409, statusMessage: 'That link offer is already in use.' });
        default:
            throw createError({ statusCode: 503, statusMessage: 'Linking is busy. Try again shortly.' });
    }
});
