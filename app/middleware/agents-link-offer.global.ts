/**
 * Takes a link offer out of the address before anything else sees it. Global middleware runs by name,
 * so this is ahead of `lock-page`, which would otherwise copy the offer into `/welcome?next=`. A signed
 * out visit lands on `/welcome` with the offer still after the `#`.
 */
import { defineNuxtRouteMiddleware, navigateTo } from '#app';
import { keepLinkOffer, LINK_OFFER_HASH } from '~/utils/agents-link-offer';

export default defineNuxtRouteMiddleware((to) => {
    if (import.meta.server || !to.hash.startsWith(LINK_OFFER_HASH)) return;
    if (to.path !== '/agents/link' && to.path !== '/welcome') return;
    keepLinkOffer(to.hash);
    return navigateTo({ path: to.path, query: to.query }, { replace: true });
});
