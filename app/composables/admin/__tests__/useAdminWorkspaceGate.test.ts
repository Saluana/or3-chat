import { expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { useAdminWorkspaceGate } from '../useAdminWorkspaceGate';

const selectedWorkspaceId = ref<string | null>('first');
const session = ref({ kind: 'super_admin' });
vi.mock('~/composables/admin/useAdminData', () => ({
    useAdminSession: () => ({ data: session }),
}));
vi.mock('~/composables/admin/useAdminWorkspaceContext', () => ({
    useAdminWorkspaceContext: () => ({
        selectedWorkspaceId,
        selectWorkspace: ({ id }: { id: string }) => { selectedWorkspaceId.value = id; },
    }),
}));

it('refreshes only for a new selection and prompts a super admin again after clearing', async () => {
    const scope = effectScope();
    const refresh = vi.fn();
    try {
        const gate = scope.run(() => useAdminWorkspaceGate(refresh))!;
        expect(gate.showWorkspaceSelector.value).toBe(false);
        expect(refresh).not.toHaveBeenCalled();
        gate.onWorkspaceSelected({ id: 'next', name: 'Next', memberCount: 1, ownerEmail: 'user@example.com' });
        await nextTick();
        expect(refresh).toHaveBeenCalledWith(selectedWorkspaceId);
        selectedWorkspaceId.value = null;
        await nextTick();
        expect(gate.showWorkspaceSelector.value).toBe(true);
        session.value = { kind: 'workspace_admin' };
        await nextTick();
        expect(gate.showWorkspaceSelector.value).toBe(false);
        expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
        scope.stop();
    }
});
