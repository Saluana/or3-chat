import { computed } from 'vue';
import { useState } from '#imports';
import { SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { RecommendedPlugin, ShopItem, ShopListing, ShopPlugin } from '~~/shared/shop/view';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { formatDate } from '~/utils/date';

/** What a card shows. The admin preview has no visitor, so it fills in only these. */
type CardDisplay = 'pluginId' | 'name' | 'publisherName' | 'summary' | 'category' | 'icon' | 'externalCostNote';
export type ShopCardPlugin = Pick<ShopPlugin, CardDisplay | 'kind' | 'terms' | 'action' | 'inLibrary'> & Partial<Pick<ShopPlugin, 'portableClient'>>;
export type ShopCardItem = ShopCardPlugin | (Pick<ShopListing, CardDisplay> & ({ kind: 'prompt' } | { kind: 'connector'; connector: { url: string } }));

/** "3 plugins" when everything is one kind, otherwise "3 items". */
export function shopNoun(kinds: Iterable<ShopItemKind>, count = 2): string {
    const [kind, other] = new Set(kinds);
    const { one, many } = kind && !other ? SHOP_KIND_LABELS[kind] : { one: 'item', many: 'items' };
    return (count === 1 ? one : many).toLowerCase();
}

/** The single label on a card. */
export function shopCardLabel(plugin: ShopCardItem): string {
    if (plugin.kind !== 'plugin') return 'Free';
    if (plugin.action === 'upgrade') return 'Needs the paid plan';
    if (plugin.action === 'cannot-check') return 'Can’t check access';
    if (plugin.action === 'open') return 'On in this workspace';
    if (plugin.inLibrary) return 'In My plugins';
    return plugin.terms?.kind === 'free' ? 'Free' : 'Included in plan';
}

export function shopTerms(plugin: ShopItem, connectorPlanRequired = false): string {
    if (plugin.kind === 'connector' && plugin.listed && connectorPlanRequired) return 'Cloud access required';
    if (plugin.kind !== 'plugin') return plugin.listed ? 'Free' : 'No longer in the Shop';
    if (plugin.owned) return 'Yours to keep';
    if (plugin.planEndsAt) return `Included in your plan until ${formatDate(plugin.planEndsAt)}`;
    if (plugin.terms?.kind === 'free') return 'Free';
    return plugin.terms ? 'Included in the paid plan' : 'No longer in the Shop';
}

/** What an outside service costs, which the Shop's own terms do not cover. */
export function shopCostNote(plugin: ShopCardItem): string | null {
    if (!plugin.externalCostNote || plugin.kind !== 'plugin') return plugin.externalCostNote;
    return plugin.terms?.kind === 'free' ? `Free to install. ${plugin.externalCostNote}` : plugin.externalCostNote;
}

export function shopError(error: unknown): { code?: string; message: string } {
    const body = (error as { data?: { statusCode?: number; statusMessage?: string; data?: { code?: string } } } | null)?.data;
    return {
        code: body?.data?.code,
        // Only Shop refusals and limits carry copy written for people.
        message: ((body?.data?.code || body?.statusCode === 429) && body.statusMessage) || 'Something went wrong. Check your connection and try again.',
    };
}

type Recommendations = { items: RecommendedPlugin[]; canManage: boolean; pendingPluginIds: string[] };

/** Discovery and the dashboard share the response for the active account and workspace. */
export function useShopRecommendations() {
    const session = useSessionContext({ autoLoad: false });
    const userId = computed(() => session.data.value?.session?.user?.id);
    const workspaceId = computed(() => session.data.value?.session?.workspace?.id);
    const key = computed(() => userId.value && workspaceId.value ? JSON.stringify([userId.value, workspaceId.value]) : null);
    const cache = useState<{ key: string; result?: Recommendations; loading: boolean; failed: boolean } | null>(
        'shop-recommendations', () => null,
    );
    const current = computed(() => cache.value?.key === key.value ? cache.value : null);
    const setupTarget = useState<{ account: string; workspace: string } | null>('shop-template-setup-target', () => null);
    const setupFailed = useState<{ account: string; workspace: string } | null>('shop-template-setup-failed', () => null);
    const setupRetryRevision = useState<number>('shop-template-setup-retry', () => 0);
    const pendingPluginIds = computed(() => current.value?.result?.pendingPluginIds ?? []);
    const setupFailedHere = computed(() => {
        const failed = setupFailed.value;
        return failed !== null && failed.account === userId.value && failed.workspace === workspaceId.value;
    });
    const settingUp = computed(() => {
        if (setupFailedHere.value) return false;
        const target = setupTarget.value;
        return pendingPluginIds.value.length > 0 ||
            (target !== null && target.account === userId.value && target.workspace === workspaceId.value);
    });
    function retrySetup() {
        setupFailed.value = null;
        setupRetryRevision.value++;
    }

    async function load(force = false) {
        if (!key.value || (!force && current.value?.loading)) return;
        cache.value = { key: key.value, result: current.value?.result, loading: true, failed: false };
        const request = cache.value;
        try {
            while (current.value === request) {
                const previous = request.result;
                const result = await $fetch<Recommendations, '/api/shop/recommended'>('/api/shop/recommended', { cache: 'no-store' });
                if (current.value !== request) return;
                // An optional plugin action can finish while this request is in flight.
                if (request.result !== previous) continue;
                request.result = result;
                return;
            }
        } catch {
            if (current.value === request) request.failed = true;
        } finally {
            request.loading = false;
        }
    }

    return {
        userId, workspaceId, current, pendingPluginIds, settingUp,
        setupTarget, setupFailed, setupFailedHere, setupRetryRevision, retrySetup, load,
    };
}
