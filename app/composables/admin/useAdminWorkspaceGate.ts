import { ref, watch, type Ref } from 'vue';
import { useAdminSession } from '~/composables/admin/useAdminData';
import { useAdminWorkspaceContext } from '~/composables/admin/useAdminWorkspaceContext';

/** @deprecated The Plugins page derives workspace scope from the session and route. */
export function useAdminWorkspaceGate(
    refreshWorkspace?: (workspaceId: Ref<string | null>) => void | Promise<void>
) {
    const { selectWorkspace, selectedWorkspaceId } = useAdminWorkspaceContext();
    const { data: session } = useAdminSession();
    const showWorkspaceSelector = ref(false);

    watch([selectedWorkspaceId, () => session.value?.kind], ([id, kind], [previousId]) => {
        showWorkspaceSelector.value = kind === 'super_admin' && !id;
        if (id && previousId !== undefined && id !== previousId) {
            void refreshWorkspace?.(selectedWorkspaceId);
        }
    }, { immediate: true });

    return { selectedWorkspaceId, showWorkspaceSelector, onWorkspaceSelected: selectWorkspace };
}
