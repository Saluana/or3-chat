import { isRemoteAccess } from '~/utils/remote-access';
import { vueCard } from '@or3/plugin-sdk/cards/vue';
import { defineAsyncComponent } from 'vue';
import { registerDashboardPlugin } from '~/composables/dashboard/useDashboardPlugins';
import { registerToolCardBinding } from '~/composables/chat/tool-cards';
import { CONNECTOR_TOOL_PREFIX } from '~/utils/connectors/connector-result';

const ConnectorReplyCard = defineAsyncComponent(() => import('~/components/connectors/ConnectorReplyCard.vue'));

export default defineNuxtPlugin((nuxtApp) => {
    if (isRemoteAccess()) return;
    // One OR3-owned binding handles saved sources, calendar times and invitations.
    const card = registerToolCardBinding({
        tool: CONNECTOR_TOOL_PREFIX,
        ownerPluginId: null,
        source: { kind: 'page', module: vueCard(ConnectorReplyCard) },
        label: 'Source',
        // Inline, like every other tool: the card stays where the reply used it.
        placement: 'inline',
        chrome: 'none',
        minHeight: 48,
    });
    const dashboard = registerDashboardPlugin({
        id: 'core:connectors',
        icon: 'pixelarticons:plug',
        iconToken: 'connectors.connector',
        label: 'Connectors',
        description: 'Services chats can use',
        order: 45,
        pages: [
            {
                id: 'connectors',
                title: 'Connectors',
                icon: 'pixelarticons:plug',
                iconToken: 'connectors.connector',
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
