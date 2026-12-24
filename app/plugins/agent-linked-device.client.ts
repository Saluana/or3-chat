/**
 * Lets this browser be a device linked to the computer running the agents. Nothing is downloaded until
 * it is used. Its name puts it before `agent-navigation`, which picks the way to reach agents.
 */
import { agentClientKind } from '~/composables/agents/agentTransport';
import { lazyLinkedSupport } from '~/composables/agents/linked/lazySupport';
import { setLinkedSupport } from '~/composables/agents/linkedTransport';

export default defineNuxtPlugin(() => {
    // The Mac app's window and the local development page are the computer itself, and development
    // stand-ins bring their own support. Each already counts as a way to reach agents.
    if (agentClientKind() !== 'none' || !window.isSecureContext || typeof indexedDB === 'undefined') return;
    const config = useRuntimeConfig().public;
    // The computer is found through the OR3 server, which a static build doesn't have.
    if (config.ssrAuthEnabled !== true) return;
    const relayUrl = (config as { agentRelayUrl?: string }).agentRelayUrl || undefined;
    const register = (id: string, kind: 'host' | 'device', signal: AbortSignal) => $fetch('/api/agents/relay/ids', {
        method: 'POST', headers: { 'x-or3-agents-intent': 'link' }, body: { id, kind }, signal,
    });
    setLinkedSupport(lazyLinkedSupport({
        relayUrl,
        // Our own relay lets in only the IDs OR3 knows. The public ones ask for nothing.
        beforeConnect: relayUrl
            ? ({ host, device }, signal) => Promise.all([register(host, 'host', signal), register(device, 'device', signal)])
            : undefined,
        readOffers: () => $fetch('/api/agents/link-offers', { cache: 'no-store' }),
    }));
});
