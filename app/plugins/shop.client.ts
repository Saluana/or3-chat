import { defineAsyncComponent, defineComponent, h, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { registerDashboardPlugin } from '~/composables/dashboard/useDashboardPlugins';
import { MY_PLUGINS_PANE_ID, SHOP_PANE_ID } from '~/composables/shop/useShopNavigation';

export default defineNuxtPlugin(() => {
    if (!useRuntimeConfig().public.ssrAuthEnabled) return;

    const { data } = useSessionContext({ autoLoad: false });
    const panes = usePaneApps();
    const ShopPane = defineAsyncComponent(() => import('~/components/shop/ShopPane.vue'));
    const library = defineComponent({ render: () => h(ShopPane, { initialView: 'library' }) });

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
        const dashboard = registerDashboardPlugin({
            id: 'shop',
            label: 'Shop',
            icon: 'i-lucide-shopping-bag',
            order: 145,
            access: { authRequired: true },
            pages: [{ id: 'home', title: 'Shop', component: () => import('~/components/shop/ShopDashboardLauncher.vue') }],
        });
        onCleanup(() => { dashboard.dispose(); handle.dispose(); });
    }, { immediate: true });

    if (import.meta.hot) import.meta.hot.dispose(() => { stopLibrary(); stopStore(); });
});
