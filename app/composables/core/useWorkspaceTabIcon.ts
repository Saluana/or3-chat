import { useIcon } from '~/composables/useIcon';
import { workspaceTabFallbackIcon } from '~/core/workspace-tabs/display';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';

/** The icon workspace-files.client.ts registers for the Files pane. */
const FILES_PANE_ICON = 'i-lucide-files';

/** Resolve tab content icons reactively, preserving supplied plugin icons. */
export function useWorkspaceTabIcon() {
    const chatIcon = useIcon('shell.tab.chat');
    const documentIcon = useIcon('shell.tab.document');
    const appIcon = useIcon('shell.tab.app');
    const filesIcon = useIcon('sidebar.page.files');

    return (tab: WorkspaceTab, suppliedIcon?: string): string => {
        // Files registers its concrete icon; let the active theme replace it.
        if (tab.resource.kind === 'app' && tab.resource.appId === 'or3-files'
            && (!suppliedIcon || suppliedIcon === FILES_PANE_ICON)) {
            return filesIcon.value;
        }
        return suppliedIcon || workspaceTabFallbackIcon(tab, {
            chat: chatIcon.value,
            document: documentIcon.value,
            app: appIcon.value,
        });
    };
}
