/**
 * The installers' progress, as the connector reports it. Installing is confirmed in a macOS dialog the
 * shell draws, so starting one needs no second question here.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { connectorApi } from '~~/shared/agents/connector-api';
import type { InstallState } from '../../../packages/agent-link/src/contract';

export const isInstalling = (state?: InstallState) =>
    state?.phase === 'checking' || state?.phase === 'downloading' || state?.phase === 'installing';

export function useInstalls(onFinished: (state: InstallState) => void) {
    const session = useAgentSession();
    const installs = ref<Record<string, InstallState>>({});
    const errors = ref<Record<string, string>>({});
    /** What was running at the last read, so finishing is noticed once. */
    let running = new Set<string>();
    let reads = 0;

    async function read() {
        if (session.state.status !== 'ready') return;
        const ticket = ++reads;
        const result = await session.call<{ installs: InstallState[] }>('GET', connectorApi.installs(), undefined, '');
        // An older answer must not undo a newer one.
        if (!result.ok || ticket !== reads) return;
        apply(result.value.installs);
    }

    function apply(list: InstallState[]) {
        installs.value = Object.fromEntries(list.map(state => [state.agentKey, state]));
        const finished = list.filter(state => running.has(state.agentKey) && !isInstalling(state));
        running = new Set(list.filter(isInstalling).map(state => state.agentKey));
        finished.forEach(onFinished);
    }

    async function start(agentKey: string) {
        delete errors.value[agentKey];
        const result = await session.call<{ install: InstallState }>('POST', connectorApi.installs(), { agentKey },
            'Couldn’t start. Try again.');
        if (!result.ok) {
            if (result.error) errors.value[agentKey] = result.error;
            return false;
        }
        running.add(agentKey);
        // News of a later step may already be in.
        if (!installs.value[agentKey]) installs.value = { ...installs.value, [agentKey]: result.value.install };
        void read();
        return true;
    }

    /** Stops a running one, or clears a finished line. */
    async function cancel(agentKey: string) {
        running.delete(agentKey);
        const result = await session.call<{ installs: InstallState[] }>('DELETE', connectorApi.install(agentKey), undefined,
            'Couldn’t stop that. Try again.');
        if (result.ok) apply(result.value.installs);
        else if (result.error) errors.value[agentKey] = result.error;
    }

    const stop = session.onHostNews(what => {
        if (what === 'installs') void read();
    });
    watch(() => session.state.status, () => void read(), { immediate: true });
    onBeforeUnmount(stop);

    return { installs, errors, start, cancel };
}
