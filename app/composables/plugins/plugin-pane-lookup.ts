import { usePaneApps } from '~/composables/core/usePaneApps';

/** Track only panes accessible to the current workspace member. */
export function usePluginPaneLookup() {
    const { listPaneApps } = usePaneApps();
    return (pluginId: string) => listPaneApps.value.find(app => app.pluginId === pluginId);
}
