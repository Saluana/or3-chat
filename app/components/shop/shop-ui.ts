import type { ShopPlugin } from '~~/shared/shop/view';
import { formatDate } from '~/utils/date';

/** What a card shows. The admin preview has no visitor, so it fills in only these. */
export type ShopCardPlugin = Pick<ShopPlugin, 'pluginId' | 'name' | 'publisherName' | 'summary' | 'category' | 'icon' | 'terms' | 'externalCostNote' | 'action' | 'inLibrary'> & Partial<Pick<ShopPlugin, 'portableClient'>>;

/** The single label on a card. */
export function shopCardLabel(plugin: ShopCardPlugin): string {
    if (plugin.action === 'upgrade') return 'Needs the paid plan';
    if (plugin.action === 'cannot-check') return 'Can’t check access';
    if (plugin.action === 'open') return 'On in this workspace';
    if (plugin.inLibrary) return 'In My plugins';
    return plugin.terms?.kind === 'free' ? 'Free' : 'Included in plan';
}

export function shopTerms(plugin: ShopPlugin): string {
    if (plugin.owned) return 'Yours to keep';
    if (plugin.planEndsAt) return `Included in your plan until ${formatDate(plugin.planEndsAt)}`;
    if (plugin.terms?.kind === 'free') return 'Free';
    return plugin.terms ? 'Included in the paid plan' : 'No longer in the Shop';
}

/** What an outside service costs, which the Shop's own terms do not cover. */
export function shopCostNote(plugin: Pick<ShopPlugin, 'terms' | 'externalCostNote'>): string | null {
    if (!plugin.externalCostNote) return null;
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
