import { useEventBus } from '@vueuse/core';
import type { ShopPlugin } from '~~/shared/shop/view';
import { useState } from '#imports';

import { getOpenWorkspaceTabs } from '~/core/search/command-palette/sources/workspace-tab-source';
import { ensurePaletteHostContext, getPaletteHostContext } from '~/composables/search/useCommandPalette';

export const SHOP_PANE_ID = 'or3-shop';
export const MY_PLUGINS_PANE_ID = 'or3-my-plugins';
export type ShopView = 'home' | 'library';

/** The dashboard launcher sends a shared listing to the Shop pane once. */
export const useShopListingIntent = () => useState<string | { id: string; targetTabId: string } | null>('shop-listing-intent', () => null);
export const useShopViewIntent = () => useState<{ tabId: string; view: ShopView; focus: boolean } | null>('shop-view-intent', () => null);
export const useShopTabViews = () => useState<Map<string, { view: ShopView }>>('shop-tab-views', () => new Map());
export const useShopSessionVersion = () => useState<number>('shop-session-version', () => 0);
/** Tracks the shelf a listing was opened from so standalone detail pages can navigate back cleanly. */
export const useShopShelfReturn = () => useState<{ shelfId: string; pluginId: string } | null>('shop-shelf-return', () => null);
// Client panes subscribe for their lifetime, including while kept alive. Null means visibility changed.
export const useShopChanges = () => useEventBus<ShopPlugin | null>('or3:shop:changes');
/** Cached standalone shelves check this on return. */
export const useShopMutationVersion = () => useState<number>('shop-mutation-version', () => 0);

export function findOpenShopTab(appId: typeof SHOP_PANE_ID | typeof MY_PLUGINS_PANE_ID) {
    return getOpenWorkspaceTabs().find((tab) => tab.resource.kind === 'app' && tab.resource.appId === appId);
}

export async function openShopPane(appId: typeof SHOP_PANE_ID | typeof MY_PLUGINS_PANE_ID, focus = false) {
    const views = useShopTabViews();
    const intent = useShopViewIntent();
    const sessionVersion = useShopSessionVersion();
    const version = sessionVersion.value;
    const host = await ensurePaletteHostContext();
    if (!host || sessionVersion.value !== version) return;
    const existing = findOpenShopTab(appId);
    const otherAppId = appId === SHOP_PANE_ID ? MY_PLUGINS_PANE_ID : SHOP_PANE_ID;
    const targetView: ShopView = appId === SHOP_PANE_ID ? 'home' : 'library';
    const tab = existing ?? getOpenWorkspaceTabs().find((open) =>
        open.resource.kind === 'app' && open.resource.appId === otherAppId &&
        views.value.get(open.id)?.view === targetView);
    if (!tab || !host.openWorkspaceTab) return host.openPaneApp(appId, undefined, 'active');

    const result = await host.openWorkspaceTab(tab.id);
    if (result.ok && sessionVersion.value === version && getPaletteHostContext() === host &&
        getOpenWorkspaceTabs().some((open) => open.id === tab.id)) {
        intent.value = { tabId: tab.id, view: targetView, focus };
    }
    return result;
}
