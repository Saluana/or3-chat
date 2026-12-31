import { isRemoteAccess } from '~/utils/remote-access';
import { provideAgentShortcuts } from '~/composables/search/agentShortcuts';
import { agentNames } from '~~/shared/agents/names';
import { nextTick, watch } from 'vue';
import { useOverlay } from '@nuxt/ui/composables/useOverlay';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { findThisMac } from '../../packages/agent-link/src/providers/this-mac/device';
import { registerSidebarPage } from '~/composables/sidebar/registerSidebarPage';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { refreshAgentPolicy, useAgentAccess } from '~/composables/agents/useAgentAccess';
import { revealAgentSetup } from '~/composables/agents/openAgentLink';
import { createMacChatPreparer } from '~/composables/agents/linked/prepareMacChat';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { useLinkedConnection } from '~/composables/agents/linkedTransport';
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
    if (isRemoteAccess()) return;
    const {
        visible, trustedClient, clientKind, isStaticBuild, instanceEnabled, instanceOff, undecided, userEnabled, setUserEnabled,
    } = useAgentAccess();
    // The Mac app always has its own agents, also where this server doesn't offer them.
    const mac = findThisMac(window);
    const cloud = useCloudOffered();
    // The Mac app's window, where this same computer's agents can be used in the page.
    const macWindow = !!mac?.openPipe && clientKind === 'linked';
    const isLinked = async () => !!await useLinkedConnection()?.saved();
    const toast = macWindow ? useToast() : undefined;
    const chatError = (description: string) => {
        toast?.add({ title: 'Chat not opened', description, color: 'error' });
    };
    let onPrepare: ((event: Event) => void) | undefined;
    if (macWindow) {
        const overlay = mac?.managedLocal ? useOverlay() : undefined;
        const prepare = createMacChatPreparer({
            auth: isStaticBuild ? undefined : useSessionContext({ autoLoad: false }),
            session: useAgentSession(), visible, undecided, instanceOff, userEnabled, setUserEnabled,
            managedLocal: mac?.managedLocal,
            async confirmEnable() {
                if (!overlay) return false;
                const { default: prompt } = await import('~/components/agents/EnableWorkspaceAgents.vue');
                const dialog = overlay.create(prompt, { destroyOnClose: true });
                return (await dialog.open().result) === true;
            },
            refreshPolicy: refreshAgentPolicy, connection: useLinkedConnection, device: useLinkedDevice,
            say: chatError, revealUnlock: revealAgentSetup,
        });
        // Heard even while Agents is off, because this is how the app asks for it.
        onPrepare = event => {
            if (!(event instanceof CustomEvent)) return;
            if (typeof event.detail?.respond === 'function') event.detail.respond(prepare());
        };
        window.addEventListener('or3-prepare-agent-chat', onPrepare);
    }
    const stop = watch(() => trustedClient || visible.value || (cloud.value && 'cloud'), (enabled, _, cleanup) => {
        if (!enabled || (!cloud.value && mac && clientKind === 'none')) {
            if (mac) cleanup(registerSidebarPage({
                ...page, component: { render: () => null },
                async canActivate(): Promise<'handled'> {
                    // This page may already use them, so asking for Agents is all it takes.
                    if (macWindow && !mac.managedLocal && instanceEnabled.value && !userEnabled.value && await isLinked()) {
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
            // With nothing linked yet, the app's own list of found agents is the place to start.
            ...(macWindow && {
                async canActivate(): Promise<true | 'handled'> {
                    if (cloud.value || await isLinked()) return true;
                    mac!.showAgents();
                    return 'handled';
                },
            }),
        }));
        if (enabled === 'cloud' || (!trustedClient && clientKind !== 'linked')) return;
        const pane = usePaneApps().registerPaneApp({
            id: AGENT_PANE, label: 'Agent chat', icon: 'i-lucide-bot',
            component: () => import('~/components/agents/AgentChatPane.vue'),
        });
        const session = useAgentSession();
        cleanup(provideAgentShortcuts(AGENT_PANE, () => {
            const { readingLocked, bindings, threads } = session.state;
            if (!visible.value || readingLocked) return [];
            const names = agentNames(bindings);
            const agents = new Map(bindings.map((binding, i) => [binding.id, names[i]]));
            return threads.flatMap(thread => {
                const agent = agents.get(thread.bindingId);
                if (!agent || thread.archived || !session.showInHistory(thread)) return [];
                return [{ id: thread.id, title: thread.title, agent, updatedAt: thread.updatedAt }];
            });
        }));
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
        const ready = () => visible.value && session.state.status === 'ready';
        // Canceling the event tells the Mac app this page accepted the chat.
        const onChat = async (event: Event) => {
            const threadId: unknown = event instanceof CustomEvent && event.detail;
            if (typeof threadId !== 'string' || !threadId.trim() || !ready()) return;
            event.preventDefault();
            const epoch = session.scopeEpoch;
            const known = () => session.state.threads.some(t => t.id === threadId)
                || session.state.pastThreads.some(t => t.id === threadId);
            // A chat just created on this Mac may not have reached this page yet.
            if (!known()) {
                const refreshed = await session.refresh().catch(() => false);
                if (epoch !== session.scopeEpoch) return;
                if (!refreshed || !ready() || !known()) {
                    chatError('Couldn’t load this chat. Choose Open chat to try again.');
                    return;
                }
            }
            await useAgentNavigation().openAgentThread(threadId, true);
        };
        if (macWindow) window.addEventListener('or3-open-agent-chat', onChat);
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
    if (import.meta.hot) import.meta.hot.dispose(() => {
        stop();
        if (onPrepare) window.removeEventListener('or3-prepare-agent-chat', onPrepare);
    });
});
