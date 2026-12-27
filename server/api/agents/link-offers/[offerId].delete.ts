/** DELETE → 204. Removes the person's own offer; the answer is the same if there was none. */
import { defineEventHandler, getRouterParam, setResponseStatus } from 'h3';
import { linkOffers } from '../../../../shared/agents/server/link-offers';
import { requireAgentsAccount } from '../_request';

export default defineEventHandler(async (event) => {
    const { account, enabled } = await requireAgentsAccount(event, { name: 'offer-delete', perMinute: 30 });
    if (!enabled) linkOffers.clear();
    linkOffers.remove(account, getRouterParam(event, 'offerId') ?? '');
    setResponseStatus(event, 204);
    return null;
});
