import { agentName } from './names';
import type {
    AgentBinding,
    AgentThread,
    AgentTurn,
    ApprovalRequest,
    NeedsYouItem,
} from './types';

export interface NeedsYouInput {
    bindings: AgentBinding[];
    threads: AgentThread[];
    approvals: ApprovalRequest[];
    turns: Iterable<AgentTurn>;
    now?: number;
}

const ORDER: Record<NeedsYouItem['kind'], number> = {
    approval: 0,
    question: 1,
    needs_auth: 2,
    uncertain_turn: 3,
    unread_briefing: 4,
};

/** Everything that waits on the owner, most urgent first. */
export function buildNeedsYouItems(input: NeedsYouInput): NeedsYouItem[] {
    const now = input.now ?? Date.now();
    const bindings = new Map(input.bindings.map((b) => [b.id, b]));
    const threads = new Map(input.threads.map((t) => [t.id, t]));
    const items: NeedsYouItem[] = [];
    const push = (
        binding: AgentBinding,
        item: Omit<NeedsYouItem, 'bindingId' | 'agentName' | 'hostName'>
    ) => items.push({ ...item, bindingId: binding.id, agentName: agentName(binding), hostName: binding.hostName });

    const threadsAsking = new Set<string>();
    for (const approval of input.approvals) {
        const binding = bindings.get(approval.bindingId);
        if (!binding || approval.status !== 'pending' || approval.expiresAt <= now) continue;
        threadsAsking.add(approval.threadId);
        push(binding, {
            id: `approval:${approval.approvalId}`,
            kind: approval.kind,
            threadId: approval.threadId,
            approvalId: approval.approvalId,
            title: approval.kind === 'approval' ? 'Needs your permission' : 'Has a question',
            subtitle: approval.kind === 'approval' ? approval.action : approval.summary,
            createdAt: approval.createdAt,
        });
    }
    for (const binding of input.bindings) {
        if (binding.status !== 'needs_auth') continue;
        const thread = input.threads
            .filter((t) => t.bindingId === binding.id && !t.archived)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        push(binding, {
            id: `auth:${binding.id}`,
            kind: 'needs_auth',
            threadId: thread?.id,
            title: 'Sign-in expired',
            subtitle: `Sign in again on ${binding.hostName}`,
            createdAt: binding.lastContactAt ?? binding.createdAt,
        });
    }
    for (const turn of input.turns) {
        if (turn.state !== 'uncertain') continue;
        const thread = threads.get(turn.threadId);
        const binding = thread && bindings.get(thread.bindingId);
        if (!thread || !binding) continue;
        push(binding, {
            id: `uncertain:${turn.requestId}`,
            kind: 'uncertain_turn',
            threadId: thread.id,
            requestId: turn.requestId,
            title: 'Result not confirmed',
            subtitle: thread.title || 'Check the result',
            createdAt: thread.updatedAt,
        });
    }
    for (const thread of input.threads) {
        const binding = bindings.get(thread.bindingId);
        if (!binding || thread.archived || thread.muted || thread.unreadCount <= 0) continue;
        if (threadsAsking.has(thread.id)) continue;
        push(binding, {
            id: `unread:${thread.id}`,
            kind: 'unread_briefing',
            threadId: thread.id,
            title: thread.unreadCount === 1 ? 'New message' : `${thread.unreadCount} new messages`,
            subtitle: thread.title || agentName(binding),
            createdAt: thread.updatedAt,
        });
    }
    return items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || b.createdAt - a.createdAt);
}
