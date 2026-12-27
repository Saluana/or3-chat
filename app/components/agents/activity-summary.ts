import type { AgentActivity } from '~~/shared/agents/types';

const count = (n: number, singular: string, plural = singular + 's') =>
    n ? `${n} ${n === 1 ? singular : plural}` : '';

// Only report what the connector knows. A read can be a clock lookup, and
// multiple edits can target the same file. Never count paths from prose.
export function activitySummary(calls: AgentActivity[], active: boolean, startedAt?: number) {
    let agents = 0, finished = 0, handoffs = 0, issues = 0, last = 0;
    const kinds = new Map<string, number>();
    for (const call of calls) {
        if (call.timestamp && call.timestamp > last) last = call.timestamp;
        if (call.status === 'failed' || call.status === 'denied' || (!active && call.status === 'running')) issues++;
        if (call.toolName === 'subagent' && call.subagent) {
            agents++;
            if (call.status === 'completed') finished++;
        } else if (call.toolName === 'delegation' && call.subagent) {
            handoffs++;
        } else {
            const kind = call.toolName.toLowerCase();
            kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        }
    }
    const actions: string[] = [];
    for (const [kind, label, plural] of [
        ['read', 'read'], ['edit', 'edit'], ['execute', 'command'],
        ['search', 'search', 'searches'], ['fetch', 'fetch', 'fetches'],
    ] as const) {
        const n = kinds.get(kind);
        if (n) actions.push(count(n, label, plural));
        kinds.delete(kind);
    }
    const other = Array.from(kinds.values()).reduce((sum, n) => sum + n, 0);
    if (other) actions.push(count(other, actions.length ? 'other tool' : 'tool'));
    const parts = [
        active && agents ? `Subagents · ${finished}/${agents} complete` : count(agents, 'subagent'),
        count(handoffs, 'delegation'),
        ...actions,
    ].filter(Boolean);
    if (issues) parts.unshift(issues + ' incomplete');
    const seconds = startedAt && Math.floor((last - startedAt) / 1000);
    if (!active && seconds && seconds > 0) parts.push(seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's');
    return {
        label: parts.join(' · '),
        icon: issues ? 'i-lucide-circle-alert' : agents || handoffs ? 'i-lucide-network' : active ? 'i-lucide-activity' : 'i-lucide-check',
        expanded: false,
        running: false,
    };
}
