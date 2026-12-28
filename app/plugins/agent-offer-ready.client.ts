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
            // A link can wait for the person to leave their draft. The original
            // offer still owns expiry, dismissal in other tabs and account changes.
            document.addEventListener('focusout', afterFocusChange);
            showWhenIdle();
        },
        hide() {
            stopWaiting();
            if (toastId) toast.remove(toastId);
            toastId = '';
        },
    });

    let deferred: ReturnType<typeof setTimeout> | undefined;
    function stopWaiting() {
        document.removeEventListener('focusout', afterFocusChange);
        clearTimeout(deferred);
    }
    function afterFocusChange() {
        clearTimeout(deferred);
        deferred = setTimeout(showWhenIdle, 250);
    }
    function showWhenIdle() {
        if (document.activeElement?.closest('input, textarea, [contenteditable="true"], [role="textbox"]')) return;
        stopWaiting();
        const id = `${TOAST_ID}-${++shown}`;
        toastId = id;
        toast.add({
            id,
            title: 'A computer is ready to link',
            color: 'neutral',
            duration: 0,
            'onUpdate:open': (open: boolean) => { if (!open && toastId === id) ready.done(); },
            actions: [{
                label: 'Link your device',
                // ready.done() closes it after the action has claimed this offer.
                closeOnClick: false,
                onClick: () => {
                    if (toastId !== id) return;
                    ready.done();
                    void openAgents();
                },
            }],
        });
    }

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
