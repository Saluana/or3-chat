import { computed, onScopeDispose, useId } from 'vue';
import { useState } from '#imports';

/** Keep the lazily mounted sidebar action popovers mutually exclusive. */
export function useSidebarActionMenu() {
    const activeMenu = useState<string | null>('sidebar-active-action-menu', () => null);
    const id = useId();
    const close = () => {
        if (activeMenu.value === id) activeMenu.value = null;
    };
    onScopeDispose(close);
    return computed({
        get: () => activeMenu.value === id,
        set(open: boolean) {
            if (open) activeMenu.value = id;
            else close();
        },
    });
}
