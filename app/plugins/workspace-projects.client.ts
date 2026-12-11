import { registerSidebarPage } from '~/composables/sidebar/registerSidebarPage';
import { useProjectSidebar } from '~/composables/sidebar/useProjectSidebar';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { watch } from 'vue';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { useHooks } from '~/core/hooks/useHooks';

export default defineNuxtPlugin(() => {
    let memoryCapture: ReturnType<typeof import('~/utils/projects/automatic-memory').createAutomaticMemoryCapture> | null = null;
    let memoryCaptureDisposed = false;
    const stopMemory = useHooks().on('ai.chat.stream:action:complete', (event) => {
        if (memoryCapture) {
            memoryCapture.notify(event);
            return;
        }
        void import('~/utils/projects/automatic-memory').then(({ createAutomaticMemoryCapture }) => {
            if (memoryCaptureDisposed) return;
            memoryCapture ??= createAutomaticMemoryCapture();
            memoryCapture.notify(event);
        });
    });
    const cloud = useRuntimeConfig().public.ssrAuthEnabled;
    const data = useLocalWorkspaceSession();
    const { projectId } = useProjectSidebar();
    const stopWorkspace = subscribeActiveWorkspaceDb(() => {
        projectId.value = '';
        memoryCapture?.dispose();
    });
    let dispose: (() => void) | undefined;
    const stop = watch(
        () => !cloud || data.value?.workspaceItemCapability === 'v1',
        (enabled) => {
            dispose?.();
            dispose = undefined;
            if (!enabled) {
                projectId.value = '';
                return;
            }
            dispose = registerSidebarPage({
                id: 'sidebar-projects-home',
                label: 'Projects',
                icon: 'i-lucide-folders',
                order: 30,
                component: () =>
                    import('~/components/sidebar/SidebarProjectsPage.vue'),
                usesDefaultHeader: true,
                keepAlive: true,
            });
        },
        { immediate: true },
    );
    if (import.meta.hot)
        import.meta.hot.dispose(() => {
            memoryCaptureDisposed = true;
            stop();
            stopMemory();
            memoryCapture?.dispose();
            stopWorkspace();
            dispose?.();
        });
});
