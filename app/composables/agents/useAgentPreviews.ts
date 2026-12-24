import { computed, ref, watch } from 'vue';
import { agentPresence } from '~/components/agents/agent-presence';
import { draftLabel, previewText, untouchedMetadata } from '~/utils/sidebar/agent-history';
import { decisionPreview } from '~~/packages/agent-connector/src/contracts/decision-preview';
import type { AgentMessage, AgentThread, ApprovalRequest } from '~~/shared/agents/types';
import { useAgentSession } from './useAgentSession';

/** Agents in the order they were added, each with its chats, newest first, and a line about the latest one. Reads messages only while `active`. */
export function useAgentPreviews(active: () => boolean = () => true) {
    const session = useAgentSession();
    const state = session.state;
    const ready = computed(() => state.status === 'ready');

    const groups = computed(() => state.bindings.map(agent => {
        const threads = state.threads.filter(t => t.bindingId === agent.id && !t.archived && session.showInHistory(t))
            .sort((a, b) => b.updatedAt - a.updatedAt);
        const recent = threads.find(t => !untouchedMetadata(t) || state.messages[t.id]?.length || session.draft(t.id)) ?? threads[0];
        return { agent, threads, recent };
    // Never by activity: rows must not move when a chat is opened or answered.
    }).sort((a, b) => a.agent.createdAt - b.agent.createdAt || a.agent.id.localeCompare(b.agent.id)));

    const now = ref(Date.now());
    watch(() => state.approvals.map(a => a.status === 'pending' ? a.expiresAt : 0), (_, __, onCleanup) => {
        let timer: ReturnType<typeof setTimeout>;
        function tick() {
            now.value = Date.now();
            const next = Math.min(...state.approvals.filter(a => a.status === 'pending' && a.expiresAt > now.value).map(a => a.expiresAt));
            if (Number.isFinite(next)) timer = setTimeout(tick, Math.min(next - now.value, 2_147_483_647));
        }
        tick();
        onCleanup(() => clearTimeout(timer));
    }, { immediate: true });

    function finished(requestId: string) {
        const turn = state.turns[requestId];
        return !!turn && ['completed', 'failed', 'cancelled', 'acknowledged'].includes(turn.state);
    }

    function pending(a: ApprovalRequest) {
        return a.status === 'pending' && a.expiresAt > now.value &&
            (a.detached || !finished(a.requestId));
    }

    function asks(threads: AgentThread[]) {
        const open = state.approvals.filter(a => pending(a) && threads.some(t => t.id === a.threadId));
        return open.some(a => a.kind === 'approval') ? 'Needs permission' : open.length ? 'Has a question' : undefined;
    }

    // Reuse in-flight reads too. Replacing the entry fences slower, older responses.
    const previews = ref(new Map<string, { revision: string; text: string; loading?: boolean }>());
    watch(() => !ready.value ? [] : !active() ? null : groups.value.flatMap(({ recent: t }) => {
        if (!t || state.messages[t.id]?.length || session.draft(t.id) || untouchedMetadata(t)) return [];
        const decisions = state.approvals.filter(a => a.threadId === t.id)
            .map(a => [a.approvalId, a.status, pending(a)]);
        return [{ id: t.id, revision: JSON.stringify([t.updatedAt, t.infoSeq, decisions]) }];
    }), items => {
        if (!items) return;
        const wanted = new Set(items.map(item => item.id));
        for (const id of previews.value.keys()) if (!wanted.has(id)) previews.value.delete(id);
        for (const { id, revision } of items) {
            const old = previews.value.get(id);
            if (old?.revision === revision) continue;
            // The last words stay until the new ones arrive.
            previews.value.set(id, { revision, text: old?.text ?? '', loading: true });
            const entry = previews.value.get(id)!;
            void session.loadPreview(id).then(text => Object.assign(entry, { text, loading: false }));
        }
    }, { immediate: true });

    function messageText(message: AgentMessage) {
        return message.content || message.attachmentNames?.join(', ') || message.media?.[0]?.name || '';
    }

    function draftTitle(thread: AgentThread) {
        const draft = session.draft(thread.id);
        return draft && !state.messages[thread.id]?.length ? draftLabel(draft) : '';
    }

    function summary(thread: AgentThread) {
        const last = state.messages[thread.id]?.at(-1);
        if (!last) return draftTitle(thread) || previewText(previews.value.get(thread.id)?.text ?? '');
        if (last.role === 'assistant') {
            const decision = decisionPreview(state.approvals, last.requestId, last.createdAt, now.value);
            if (decision) return decision;
            if (last.requestId && finished(last.requestId) && state.approvals.some(a =>
                a.requestId === last.requestId && !a.detached && a.status === 'pending')) return 'Request closed';
        }
        return previewText(messageText(last));
    }

    /** The line under an agent's name. Empty while its latest message is still loading. */
    function previewLine({ agent, threads, recent }: (typeof groups.value)[number]) {
        const { online, label } = agentPresence(state, agent);
        if (!online) return asks(threads) || label.split(' · ')[0]!;
        const text = asks(threads) || (recent && summary(recent));
        return text || (recent && previews.value.get(recent.id)?.loading ? '' : 'Start a conversation');
    }

    return { groups, previews, asks, messageText, draftTitle, summary, previewLine };
}
