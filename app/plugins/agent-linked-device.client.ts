import { isRemoteAccess } from '~/utils/remote-access';
/**
 * Lets this browser be a device linked to the computer running the agents. Nothing is downloaded until
 * it is used. Its name puts it before `agent-navigation`, which picks the way to reach agents.
 */
import { findThisMac } from '../../packages/agent-link/src/providers/this-mac/device';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { lazyLinkedSupport } from '~/composables/agents/linked/lazySupport';
import { setLinkedSupport } from '~/composables/agents/linkedTransport';
import { agentRelayUrl } from '~/composables/agents/useAgentAccess';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';

export default defineNuxtPlugin(() => {
    if (isRemoteAccess()) return;
    // The Mac app's window and the local development page are the computer itself, and development
    // stand-ins bring their own support. Each already counts as a way to reach agents.
    if (agentClientKind() !== 'none' || !window.isSecureContext || typeof indexedDB === 'undefined') return;
    // The computer is found through the OR3 server, which a static build doesn't have.
    if (useRuntimeConfig().public.ssrAuthEnabled !== true) return;
    const thisMac = findThisMac(window);
    // Agents aren't open to this window yet, so the app shows them itself. See `agent-navigation`.
    if (thisMac && !thisMac.openPipe) return;
    const register = (id: string, kind: 'host' | 'device', signal: AbortSignal) => $fetch('/api/agents/relay/ids', {
        method: 'POST', headers: { 'x-or3-agents-intent': 'link' }, body: { id, kind }, signal,
    });
    setLinkedSupport(lazyLinkedSupport({
        thisMac,
        account: () => getLocalWorkspaceSession()?.user?.id,
        relayUrl: agentRelayUrl,
        // The relay lets in only the IDs OR3 knows.
        beforeConnect: ({ host, device }, signal) =>
            Promise.all([register(host, 'host', signal), register(device, 'device', signal)]),
        readOffers: () => $fetch('/api/agents/link-offers', { cache: 'no-store', timeout: 8000, retry: 0 }),
    }));
});
