import { defineAsyncComponent, defineComponent, h, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { usePaneApps } from '~/composables/core/usePaneApps';
import {
    MY_PLUGINS_PANE_ID, SHOP_PANE_ID, useShopListingIntent, useShopSessionVersion, useShopTabViews, useShopViewIntent,
} from '~/composables/shop/useShopNavigation';

export default defineNuxtPlugin(() => {
    if (!useRuntimeConfig().public.ssrAuthEnabled) return;

    const { data } = useSessionContext({ autoLoad: false });
    const panes = usePaneApps();
    const ShopPane = defineAsyncComponent({
        loader: () => import('~/components/shop/ShopPane.vue'),
        // Re-evaluate KeepAlive's name filter when the lazy component resolves.
        suspensible: false,
    });
    const library = defineComponent({
        name: 'ShopMyPluginsPane',
        inheritAttrs: false,
        setup: (_, { attrs }) => () => h(ShopPane, { ...attrs, initialView: 'library' }),
    });

    const listingIntent = useShopListingIntent();
    const viewIntent = useShopViewIntent();
    const tabViews = useShopTabViews();
    const sessionVersion = useShopSessionVersion();
    const stopIdentity = watch(() => {
        const session = data.value?.session;
        return session?.authenticated ? session.user?.id : undefined;
    }, () => {
        sessionVersion.value++;
        listingIntent.value = null;
        viewIntent.value = null;
        tabViews.value.clear();
    }, { flush: 'sync' });

    const stopLibrary = watch(() => data.value?.session?.authenticated === true, (signedIn, _, onCleanup) => {
        if (!signedIn) return;
        const handle = panes.registerPaneApp({
            id: MY_PLUGINS_PANE_ID, label: 'My plugins', icon: 'i-lucide-blocks', component: library,
        });
        onCleanup(handle.dispose);
    }, { immediate: true });

    const stopStore = watch(() => data.value?.session?.authenticated && data.value.shopEnabled, (enabled, _, onCleanup) => {
        if (!enabled) return;
        const handle = panes.registerPaneApp({
            id: SHOP_PANE_ID, label: 'Shop', icon: 'i-lucide-shopping-bag', component: ShopPane,
        });
        // The Plugins sidebar owns both shortcuts. PageShell handles shared URLs.
        onCleanup(() => {
            sessionVersion.value++;
            listingIntent.value = null;
            handle.dispose();
        });
    }, { immediate: true });

    if (import.meta.hot) import.meta.hot.dispose(() => { stopIdentity(); stopLibrary(); stopStore(); });
});
