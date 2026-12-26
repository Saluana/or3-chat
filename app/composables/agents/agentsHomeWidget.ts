/**
 * The Agents widget on Home, seen from startup: whether this person has any use for it, and how much
 * room to keep. Its screen is downloaded only where it is shown.
 */
import { computed, defineAsyncComponent, watch } from 'vue';
import { registerTrustedChatHomeWidget } from '~/composables/plugins/useChatHomeWidgets';
import { AGENTS_WIDGET, SHOWN_COOKIE, SINGLE_AGENT_WIDGET } from '~~/shared/agents/home-widget';
import { useAgentAccess } from './useAgentAccess';
import { agentScope } from './useAgentSession';

/** For one account and workspace, how many agents Home last showed here. A number and nothing about them. */
const ROOM_KEY = 'or3:agents:home-room';
/** Zero when this browser hasn't shown the widget to them. */
export function savedRoom(): number {
    try {
        const [scope, count] = JSON.parse(localStorage.getItem(ROOM_KEY) ?? '[]') as [string?, number?];
        return scope === agentScope() && Number.isInteger(count) ? Math.min(Math.max(count!, 0), 24) : 0;
    } catch {
        return 0;
    }
}
export function saveRoom(count: number) {
    try {
        if (count) localStorage.setItem(ROOM_KEY, JSON.stringify([agentScope(), count]));
        else localStorage.removeItem(ROOM_KEY);
        document.cookie = `${SHOWN_COOKIE}=1; path=/; samesite=lax; max-age=${count ? 31_536_000 : 0}`;
    } catch { /* The list then settles a moment later next time. */ }
}

export function registerAgentsHomeWidget(): () => void {
    const { visible, undecided, trustedClient, clientKind } = useAgentAccess();
    const on = computed(() => visible.value && (trustedClient || clientKind === 'linked'));
    const stop = watch([on, undecided], ([shown, waiting]) => { if (!shown && !waiting) saveRoom(0); }, { immediate: true });
    // Keep the space during startup only for someone who had it here last time.
    const available = () => on.value || (undecided.value && savedRoom() > 0);
    const remove = registerTrustedChatHomeWidget({
        pluginId: AGENTS_WIDGET.pluginId,
        pluginName: 'OR3',
        definition: {
            id: AGENTS_WIDGET.id, label: 'Agents', icon: 'lucide:bot', preferredColumns: 2,
            // Home is already on the screen, so nothing else waits for this.
            component: defineAsyncComponent({ loader: () => import('~/components/chat/home/AgentsHomeWidget.vue'), suspensible: false }),
        },
        available,
    });
    const removeSingle = registerTrustedChatHomeWidget({
        pluginId: SINGLE_AGENT_WIDGET.pluginId,
        pluginName: 'OR3',
        definition: {
            id: SINGLE_AGENT_WIDGET.id, label: 'Single agent', icon: 'lucide:bird', preferredColumns: 1,
            component: defineAsyncComponent({ loader: () => import('~/components/chat/home/SingleAgentHomeWidget.vue'), suspensible: false }),
        },
        available,
    });
    return () => {
        stop();
        remove();
        removeSingle();
    };
}
