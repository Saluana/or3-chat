import type { AgentSessionState } from '~/composables/agents/useAgentSession';
import type { AgentBinding } from '~~/shared/agents/types';
import { agentStatusLabel } from '~~/shared/agents/copy';

// A busy agent is awake. A cached "connected" binding can outlive the link.
export function agentPresence(state: Pick<AgentSessionState, 'status' | 'host'>, binding?: AgentBinding) {
    if (state.status === 'unavailable') return { online: false, label: 'Link browser' };
    if (state.status !== 'ready') return { online: false, label: 'Reconnecting…' };
    if (!state.host?.userEnabled) return { online: false, label: 'Agents disabled' };
    if (state.host.paused) return { online: false, label: 'Paused' };
    if (!binding) return { online: false, label: 'Not connected' };
    return { online: binding.status === 'connected', label: agentStatusLabel(binding) };
}

/** Tells two profiles of the same agent apart. */
export const agentName = (binding: AgentBinding) =>
    binding.profileId === 'default' ? binding.displayName : `${binding.displayName} · ${binding.profileId}`;
