import { useSessionContext } from '~/composables/auth/useSessionContext';
import { isFeatureEnabled } from '~/composables/useOr3Config';
import { TEMPLATE_READY_KEY } from '~/utils/template-ready';
import { useShopRecommendations } from '~/components/shop/shop-ui';
import { deferBootTask } from '~/utils/boot-session';

export default defineNuxtPlugin(() => {
    const runtimeConfig = useRuntimeConfig();
    const cloud = runtimeConfig.public.ssrAuthEnabled;

    const backupEnabled = isFeatureEnabled('backup');

    if (!cloud && !backupEnabled) return;

    const pages = [
        ...(cloud ? [{
            id: 'manage', order: 198,
            title: 'Manage Workspaces',
            icon: 'pixelarticons:edit',
            iconToken: 'dashboard.workspaces.manage' as const,
            description: 'Create, switch, and configure workspace settings.',
            component: async () =>
                await import('./workspaces/WorkspaceManager.vue'),
        }] : []),
        // Only include backup page if backup feature is enabled
        ...(backupEnabled
            ? [
                  {
                      id: 'backup',
                      title: 'Backup & Restore',
                      icon: 'pixelarticons:upload',
                      iconToken: 'dashboard.workspaces.backup' as const,
                      description: 'Export and import full workspace backups.',
                      component: async () =>
                          await import('~/components/dashboard/workspace/WorkspaceBackupApp.vue'),
                  },
              ]
            : []),
        // Recovery for changes that could not sync; only meaningful with Cloud sync.
        ...(cloud && (runtimeConfig.public.sync as { enabled?: boolean } | undefined)?.enabled
            ? [
                  {
                      id: 'sync',
                      title: 'Sync status',
                      icon: 'pixelarticons:sync',
                      description: 'Review and retry changes that didn’t sync.',
                      component: async () =>
                          await import('~/components/dashboard/workspace/WorkspaceSyncStatus.vue'),
                  },
              ]
            : []),
    ];

    registerDashboardPlugin({
        id: 'workspaces',
        icon: 'pixelarticons:users',
        iconToken: 'dashboard.workspaces',
        label: 'Workspaces',
        description: 'Manage and back up',
        order: 140,
        access: { authRequired: cloud },
        pages,
    });
    if (cloud) {
        const session = useSessionContext({ autoLoad: false });
        watch(() => session.data.value?.session?.role, role => {
            if (role === 'owner') registerDashboardPluginPage('workspaces', {
                id: 'chat-home', order: 198.6, title: 'Chat start screen', icon: 'i-lucide-layout-template',
                description: 'Customize what members see when starting a chat.',
                component: () => import('~/components/dashboard/workspace/WorkspaceChatHomeSettings.vue'),
            });
            else unregisterDashboardPluginPage('workspaces', 'chat-home');
            if (role === 'owner') registerDashboardPluginPage('workspaces', {
                id: 'available-models', order: 198.5, title: 'Available models', icon: 'i-lucide-cpu',
                description: 'Choose the chat models for this workspace.',
                component: () => import('~/components/dashboard/workspace/WorkspaceModelsPage.vue'),
            });
            else unregisterDashboardPluginPage('workspaces', 'available-models');
        }, { immediate: true });
        watch(() => session.data.value?.workspaceTemplatesEnabled, enabled => {
            if (enabled) registerDashboardPluginPage('workspaces', {
                id: 'template-setup', order: 199, title: 'Share as template', icon: 'i-lucide-share-2',
                description: 'Share this workspace as a template.',
                component: () => import('~/components/dashboard/templates/WorkspaceTemplateEditor.vue'),
            });
            else unregisterDashboardPluginPage('workspaces', 'template-setup');
        }, { immediate: true });
        registerRecommendedPlugins();
    }
});

/** Workspaces made from a template list its plugins, and say once what is left to choose. */
function registerRecommendedPlugins() {
    const app = useNuxtApp();
    const { accessKey, workspaceId, current, settingUp, load } = useShopRecommendations();
    const route = useRoute();
    const router = useRouter();
    const toast = useToast();
    const navigation = useDashboardNavigation();
    const templateReadyRevision = useState('workspace-template-ready-revision', () => 0);
    const pageId = 'recommended-plugins';
    const open = () => router.push({ path: route.path, query: { ...route.query, dashboard: 'workspaces', page: pageId } });

    // Recommendations are fetched once the first paint is done.
    app.hook('app:mounted', () => void deferBootTask(app, 'recommended plugins', () => {
        const onTemplatePage = computed(() => route.path.startsWith('/s/'));
        let registered = false;
        const stopDiscovery = watch([accessKey, onTemplatePage], ([access, onTemplate], previous) => {
            if (access !== previous[0]) {
                unregisterDashboardPluginPage('workspaces', pageId);
                registered = false;
            }
            if (access && !onTemplate) void load();
        }, { immediate: true });

        const retryOnFocus = () => {
            if (current.value?.failed && !onTemplatePage.value) void load();
        };
        window.addEventListener('focus', retryOnFocus);

        const recommendations = computed(() => !current.value?.loading && !current.value?.failed ? current.value?.result : undefined);
        const stopRegistration = watch([recommendations, settingUp, templateReadyRevision], ([result, pending]) => {
            const workspace = workspaceId.value;
            if (!workspace || !result || onTemplatePage.value) return;
            if (result.items.length && !registered) {
                registerDashboardPluginPage('workspaces', {
                    id: pageId, order: 198.2, title: 'Recommended plugins', icon: 'i-lucide-blocks',
                    description: 'Plugins that go with this workspace’s template.',
                    component: () => import('~/components/dashboard/workspace/WorkspaceRecommendedPlugins.vue'),
                });
                registered = true;
            }
            // A link to the page may have been followed before the page existed.
            if (registered && route.query.dashboard === 'workspaces' && route.query.page === pageId && navigation.state.error)
                void navigation.openPage('workspaces', pageId);
            if (pending || sessionStorage.getItem(TEMPLATE_READY_KEY) !== workspace) return;
            sessionStorage.removeItem(TEMPLATE_READY_KEY);
            const required = result.items.some(({ optional, plugin }) => !optional && plugin.action !== 'open');
            const left = result.items.filter(({ plugin }) =>
                plugin.action === 'get-free' || plugin.action === 'add-to-library' || plugin.action === 'turn-on' || plugin.action === 'finish-setup',
            ).length;
            toast.add({
                title: 'Your workspace is ready',
                description: required ? 'Some required plugins still need attention.'
                    : left === 1 ? 'There is one more plugin you can add or set up.'
                    : left > 1 ? `There are ${left} more plugins you can add or set up.` : undefined,
                icon: 'i-lucide-circle-check',
                duration: 15_000,
                actions: required || left ? [{ label: 'See recommended plugins', color: 'neutral', variant: 'outline', onClick: () => { void open(); } }] : undefined,
            });
        }, { immediate: true });

        app.vueApp.onUnmount(() => {
            stopDiscovery();
            stopRegistration();
            window.removeEventListener('focus', retryOnFocus);
        });
    }));
}
