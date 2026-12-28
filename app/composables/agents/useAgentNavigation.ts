import { computed, ref } from 'vue';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { agentChatOpening, agentSetup } from './agentOpening';
import { useAgentSession } from './useAgentSession';

export const AGENT_PANE = 'or3-agents';
const creating = ref(false);
const error = ref('');
/** The chat just asked for. Its pane puts the cursor in the message box, then clears this. */
const started = ref<string>();
let navigation = 0;

export function useAgentNavigation() {
    const session = useAgentSession();
    const connected = computed(() => {
        const { status, bindings, host } = session.state;
        return status === 'ready' && host?.userEnabled && !host.paused
            ? bindings.filter(b => b.status === 'connected') : [];
    });

    /** `typing` when the person pressed a button to open it, so the message box is what comes next. */
    async function openAgentThread(threadId: string, typing = false) {
        const epoch = session.scopeEpoch;
        const ticket = ++navigation;
        error.value = '';
        agentChatOpening.value = true;
        agentSetup.value = null;
        try {
            const { ensurePaletteHostContext } = await import('~/composables/search/useCommandPalette');
            const host = await ensurePaletteHostContext();
            if (epoch !== session.scopeEpoch || ticket !== navigation) return;
            const result = await host?.openPaneApp(AGENT_PANE, threadId, 'active');
            if (!result?.ok && epoch === session.scopeEpoch && ticket === navigation) {
                error.value = 'Couldn’t open this conversation. Try again.';
                await setActiveSidebarPage('sidebar-agents');
            }
            if (typing && result?.ok) started.value = threadId;
        } finally {
            if (ticket === navigation) agentChatOpening.value = false;
        }
    }

    async function newAgentThread(bindingId?: string) {
        if (creating.value) return;
        const id = bindingId ?? (connected.value.length === 1 ? connected.value[0]?.id : undefined);
        if (!id) return setActiveSidebarPage('sidebar-agents');
        const epoch = session.scopeEpoch;
        const ticket = ++navigation;
        const active = session.state.activeThreadId;
        creating.value = true;
        try {
            const result = await session.newSession(id);
            if (epoch !== session.scopeEpoch || ticket !== navigation || active !== session.state.activeThreadId) return;
            if (result.ok) {
                started.value = result.threadId;
                await openAgentThread(result.threadId);
            } else {
                error.value = result.error;
                await setActiveSidebarPage('sidebar-agents');
            }
        } finally {
            creating.value = false;
        }
    }

    /** Choosing an agent in a list goes back to its latest chat, or starts one. */
    const openAgent = (bindingId: string, recentThreadId?: string) =>
        recentThreadId ? openAgentThread(recentThreadId) : newAgentThread(bindingId);

    return { connected, creating, error, started, newAgentThread, openAgentThread, openAgent };
}
