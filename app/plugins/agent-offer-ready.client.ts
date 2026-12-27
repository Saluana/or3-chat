/**
 * "A computer is ready to link": one message for a signed-in person whose browser isn't linked, even
 * while Agents is still off here. Its button turns Agents on, opens the Agents page and starts linking there.
 * Its name puts it after `agent-linked-device`: the agent session must not be made before that runs.
 */
import { nextTick, watch } from 'vue';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { createLinkReady } from '~/composables/agents/linkReady';
import { useLinkedConnection } from '~/composables/agents/linkedTransport';
import { refreshAgentPolicy, useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { readLinkOffer } from '~/utils/agents-link-offer';
import { getGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';

const TOAST_ID = 'agents-link-ready';

/** Looks for up to five seconds. */
async function arrives(there: () => unknown) {
    for (let tries = 0; tries < 100 && !there(); tries++) await new Promise(resolve => setTimeout(resolve, 50));
}

export default defineNuxtPlugin(nuxtApp => {
    // A static build has no server to ask.
    if (useRuntimeConfig().public.ssrAuthEnabled !== true) return;
    const router = useRouter();
    const toast = useToast();
    const session = useSessionContext({ autoLoad: false });
    const access = useAgentAccess();
    const account = () => {
        const current = session.data.value?.session;
        return current?.authenticated ? current.user?.id : undefined;
    };
    let shown = 0;
    let toastId = '';

    async function openAgents() {
        try {
            await access.setUserEnabled(true);
            await nextTick();
            if (!getGlobalSidebarLayoutApi()) await router.push('/chat');
            const { getSidebarPage } = useSidebarPages();
            await arrives(() => getGlobalSidebarLayoutApi() && getSidebarPage('sidebar-agents'));
            await setActiveSidebarPage('sidebar-agents');
            getGlobalSidebarLayoutApi()?.expand();
            // They already said Link your device, so the next thing to see is the code.
            const device = useLinkedDevice();
            await device?.lookForOffer();
            device?.startLinking();
        } catch {
            toast.add({ title: 'Turn on Agents in Settings, under Experimental.', color: 'warning' });
        }
    }

    const ready = createLinkReady({
        async may() {
            // Not in the Mac app, on the agents' own computer, or where this browser can't link.
            if (agentClientKind() !== 'linked' || !account()) return false;
            // Not in the tab that just offered that computer.
            const offered = readLinkOffer();
            if (router.currentRoute.value.path === '/agents/link' || (offered && typeof offered !== 'string')) return false;
            if (!access.instanceEnabled.value) await refreshAgentPolicy();
            if (!access.instanceEnabled.value) return false;
            const connection = useLinkedConnection();
            // Inside the Mac app the agents are right here, and without a relay nothing can be linked.
            return !!connection && !connection.thisMac && !access.noRelay.value && !await connection.saved();
        },
        read: () => $fetch('/api/agents/link-offers', { cache: 'no-store' }),
        show() {
            toastId = `${TOAST_ID}-${++shown}`;
            toast.add({
                id: toastId,
                title: 'A computer is ready to link',
                color: 'neutral',
                duration: 0,
                'onUpdate:open': (open: boolean) => { if (!open) ready.done(); },
                actions: [{
                    label: 'Link your device',
                    onClick: () => {
                        ready.done();
                        void openAgents();
                    },
                }],
            });
        },
        hide: () => toast.remove(toastId),
    });

    nuxtApp.hook('app:mounted', () => {
        const stop = watch(account, id => {
            ready.reset();
            if (id) ready.wake();
        }, { immediate: true });
        const back = () => { if (document.visibilityState === 'visible') ready.wake(); else ready.rest(); };
        const stored = () => ready.sync();
        document.addEventListener('visibilitychange', back);
        window.addEventListener('focus', back);
        window.addEventListener('storage', stored);
        const dispose = () => {
            stop();
            ready.reset();
            document.removeEventListener('visibilitychange', back);
            window.removeEventListener('focus', back);
            window.removeEventListener('storage', stored);
        };
        nuxtApp.vueApp.onUnmount(dispose);
        if (import.meta.hot) import.meta.hot.dispose(dispose);
    });
});
