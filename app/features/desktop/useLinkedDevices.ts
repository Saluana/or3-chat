/**
 * Linking and linked devices, as the computer running the agents sees them. The connector decides
 * everything, so each change waits for its answer and then shows what it says.
 */
import { onScopeDispose, ref, watch } from 'vue';
import { useAgentSession, type AgentActionResult } from '~/composables/agents/useAgentSession';
import type { AgentRequestMethod } from '~/composables/agents/agentTransport';
import { connectorApi } from '~~/shared/agents/connector-api';
import { UNLOCK_MINUTES, type LinkStatus, type LinkedDevice, type LinkedDeviceChange } from '../../../packages/agent-link/src/contract';

const fresh = () => ({
    link: ref<LinkStatus>({ phase: 'off' }),
    devices: ref<LinkedDevice[]>([]),
    loaded: ref(false),
    /** False when the server this computer uses has no relay, so no other device could be linked. */
    available: ref(true),
    reads: 0,
    changing: 0,
    queue: Promise.resolve() as Promise<unknown>,
});
/** Kept with the session, so each screen opens with what the last one knew. */
const known = new WeakMap<ReturnType<typeof useAgentSession>, ReturnType<typeof fresh>>();

export function useLinkedDevices() {
    const session = useAgentSession();
    const shared = known.get(session) ?? fresh();
    known.set(session, shared);
    const { link, devices, loaded, available } = shared;

    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function read(retried = false) {
        clearTimeout(retry);
        if (session.state.status !== 'ready') return;
        const ticket = ++shared.reads;
        const [status, list] = await Promise.all([
            session.call<{ link: LinkStatus; available?: boolean }>('GET', connectorApi.link(), undefined, ''),
            session.call<{ devices: LinkedDevice[] }>('GET', connectorApi.devices(), undefined, ''),
        ]);
        if (ticket !== shared.reads) return;
        if (status.ok) {
            link.value = status.value.link;
            available.value = status.value.available !== false;
        }
        if (list.ok) {
            // A later change is already on the screen and still on its way.
            if (!shared.changing) devices.value = list.value.devices;
            loaded.value = true;
        } else if (!loaded.value && !retried && !disposed) {
            // A missed first list hides the entire section, including Link your device.
            retry = setTimeout(() => {
                if (ticket === shared.reads) void read(true);
            }, 1000);
        }
    }

    async function send<T>(method: Exclude<AgentRequestMethod, 'GET'>, path: string, body: unknown, failure: string):
    Promise<AgentActionResult<{ value: T }>> {
        const result = await session.call<T>(method, path, body, failure);
        await read();
        return result;
    }

    /** Shown at once. Changes go one after the other, so the last press wins. */
    function change(deviceId: string, next: LinkedDeviceChange): Promise<AgentActionResult<{ value: unknown }>> {
        const failure = 'Couldn’t change that. Try again.';
        // Turning approvals on waits for a person to answer macOS. Nothing else may wait behind that.
        if (next.approvals) return send('PATCH', connectorApi.device(deviceId), next, failure);
        const patch = (part: LinkedDeviceChange) => {
            devices.value = devices.value.map(device => device.deviceId === deviceId ? { ...device, ...part } : device);
        };
        const before = devices.value.find(device => device.deviceId === deviceId);
        if (before) patch(next);
        shared.changing++;
        const answer = shared.queue.then(async () => {
            const result = await session.call('PATCH', connectorApi.device(deviceId), next, failure)
                .finally(() => { shared.changing--; });
            if (!result.ok && before) patch({ approvals: before.approvals, lockReading: before.lockReading, agentIds: before.agentIds, unlockMinutes: before.unlockMinutes ?? UNLOCK_MINUTES[0] });
            await read();
            return result;
        });
        shared.queue = answer.catch(() => {});
        return answer;
    }

    const stop = session.onHostNews(what => {
        if (what === 'link' || what === 'devices') void read();
    });
    watch(() => session.state.status, () => void read(), { immediate: true });
    onScopeDispose(() => {
        disposed = true;
        clearTimeout(retry);
        stop();
    });

    return {
        link,
        devices,
        loaded,
        available,
        start: () => send<{ link: LinkStatus }>('POST', connectorApi.link(), {}, 'Couldn’t start linking. Try again.'),
        cancel: () => send('DELETE', connectorApi.link(), undefined, 'Couldn’t cancel. Try again.'),
        change,
        allowAgain: (deviceId: string) => send('POST', connectorApi.allowDeviceAgain(deviceId), {}, 'Couldn’t allow it. Try again.'),
        remove: (deviceId: string) => send('DELETE', connectorApi.device(deviceId), undefined,
            'This device may still have access. Try again.'),
        stopAll: () => send('POST', connectorApi.stopAllRemote(), {}, 'Devices may still have access. Try again.'),
    };
}
