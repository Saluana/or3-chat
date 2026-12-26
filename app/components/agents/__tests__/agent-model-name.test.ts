import { describe, expect, it } from 'vitest';
import { agentModelRows } from '../agent-model-name';

const hermes = (provider: string, slug: string, id: string) => ({ id: `${slug}:${id}`, label: `${provider} · ${id}` });

describe('agent model names', () => {
    it('shows the same row whichever way the agent describes the model', () => {
        const [fromHermes] = agentModelRows([hermes('OpenAI API', 'openai-api', 'gpt-6.2-sol')]);
        const [fromOpenClaw] = agentModelRows([{ id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', group: 'openai' }]);
        expect(fromHermes).toEqual({ id: 'openai-api:gpt-6.2-sol', label: 'GPT-6.2 Sol', group: 'OpenAI API' });
        expect(fromOpenClaw).toEqual({ id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', group: 'OpenAI' });
    });

    it.each([
        ['claude-opus-5-6', 'Claude Opus 5.6'],
        ['claude-opus-5', 'Claude Opus 5'],
        ['claude-opus-4-5-20251101', 'Claude Opus 4.5'],
        ['claude-sonnet-4-20250514', 'Claude Sonnet 4'],
        ['gpt-4o-mini', 'GPT-4o Mini'],
        ['gpt-5.3-codex', 'GPT-5.3 Codex'],
        ['gpt-oss-120b', 'gpt-oss-120b'],
        ['gpt-4o-2024-08-06', 'gpt-4o-2024-08-06'],
        ['qwen3-coder-30b-a3b', 'qwen3-coder-30b-a3b'],
        ['my-model:latest', 'my-model:latest'],
    ])('names %s as %s', (id, label) => {
        expect(agentModelRows([hermes('Host', 'host', id)])[0]?.label).toBe(label);
    });

    it('keeps the date when two versions would share a name', () => {
        expect(agentModelRows([hermes('Anthropic', 'anthropic', 'claude-opus-4-5'),
            hermes('Anthropic', 'anthropic', 'claude-opus-4-5-20251101')]).map(row => row.label))
            .toEqual(['claude-opus-4-5', 'claude-opus-4-5-20251101']);
    });

    it('leaves an agent’s own wording alone', () => {
        const own = [{ id: 'fast', label: 'Fast · cheaper' }, { id: 'x', label: 'Deep' }];
        expect(agentModelRows(own)).toEqual(own);
    });
});
