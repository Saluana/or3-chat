import { computed } from 'vue';
import { getActiveWorkspaceId } from '~/db/client';
import { listPortableClientSources } from './portable-client-runtime';

/** Only sources selected by the current workspace's verified runtime manifest. */
export function useChatHomeWidgets() {
    return computed(() => listPortableClientSources().flatMap(({ descriptor, workspaceId }) => {
        if (workspaceId !== (getActiveWorkspaceId() ?? 'local') ||
            !descriptor.effectiveGrants.includes('ui.pane.register')) return [];
        return (descriptor.chatHomeWidgets ?? []).map((widget) => ({
            ...widget,
            pluginId: descriptor.id,
            pluginName: descriptor.name,
        }));
    }));
}
