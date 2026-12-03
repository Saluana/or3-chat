import { describe, expect, it } from 'vitest';
import { assistantMessageParts } from '../assistant-message-parts';
import { ensureUiMessage, type ToolCallInfo } from '../uiMessages';

const call = (id: string, offset?: number, round?: number, position?: number): ToolCallInfo => ({
    id, name: 'lookup', status: 'complete', text_offset: offset,
    tool_round: round, tool_round_position: position,
});
const sequence = (parts: ReturnType<typeof assistantMessageParts>) =>
    parts.map(part => part.type === 'text' ? part.text : `[${part.toolCall.id}]`);

describe('assistant message parts', () => {
    it('reconstructs interleaved tools from stored reply metadata', () => {
        const calls = [call('one', 7), call('two', 13)];
        const stored = ensureUiMessage({
            id: 'reply', role: 'assistant', content: 'Before. Next. After.', data: { tool_calls: calls },
        });
        expect(sequence(assistantMessageParts(stored.text, stored.toolCalls!)))
            .toEqual(['Before.', '[one]', ' Next.', '[two]', ' After.']);
    });

    it('keeps tool-first replies and groups calls at the same position in recorded order', () => {
        expect(sequence(assistantMessageParts('Answer', [
            call('second-round', 0, 1, 0), call('b', 0, 0, 1), call('a', 0, 0, 0),
        ]))).toEqual(['[a]', '[b]', '[second-round]', 'Answer']);
    });

    it('keeps the same card key while text catches up and the call completes', () => {
        const streaming = assistantMessageParts('Befo', [{ ...call('one', 7), status: 'loading' }], true);
        const resumed = assistantMessageParts('Before. After.', [call('one', 7)]);
        expect(sequence(streaming)).toEqual(['Befo', '[one]']);
        expect(sequence(resumed)).toEqual(['Before.', '[one]', ' After.']);
        expect(streaming[1]?.id).toBe(resumed[1]?.id);
    });

    it('does not invent positions for legacy or invalid calls', () => {
        expect(assistantMessageParts('Answer', [call('old'), call('bad', 100), call('invalid', -1)])).toEqual([]);
        expect(sequence(assistantMessageParts('Before. After.', [call('one', 7), call('old')])))
            .toEqual(['[old]', 'Before.', '[one]', ' After.']);
    });
});
