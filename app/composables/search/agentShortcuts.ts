import { shallowReactive } from 'vue';
import { PALETTE_MAX_PER_SOURCE, type PaletteResult } from '~/core/search/command-palette/types';

interface AgentChat {
    id: string;
    title: string;
    agent: string;
    updatedAt: number;
}

// The palette reads visible titles on demand. Never copy a private chat into
// the workspace index, background search, or the preview cache.
const panes = shallowReactive(new Map<string, () => AgentChat[]>());
export function provideAgentShortcuts(pane: string, read: () => AgentChat[]) {
    panes.set(pane, read);
    return () => {
        if (panes.get(pane) === read) panes.delete(pane);
    };
}

export const AGENT_SHORTCUTS = 'agent-shortcuts';
export function agentShortcuts(query: string): PaletteResult[] {
    const term = query.trim().normalize().toLowerCase();
    if (!term) return [];
    const words = term.split(/\s+/);
    const matches: PaletteResult[] = [];
    for (const [appId, read] of panes) {
        for (const { id, title, agent, updatedAt } of read()) {
            const name = title.normalize().toLowerCase();
            const text = name + ' ' + agent.normalize().toLowerCase();
            if (!words.every(word => text.includes(word))) continue;
            const key = AGENT_SHORTCUTS + ':' + appId + ':' + id;
            matches.push({
                key, sourceId: AGENT_SHORTCUTS, categoryId: 'agents', recordId: id, title,
                subtitle: title === agent ? 'Agent chat' : agent, updatedAt,
                icon: 'i-lucide-bot', score: name === term ? 2 : name.startsWith(term) ? 1 : 0,
                primaryAction: {
                    id: key, label: 'Open chat',
                    target: { kind: 'pane-app', appId, recordId: id, destination: 'active' },
                },
                secondaryActions: [], metadata: {},
            });
        }
    }
    return matches.sort((a, b) => b.score! - a.score! || b.updatedAt! - a.updatedAt!)
        .slice(0, PALETTE_MAX_PER_SOURCE);
}
