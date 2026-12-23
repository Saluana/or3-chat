import { computed, ref } from 'vue';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useAgentSession } from './useAgentSession';

export const AGENT_PANE = 'or3-agents';
const creating = ref(false);
const error = ref('');

export function useAgentNavigation() {
    const session = useAgentSession();
    const connected = computed(() => {
        const { status, bindings, host } = session.state;
        return status === 'ready' && host?.userEnabled && !host.paused
            ? bindings.filter(b => b.status === 'connected') : [];
    });

    async function openAgentThread(threadId: string) {
        error.value = '';
        const { ensurePaletteHostContext } = await import('~/composables/search/useCommandPalette');
        const host = await ensurePaletteHostContext();
        const result = await host?.openPaneApp(AGENT_PANE, threadId, 'active');
        if (!result?.ok) {
            error.value = 'Couldn’t open this conversation. Try again.';
            await setActiveSidebarPage('sidebar-agents');
        }
    }

    async function newAgentThread(bindingId?: string) {
        if (creating.value) return;
        const id = bindingId ?? (connected.value.length === 1 ? connected.value[0]?.id : undefined);
        if (!id) return setActiveSidebarPage('sidebar-agents');
        creating.value = true;
        try {
            const result = await session.newSession(id);
            if (result.ok) await openAgentThread(result.threadId);
            else {
                error.value = result.error;
                await setActiveSidebarPage('sidebar-agents');
            }
        } finally {
            creating.value = false;
        }
    }

    return { connected, creating, error, newAgentThread, openAgentThread };
}
