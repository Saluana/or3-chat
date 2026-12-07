import { useState } from '#imports';

import { getOpenWorkspaceTabs } from '~/core/search/command-palette/sources/workspace-tab-source';
import { getPaletteHostContext } from '~/composables/search/useCommandPalette';

export const SHOP_PANE_ID = 'or3-shop';
export const MY_PLUGINS_PANE_ID = 'or3-my-plugins';

/** The dashboard launcher sends a shared listing to the Shop pane once. */
export const useShopListingIntent = () => useState<string | null>('shop-listing-intent', () => null);

export async function openShopPane(appId: typeof SHOP_PANE_ID | typeof MY_PLUGINS_PANE_ID) {
    const host = getPaletteHostContext();
    if (!host) return;
    const existing = getOpenWorkspaceTabs().find(
        (tab) => tab.resource.kind === 'app' && tab.resource.appId === appId,
    );
    return existing && host.openWorkspaceTab
        ? host.openWorkspaceTab(existing.id)
        : host.openPaneApp(appId, undefined, 'active');
}
