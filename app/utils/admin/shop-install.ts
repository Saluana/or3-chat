import type { AdminShopReview } from '~~/server/api/admin/shop/marketplace/[pluginId].get';
import { getTrustedHostUiDecision } from '~~/shared/plugins/host-esm-facade-runtime';

export const runtimeAdvice = 'Trusted plugins need the admin console’s plugin runtime. Check that /_plugins/host-vue.mjs, /_plugins/host-sdk.mjs and /_plugins/host-render-proof.mjs load as JavaScript, then reload this page.';
export function runtimeIssue() {
    return getTrustedHostUiDecision().status === 'supported' ? null : runtimeAdvice;
}

export function reviewIssue(review: AdminShopReview) {
    return review.installIssue || (review.trusted && !review.installed ? runtimeIssue() : null);
}

export interface Pilot { id: string; name: string }
const key = 'or3.shop.pilot.v1';

export function rememberPilot(id: string | null) {
    try {
        if (id) localStorage.setItem(key, id);
        else localStorage.removeItem(key);
    } catch { /* Private browsing can disable persistence. */ }
}
export async function resolvePilot(id?: string): Promise<Pilot | null> {
    try {
        const target = id ?? localStorage.getItem(key);
        if (!target) return null;
        const result = await $fetch<Pilot | null, '/api/admin/shop/pilot'>('/api/admin/shop/pilot', {
            query: { id: target }, retry: 0,
        });
        return result?.id === target ? result : null;
    } catch { return null; }
}
