import { vueCard } from '@or3/plugin-sdk/cards/vue';
import { registerDashboardPlugin } from '~/composables/dashboard/useDashboardPlugins';
import { registerToolCard } from '~/utils/chat/tool-cards-public';
import { CONNECTOR_TOOL_PREFIX } from '~/utils/connectors/connector-result';
import ConnectorSourceCard from '~/components/connectors/ConnectorSourceCard.vue';

// Connectors run in the browser-only build; authenticated Cloud disables them.
export default defineNuxtPlugin((nuxtApp) => {
    if (useRuntimeConfig().public.ssrAuthEnabled === true) return;
    // One OR3-owned binding covers every connector action, including saved replies.
    const card = registerToolCard({
        tool: CONNECTOR_TOOL_PREFIX,
        card: vueCard(ConnectorSourceCard),
        label: 'Source',
        placement: 'end',
        chrome: 'none',
        minHeight: 48,
    });
    const dashboard = registerDashboardPlugin({
        id: 'core:connectors',
        icon: 'i-lucide-plug',
        label: 'Connectors',
        description: 'Services chats can use',
        order: 45,
        pages: [
            {
                id: 'connectors',
                title: 'Connectors',
                icon: 'i-lucide-plug',
                description: 'Add services and choose what chats can use',
                component: () => import('~/components/connectors/ConnectorsPage.vue'),
            },
        ],
    });
    const dispose = () => {
        card.dispose();
        dashboard.dispose();
    };
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
