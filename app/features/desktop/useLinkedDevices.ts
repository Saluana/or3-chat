/**
 * Linking and linked devices, as the computer running the agents sees them. The connector decides
 * everything, so each change waits for its answer and then shows what it says.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useAgentSession, type AgentActionResult } from '~/composables/agents/useAgentSession';
import type { AgentRequestMethod } from '~/composables/agents/agentTransport';
import { connectorApi } from '~~/shared/agents/connector-api';
import type { LinkStatus, LinkedDevice, LinkedDeviceChange } from '../../../packages/agent-link/src/contract';

export function useLinkedDevices() {
    const session = useAgentSession();
    const link = ref<LinkStatus>({ phase: 'off' });
    const devices = ref<LinkedDevice[]>([]);
    const loaded = ref(false);
    /** False when the server this computer uses has no relay, so no other device could be linked. */
    const available = ref(true);
    let reads = 0;

    async function read() {
        if (session.state.status !== 'ready') return;
        const ticket = ++reads;
        const [status, list] = await Promise.all([
            session.call<{ link: LinkStatus; available?: boolean }>('GET', connectorApi.link(), undefined, ''),
            session.call<{ devices: LinkedDevice[] }>('GET', connectorApi.devices(), undefined, ''),
        ]);
        if (ticket !== reads) return;
        if (status.ok) {
            link.value = status.value.link;
            available.value = status.value.available !== false;
        }
        if (list.ok) {
            devices.value = list.value.devices;
            loaded.value = true;
        }
    }

    async function send<T>(method: Exclude<AgentRequestMethod, 'GET'>, path: string, body: unknown, failure: string):
    Promise<AgentActionResult<{ value: T }>> {
        const result = await session.call<T>(method, path, body, failure);
        await read();
        return result;
    }

    const stop = session.onHostNews(what => {
        if (what === 'link' || what === 'devices') void read();
    });
    watch(() => session.state.status, () => void read(), { immediate: true });
    onBeforeUnmount(stop);

    return {
        link,
        devices,
        loaded,
        available,
        start: () => send<{ link: LinkStatus }>('POST', connectorApi.link(), {}, 'Couldn’t start linking. Try again.'),
        cancel: () => send('DELETE', connectorApi.link(), undefined, 'Couldn’t cancel. Try again.'),
        change: (deviceId: string, change: LinkedDeviceChange) =>
            send('PATCH', connectorApi.device(deviceId), change, 'Couldn’t change that. Try again.'),
        allowAgain: (deviceId: string) => send('POST', connectorApi.allowDeviceAgain(deviceId), {}, 'Couldn’t allow it. Try again.'),
        remove: (deviceId: string) => send('DELETE', connectorApi.device(deviceId), undefined,
            'This device may still have access. Try again.'),
        stopAll: () => send('POST', connectorApi.stopAllRemote(), {}, 'Devices may still have access. Try again.'),
    };
}
