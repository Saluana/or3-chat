export interface AgentModelRow { id: string; label: string; group?: string }

const PROVIDERS: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic' };

/** `claude-opus-4-5-20251101` → `Claude Opus 4.5`. Undefined for ids it can't read with certainty. */
function readable(id: string): string | undefined {
    const [family, ...rest] = id.split('/').pop()!.split('-');
    if (!rest.length || !['gpt', 'claude', 'gemini', 'grok'].includes(family!)) return;
    if (/^\d{8}$/.test(rest.at(-1)!)) rest.pop();
    const words: string[] = [];
    for (const part of rest) {
        if (!/^(\d{1,2}(\.\d+)?[a-z]?|[a-z]+)$/.test(part)) return;
        // Claude ids write 4.5 as 4-5.
        if (family === 'claude' && /^\d+$/.test(part) && /^\d+$/.test(words.at(-1) ?? '')) words.push(`${words.pop()}.${part}`);
        else words.push(part.replace(/^[a-z]/, letter => letter.toUpperCase()));
    }
    if (family !== 'gpt') return [family!.replace(/^./, letter => letter.toUpperCase()), ...words].join(' ');
    return /^\d/.test(words[0] ?? '') ? `GPT-${words.join(' ')}` : undefined;
}

/**
 * Agents describe models differently. Some send a name and its provider, others one
 * label such as `OpenAI API · gpt-6.2-sol`. Every picker shows a name with its provider beside it.
 */
export function agentModelRows(models: AgentModelRow[]): AgentModelRow[] {
    const rows = models.map((model) => {
        let { label, group } = model;
        const split = label.indexOf(' · ');
        // Only a label that ends in the model's own id is provider and id joined together.
        if (!group && split > 0 && model.id.endsWith(label.slice(split + 3))) {
            group = label.slice(0, split);
            label = label.slice(split + 3);
        }
        return { id: model.id, raw: label, label: (model.id.endsWith(label) && readable(label)) || label,
            group: group && (PROVIDERS[group] ?? group) };
    });
    const count = new Map<string, number>();
    const key = (row: { label: string; group?: string }) => `${row.group}\n${row.label}`;
    for (const row of rows) count.set(key(row), (count.get(key(row)) ?? 0) + 1);
    // A dated and an undated version of one model must stay distinguishable.
    return rows.map(row => ({ id: row.id, label: count.get(key(row))! > 1 ? row.raw : row.label,
        ...(row.group ? { group: row.group } : {}) }));
}
