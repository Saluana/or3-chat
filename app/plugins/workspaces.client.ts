import { isFeatureEnabled } from '~/composables/useOr3Config';

export default defineNuxtPlugin(() => {
    const runtimeConfig = useRuntimeConfig();
    const cloud = runtimeConfig.public.ssrAuthEnabled;

    const backupEnabled = isFeatureEnabled('backup');

    if (!cloud && !backupEnabled) return;

    const pages = [
        ...(cloud ? [{
            id: 'manage',
            title: 'Manage Workspaces',
            icon: 'pixelarticons:edit',
            iconToken: 'dashboard.workspaces.manage' as const,
            description: 'Create, switch, and configure workspace settings.',
            component: async () =>
                await import('./workspaces/WorkspaceManager.vue'),
        }] : []),
        ...(cloud && runtimeConfig.public.authProvider === 'basic-auth' && runtimeConfig.public.sync?.provider === 'sqlite' ? [{
            id: 'template-setup', title: 'Share as template', icon: 'i-lucide-share-2',
            description: 'Share this workspace as a template.',
            component: () => import('~/components/dashboard/templates/WorkspaceTemplateEditor.vue'),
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
});
