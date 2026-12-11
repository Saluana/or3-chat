import { resourceStatusKey } from './useWorkspaceActivity';
import { workspaceTabStatusDescription } from '~/core/workspace-tabs/display';
import { computed, hasInjectionContext, inject, type MaybeRef, toValue } from 'vue';
import type { WorkspaceResource } from '~/core/workspace-tabs/types';
import {
    useWorkspaceResourceNavigationApi,
    type WorkspaceResourceDestination,
    type WorkspaceResourceNavigationResult,
} from '~/utils/workspaceResourceNavigation';

/**
 * Shared open actions for any resource that can be represented in the
 * workspace: chats, documents, and registered pane apps.
 */
export function useWorkspaceResourceActions(
    resource: MaybeRef<WorkspaceResource | null>
) {
    const navigation = useWorkspaceResourceNavigationApi();

    const canOpenInNewTab = computed(
        () =>
            !!toValue(resource) &&
            (navigation.value?.canOpenInNewTab() ?? false)
    );
    const canOpenInNewPane = computed(
        () =>
            !!toValue(resource) &&
            (navigation.value?.canOpenInNewPane() ?? false)
    );

    async function open(
        destination: WorkspaceResourceDestination
    ): Promise<WorkspaceResourceNavigationResult> {
        const target = toValue(resource);
        const api = navigation.value;
        if (!target || !api) return { status: 'failed' };
        if (destination === 'new-tab' && !api.canOpenInNewTab()) return { status: 'failed' };
        if (destination === 'new-pane' && !api.canOpenInNewPane()) return { status: 'failed' };
        return api.openResource(target, destination);
    }

    const lookup = hasInjectionContext() ? inject(resourceStatusKey, null) : null;
    const status = computed(() => {
        const target = toValue(resource);
        return target && lookup ? lookup(target) : 'idle';
    });
    const description = computed(() => status.value === 'open'
        ? 'Open in workspace' : workspaceTabStatusDescription(status.value));

    function openModified(event: MouseEvent | KeyboardEvent) {
        const newTab = event.metaKey || event.ctrlKey || ('button' in event && event.button === 1);
        if (!newTab || !canOpenInNewTab.value) return false;
        event.preventDefault();
        void open('new-tab');
        return true;
    }

    return {
        status, description, openModified,
        canOpenInNewTab,
        canOpenInNewPane,
        openInNewTab: () => open('new-tab'),
        openInNewPane: () => open('new-pane'),
    };
}
