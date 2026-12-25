/**
 * Which kind of conversation is this? Ask before anything else.
 *
 * Agent threads never use ordinary plugin hooks, editor extensions, programmatic
 * pane sends, workspace drafts or an OR3 model.
 */
import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { checkAgentAttachments, evaluateAgentSendReadiness } from '~~/shared/agents/readiness';
import { agentName } from '~~/shared/agents/names';
import { detectedCardId, type AgentTurnBannerState } from '~~/shared/agents/types';
import { useAgentSession, type AgentSession } from './useAgentSession';

export { checkAgentAttachments, evaluateAgentSendReadiness };

export function isAgentThread(threadId: string | null | undefined): boolean {
    return useAgentSession().isAgentThread(threadId);
}

export function useAgentThreadIsolation(
    threadId: MaybeRefOrGetter<string | undefined>,
    session: AgentSession = useAgentSession()
) {
    const id = () => toValue(threadId);
    const isAgent = computed(() => session.isAgentThread(id()));
    const thread = computed(() => (isAgent.value ? session.state.threads.find((t) => t.id === id()) : undefined));
    const binding = computed(() => (isAgent.value && id() ? session.bindingFor(id()!) : undefined));
    const turn = computed(() => (isAgent.value && id() ? session.activeTurn(id()!) : undefined));
    const readiness = computed(() =>
        evaluateAgentSendReadiness({
            linked: session.state.status === 'ready',
            binding: binding.value,
            hostPaused: session.state.host?.paused,
            activeTurn: turn.value,
        })
    );
    const working = computed(() =>
        ['stored', 'dispatched', 'agent_accepted'].includes(turn.value?.state ?? '')
    );
    const approvals = computed(() =>
        isAgent.value
            ? session.state.approvals.filter((a) => a.threadId === id() && a.status === 'pending')
            : []
    );

    /** The one request a typed "yes" can only mean. A question the agent stopped for could be meant instead. */
    const replyable = computed(() => {
        const waiting = approvals.value.filter((a) => !a.detached);
        const [only] = approvals.value.filter((a) => a.kind === 'approval');
        return waiting.length === 1 && only?.options.filter((o) => o.kind === 'allow_once').length === 1 ? only : undefined;
    });

    /** The one connection problem worth showing above the composer. */
    const banner = computed<AgentTurnBannerState | null>(() => {
        if (!isAgent.value) return null;
        // A hosted page has no connector: explain where the conversation lives.
        if (session.state.status === 'launcher') return { kind: 'private' };
        // It is plainly still going while it waits for an answer.
        if (turn.value?.state === 'uncertain' && !approvals.value.some((a) => a.requestId === turn.value?.requestId)) return { kind: 'uncertain', requestId: turn.value.requestId };
        if (session.state.status === 'reconnecting') return { kind: 'reconnecting' };
        if (session.state.status === 'unavailable') return { kind: 'relink' };
        switch (readiness.value.reason) {
            case 'offline':
                return {
                    kind: 'offline',
                    lastContactAt: binding.value?.lastContactAt,
                    reconnectable: session.state.status === 'ready' && !!binding.value,
                };
            case 'paused':
                return { kind: 'paused', hostPaused: session.state.host?.paused };
            case 'sign_in': {
                const card = binding.value && session.cardFor(binding.value);
                const id = card && detectedCardId(card);
                if (id && session.state.signingIn === id) return { kind: 'sign_in', signingIn: true };
                const own = !card?.signIn?.methodId || session.state.manualSignIn[id!];
                return { kind: 'sign_in', command: own ? card?.signIn?.displayCommand : undefined };
            }
            case 'not_connected':
                return { kind: 'disconnected' };
            default:
                return null;
        }
    });

    return {
        session,
        isAgent,
        thread,
        binding,
        turn,
        working,
        readiness,
        approvals,
        replyable,
        banner,
        allowOrdinaryPlugins: computed(() => !isAgent.value),
        checkAttachments: (files: { name: string; type: string; size: number }[]) =>
            checkAgentAttachments(binding.value?.capabilities, files, binding.value && agentName(binding.value)),
    };
}
