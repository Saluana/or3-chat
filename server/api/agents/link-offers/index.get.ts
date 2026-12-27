/** GET → {offers}. Only the signed-in person's own, and none while Agents is off. */
import { defineEventHandler } from 'h3';
import { linkOffers } from '../../../../shared/agents/server/link-offers';
import { requireAgentsAccount } from '../_request';

export default defineEventHandler(async (event) => {
    const { account, enabled, generation } = await requireAgentsAccount(event, { name: 'offer-list', perMinute: 60 });
    if (!enabled) linkOffers.clear();
    return { offers: enabled ? linkOffers.list(account, generation, Date.now()) : [] };
});
