import { registerSidebarPage } from '~/composables/sidebar/registerSidebarPage';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { LIBRARY_PAGE_ID, LIBRARY_PANE_ID } from '~/composables/sidebar/useRailLayout';

/** Installed plugins live in this sidebar page until the user pins them to the rail. */
export default defineNuxtPlugin(() => {
    const dispose = registerSidebarPage({
        id: LIBRARY_PAGE_ID,
        label: 'Plugins',
        description: 'Browse, open and pin installed plugins',
        icon: 'i-lucide-blocks',
        order: 40,
        component: () => import('~/components/sidebar/SidebarPluginLibrary.vue'),
        usesDefaultHeader: false,
    });
    const pane = usePaneApps().registerPaneApp({
        id: LIBRARY_PANE_ID, label: 'Plugins', icon: 'i-lucide-box',
        component: () => import('~/components/plugins/PluginLibraryPane.vue'),
    });
    if (import.meta.hot) import.meta.hot.dispose(() => { dispose(); pane.dispose(); });
});
