import { computed } from 'vue';
import { useRuntimeConfig } from '#imports';
import { getActiveWorkspaceId } from '~/db/client';
import { clientSources, clientSourcesReadyWorkspaceId } from './portable-client-sources';

export function useChatHomeWidgetSourcesReady() {
    const config = useRuntimeConfig();
    return computed(() => config.public.ssrAuthEnabled !== true
        || config.public.admin?.pluginRuntimeLoaderEnabled === false
        || clientSourcesReadyWorkspaceId.value === (getActiveWorkspaceId() ?? 'local'));
}

/** Only sources selected by the current workspace's verified runtime manifest. */
export function useChatHomeWidgets() {
    return computed(() => Array.from(clientSources.values()).flatMap(({ descriptor, workspaceId }) => {
        if (workspaceId !== (getActiveWorkspaceId() ?? 'local') ||
            !descriptor.effectiveGrants.includes('ui.pane.register')) return [];
        return (descriptor.chatHomeWidgets ?? []).map((widget) => ({
            ...widget,
            pluginId: descriptor.id,
            pluginName: descriptor.name,
        }));
    }));
}
