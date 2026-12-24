import type { UnifiedSidebarItem } from '~/types/sidebar';
import type { AgentBinding, AgentThread } from '~~/shared/agents/types';
import type { AgentSession } from '~/composables/agents/useAgentSession';
import { draftLabel, untouchedMetadata } from './agent-history';
import { matchesSidebarTitle } from './title-match';

export interface HomeAgentItem {
    type: 'agent';
    id: string;
    title: string;
    chatTitle: string;
    agentKey: string;
    agentName: string;
    online: boolean;
    updatedAt: number;
    unread: boolean;
}

export type HomeHistoryItem = UnifiedSidebarItem | HomeAgentItem;
export function homeActivityTime(item: HomeHistoryItem) {
    return item.type === 'agent' ? item.updatedAt : item.family?.groupUpdatedAt ?? item.updatedAt;
}

// Only merge display metadata. The connector owns the conversation and its history.
export function homeHistory(
    history: UnifiedSidebarItem[],
    threads: AgentThread[],
    bindings: AgentBinding[],
    query: string,
    hasMore: boolean,
    hostPaused = false,
    /** Chats where an agent waits for the owner. */
    asking: ReadonlySet<string> = new Set(),
    session?: Pick<AgentSession, 'showInHistory' | 'draft' | 'state'>,
): HomeHistoryItem[] {
    const agents = new Map(bindings.map(b => [b.id, b]));
    const last = history.at(-1);
    // Defer older rows until the corresponding page of chats and documents arrives.
    const cutoff = hasMore && last ? homeActivityTime(last) : 0;
    const recent: HomeAgentItem[] = [];
    for (const thread of threads) {
        const agent = agents.get(thread.bindingId);
        if (!agent || agent.status === 'disconnected' || thread.archived) continue;
        if (session ? !session.showInHistory(thread) : untouchedMetadata(thread)) continue;
        const draft = session?.draft(thread.id);
        const title = draft && !session?.state.messages[thread.id]?.length ? draftLabel(draft) : thread.title.trim();
        const updatedAt = thread.updatedAt / 1000;
        if (updatedAt < cutoff && session?.state.activeThreadId !== thread.id) continue;
        const agentName = agent.profileId === 'default' ? agent.displayName : agent.displayName + ' · ' + agent.profileId;
        if (!matchesSidebarTitle(title, query, agentName) && !matchesSidebarTitle(agentName, query, '')) continue;
        recent.push({
            type: 'agent', id: thread.id, chatTitle: thread.title, title: title || agentName, updatedAt,
            online: !hostPaused && agent.status === 'connected',
            agentKey: agent.agentKey, agentName, unread: thread.unreadCount > 0 || asking.has(thread.id),
        });
    }
    if (!recent.length) return history;
    // A stable merge keeps expanded chat families and their Load more row together.
    recent.sort((a, b) => b.updatedAt - a.updatedAt);
    if (!query && recent.length > 5) {
        const active = recent.find(item => item.id === session?.state.activeThreadId);
        recent.splice(5);
        if (active && !recent.includes(active)) recent.push(active);
    }
    const merged: HomeHistoryItem[] = [];
    let next = 0;
    for (const item of history) {
        const time = homeActivityTime(item);
        while (next < recent.length && recent[next]!.updatedAt > time) merged.push(recent[next++]!);
        merged.push(item);
    }
    return merged.concat(recent.slice(next));
}
