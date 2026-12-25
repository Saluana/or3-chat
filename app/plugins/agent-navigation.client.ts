import { nextTick, watch } from 'vue';
import { findThisMac } from '../../packages/agent-link/src/providers/this-mac/device';
import { registerSidebarPage } from '~/composables/sidebar/registerSidebarPage';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { AGENT_PANE, useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useCloudOffered } from '~/composables/agents/cloud/useCloudAgents';

// Consume the fragment before Vue Router treats it as a scroll selector.
function takeLaunch() {
    if (!import.meta.dev || location.origin !== 'http://127.0.0.1:3000') return null;
    const launch = new URLSearchParams(location.hash.slice(1)).get('or3-agent');
    if (launch) history.replaceState(history.state, '', location.pathname + location.search);
    return launch;
}
const launch = takeLaunch();

const page = { id: 'sidebar-agents', label: 'Agents', icon: 'i-lucide-bot', order: 31 };

export default defineNuxtPlugin(() => {
    const { visible, trustedClient, clientKind, instanceEnabled, userEnabled, setUserEnabled } = useAgentAccess();
    // The Mac app always has its own agents, also where this server doesn't offer them.
    const mac = findThisMac(window);
    const cloud = useCloudOffered();
    const stop = watch(() => trustedClient || visible.value || (cloud.value && 'cloud'), (enabled, _, cleanup) => {
        if (!enabled || (mac && clientKind === 'none')) {
            if (mac) cleanup(registerSidebarPage({
                ...page, component: { render: () => null },
                async canActivate(): Promise<'handled'> {
                    // This page may use them too, so asking for Agents is all it takes.
                    if (mac.openPipe && clientKind === 'linked' && instanceEnabled.value && !userEnabled.value) {
                        await setUserEnabled(true);
                        await nextTick();
                        if (visible.value) {
                            // This entry was just replaced by the page itself.
                            setTimeout(() => void setActiveSidebarPage(page.id));
                            return 'handled';
                        }
                    }
                    mac.showAgents();
                    return 'handled';
                },
            }));
            return;
        }
        cleanup(registerSidebarPage({
            ...page, component: () => import('~/components/sidebar/SidebarAgentsPage.vue'),
            usesDefaultHeader: true,
        }));
        if (enabled === 'cloud' || (!trustedClient && clientKind !== 'linked')) return;
        const pane = usePaneApps().registerPaneApp({
            id: AGENT_PANE, label: 'Agent chat', icon: 'i-lucide-bot',
            component: () => import('~/components/agents/AgentChatPane.vue'),
        });
        const session = useAgentSession();
        const links = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('or3-agent-links') : null;
        // A scope change clears private tab state. Only the matching saved
        // browser link can establish a new session in the selected workspace.
        cleanup(watch([visible, () => session.state.status], ([allowed, status]) => {
            if (allowed && (status === 'idle' || status === 'disabled')) void session.connect();
        }));
        const wake = () => {
            if (!visible.value) return;
            if (session.state.status === 'reconnecting' || session.state.status === 'unavailable') void session.connect();
        };
        links?.addEventListener('message', wake);
        window.addEventListener('online', wake);
        window.addEventListener('focus', wake);
        if (visible.value || launch) void session.connect(launch || undefined).then(ok => {
            if (launch && ok) links?.postMessage('linked');
        });
        // Opening a fresh launch link in this same browser tab can be
        // a fragment-only navigation. Bootstrap the new session once.
        const onLaunch = () => {
            if (location.hash.startsWith('#or3-agent=')) location.reload();
        };
        window.addEventListener('hashchange', onLaunch);
        // The Mac app asks for a chat: from a notification, or its own list of agents. Unanswered, it opens it itself.
        const onChat = (event: Event) => {
            const threadId = event instanceof CustomEvent && event.detail;
            if (typeof threadId !== 'string' || !visible.value || session.state.status !== 'ready') return;
            event.preventDefault();
            void useAgentNavigation().openAgentThread(threadId, true);
        };
        if (mac?.openPipe) window.addEventListener('or3-open-agent-chat', onChat);
        cleanup(() => {
            window.removeEventListener('hashchange', onLaunch);
            window.removeEventListener('or3-open-agent-chat', onChat);
            window.removeEventListener('online', wake);
            window.removeEventListener('focus', wake);
            links?.close();
            pane.dispose();
            session.disconnect();
        });
    }, { immediate: true });
    if (import.meta.hot) import.meta.hot.dispose(stop);
});
