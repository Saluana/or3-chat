import { useSessionContext } from '~/composables/auth/useSessionContext';
import { isFeatureEnabled } from '~/composables/useOr3Config';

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
    }
});
