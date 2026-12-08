import { SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { ShopItem, ShopListing, ShopPlugin } from '~~/shared/shop/view';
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

export function shopTerms(plugin: ShopItem): string {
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
