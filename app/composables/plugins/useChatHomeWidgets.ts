import { computed } from 'vue';
import { getActiveWorkspaceId } from '~/db/client';
import { clientSources } from './portable-client-sources';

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
