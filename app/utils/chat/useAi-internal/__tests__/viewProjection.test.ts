import { describe, expect, it, vi } from 'vitest';
import { markRaw, ref, watch } from 'vue';
import { createStreamAccumulator } from '~/composables/chat/useStreamAccumulator';
import type { ChatMessage } from '~/utils/chat/types';
import { createChatViewProjection } from '../viewProjection';
import { createChatRequest, projectTerminalMessages, type RequestFinalization } from '../requestController';

const history = (): ChatMessage[] => [
    { id: 'user', role: 'user', content: 'hello', file_hashes: '["hash"]' },
    { id: 'assistant', role: 'assistant', content: 'answer', data: {
        usage: { prompt_tokens: 10, completion_tokens: 2, model: 'model', request_id: 'req', iteration: 0, measured_at: 1, prefix_message_count: 1, prefix_hash: 'p', configuration_hash: 'c', input_estimate_tokens: 9 },
        tool_calls: [{ id: 'call', name: 'search', status: 'complete', result: 'found' }],
        tool_cards: { call: { v: 1, updated_at: 1, state: { expanded: true } } },
    } },
    { id: 'result', role: 'tool', content: 'found', tool_call_id: 'call', data: { parent_assistant_id: 'assistant' } },
];

// A refresh can clone nested values, change just one row, drop optional fields,
// or rebuild tool-result navigation. Each must preserve the other mounted rows.
describe('canonical history projection', () => {
    it('retains unchanged cloned rows, including expanded UI state and tool associations', () => {
        const rows = history();
        const view = createChatViewProjection(rows, () => { throw new Error('unused'); });
        const before = [...view.messages.value];
        (before[1] as typeof before[1] & { _expanded: boolean })._expanded = true;
        view.replaceCanonicalHistory(structuredClone(rows));
        expect(view.messages.value.map(row => row.id)).toEqual(['user', 'assistant']);
        expect(view.messages.value[1]?.toolResultMessageIds).toEqual(['result']);
        expect(view.messages.value.filter((row, i) => row === before[i])).toHaveLength(2);
        expect((view.messages.value[1] as typeof before[1] & { _expanded: boolean })._expanded).toBe(true);
    });

    it('matches reordered pane rows by last duplicate ID and reads live edits', () => {
        const row = (id: string, content: string): ChatMessage => ({
            id, content, role: 'user', thread_id: 'chat', pending: false,
            file_hashes: null, error: null, reasoning_text: null, created_at: 42,
        });
        const a = row('a', 'hello');
        const b = row('b', 'world');
        const view = createChatViewProjection(markRaw([a, b, a]), createStreamAccumulator);
        const before = [...view.messages.value];
        view.applyLocalEdit('b', 'edited');
        view.replaceCanonicalHistory(markRaw([row('b', 'edited'), a, a]));
        expect(view.messages.value[0]).toBe(before[1]);
        expect(view.messages.value[1]).toBe(before[2]);
        expect(view.messages.value[2]).toBe(before[2]);
        view.replaceCanonicalHistory([row('b', 'world')]);
        expect(view.messages.value[0]).not.toBe(before[1]);
        expect(view.messages.value[0]?.text).toBe('world');
    });

    it('respects hidden and symbol keys and Vue-unwrapped text', () => {
        const rows = history();
        const view = createChatViewProjection(rows, createStreamAccumulator);
        const first = view.messages.value[0]!;
        const text = ref('hello');
        Object.defineProperty(first, 'text', { value: text, configurable: true });
        view.replaceCanonicalHistory(rows);
        expect(view.messages.value[0]).toBe(first);
        text.value = 'edited';
        view.replaceCanonicalHistory(rows);
        expect(view.messages.value[0]).not.toBe(first);
        for (const key of ['hidden', Symbol('plugin')]) {
            const previous = view.messages.value[0]!;
            Object.defineProperty(previous, key, { value: true });
            view.replaceCanonicalHistory(rows);
            expect(view.messages.value[0]).not.toBe(previous);
        }
    });

    it('compares non-plain nested values through the previous Vue proxy', () => {
        class Context { title = 'same'; }
        const context = new Context();
        const rows: ChatMessage[] = [{ id: 'a', role: 'user', content: 'hi', data: { project_context: context } }];
        const view = createChatViewProjection(rows, createStreamAccumulator);
        const previous = view.messages.value[0]!;
        expect(previous.data?.project_context).not.toBe(context);
        view.replaceCanonicalHistory(rows);
        expect(view.messages.value[0]).not.toBe(previous);
    });

    it.each(['text', 'usage', 'tool', 'card', 'removed'] as const)('replaces only the row with changed %s', (change) => {
        const rows = history();
        const view = createChatViewProjection(rows, () => { throw new Error('unused'); });
        const before = [...view.messages.value];
        const next = structuredClone(rows);
        const assistant = next[1]!;
        if (change === 'text') assistant.content = 'changed';
        if (change === 'usage') assistant.data!.usage!.prompt_tokens++;
        if (change === 'tool') (assistant.data!.tool_calls as unknown[]).push({ id: 'other', name: 'read', status: 'pending' });
        if (change === 'card') assistant.data!.tool_cards = { call: { v: 1, updated_at: 1, state: { expanded: false } } };
        if (change === 'removed') delete assistant.data!.usage;
        view.replaceCanonicalHistory(next);
        expect(view.messages.value[0]).toBe(before[0]);
        expect(view.messages.value[1]).not.toBe(before[1]);
        expect(view.messages.value[1]?.toolResultMessageIds).toEqual(['result']);
    });
});

// Background snapshots may arrive faster than the accumulator publishes frames.
it('reconciles consecutive background snapshots and true replacements', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    try {
        const acc = createStreamAccumulator();
        const view = createChatViewProjection([], () => acc);
        view.tailAssistant.value = { id: 'tail', role: 'assistant', text: '' } as any;
        const initial = 'a'.repeat(20_000);
        acc.hydrate({ text: initial });
        view.syncTailAccumulator('tail', initial + 'b', 'b');
        vi.advanceTimersByTime(16);
        view.syncTailAccumulator('tail', initial + 'bc', 'c');
        view.syncTailAccumulator('tail', initial + 'bcd', 'd');
        expect(acc.state.text).toBe(initial + 'b');
        vi.advanceTimersByTime(100);
        expect(acc.state.text).toBe(initial + 'bcd');
        view.syncTailAccumulator('tail', 'replacement', 'replacement');
        view.syncTailAccumulator('tail', 'replacement!', '!');
        acc.finalize();
        expect(acc.state.text).toBe('replacement!');
        acc.reset();
        view.syncTailAccumulator('tail', 'new', 'new');
        acc.finalize();
        expect(acc.state.text).toBe('new');
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it('publishes background reasoning snapshots without losing queued text', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    try {
        const acc = createStreamAccumulator();
        const view = createChatViewProjection([], () => acc);
        const initial = 'a'.repeat(20_000);
        view.tailAssistant.value = { id: 'tail', role: 'assistant', text: initial, reasoning_text: 'old' } as any;
        acc.hydrate({ text: initial, reasoningText: 'old' });
        view.syncTailAccumulator('tail', initial + 'b', 'b');
        vi.advanceTimersByTime(16);
        view.syncTailAccumulator('tail', initial + 'bc', 'c');
        view.tailAssistant.value!.reasoning_text = 'old plus';
        view.syncTailAccumulator('tail', initial + 'bc', '');
        vi.advanceTimersByTime(100);
        expect(acc.state.reasoningText).toBe('old plus');
        expect(acc.state.text).toBe(initial + 'bc');
        view.tailAssistant.value!.reasoning_text = 'old plus more';
        view.syncTailAccumulator('tail', initial + 'bcd', 'd');
        vi.advanceTimersByTime(100);
        expect(acc.state.reasoningText).toBe('old plus more');
        expect(acc.state.text).toBe(initial + 'bcd');
        view.tailAssistant.value!.reasoning_text = 'replacement reason';
        view.syncTailAccumulator('tail', 'replacement', 'replacement');
        acc.finalize();
        expect(acc.state.text).toBe('replacement');
        expect(acc.state.reasoningText).toBe('replacement reason');
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it('clears a finalized tailAssistant once canonical history contains the row, while preserving active tails', () => {
    const acc = createStreamAccumulator();
    const view = createChatViewProjection([], () => acc);
    view.tailAssistant.value = { id: 'assistant', role: 'assistant', text: 'partial', pending: true } as any;
    view.replaceCanonicalHistory(history());
    expect(view.tailAssistant.value?.id).toBe('assistant');

    view.tailAssistant.value = { id: 'assistant', role: 'assistant', text: 'stale', pending: false } as any;
    acc.finalize();
    view.replaceCanonicalHistory(history());
    expect(view.tailAssistant.value).toBeNull();
    expect(view.messages.value.find(row => row.id === 'assistant')?.text).toBe('answer');
});

it('notifies shallowRef tailAssistant watchers when projectTerminalMessages writes terminal fields', () => {
    const acc = createStreamAccumulator();
    const view = createChatViewProjection([], () => acc);
    view.tailAssistant.value = { id: 'assistant', role: 'assistant', text: 'partial', pending: true } as any;
    const observed: Array<{ pending: boolean | undefined; error: string | null | undefined }> = [];
    const stop = watch(
        view.tailAssistant,
        (tail) => observed.push({ pending: tail?.pending, error: tail?.error }),
        { flush: 'sync' }
    );
    try {
        const request = createChatRequest({
            requestId: 'req-1',
            originDb: {} as any,
            workspaceId: 'ws-1',
            accumulator: acc,
        });
        request.assistantMessageId = 'assistant';
        request.ownsView = () => true;
        const result: RequestFinalization = {
            superseded: false,
            terminal: {
                outcome: 'failed',
                content: 'partial',
                reasoning: null,
                messageError: 'stream_interrupted',
                error: new Error('network lost'),
            },
        };
        projectTerminalMessages(request, result, view);
        expect(result.interruptionShown).toBe(true);
        expect(observed).toEqual([{ pending: false, error: 'stream_interrupted' }]);
        // A request can retain the assistant after the pane has removed it.
        request.message = view.tailAssistant.value;
        view.tailAssistant.value = null;
        const hidden: RequestFinalization = { terminal: result.terminal, superseded: false };
        projectTerminalMessages(request, hidden, view);
        expect(hidden.interruptionShown).toBe(false);
    } finally {
        stop();
    }
});

it('replaces multipart text once and keeps non-text parts in order', () => {
    const image = { type: 'image' as const, image: 'data:image/png;base64,AA==' };
    const view = createChatViewProjection([{ id: 'user', role: 'user', content: [
        { type: 'text', text: 'a' }, image, { type: 'text', text: 'b' },
    ] }], createStreamAccumulator);
    view.applyLocalEdit('user', 'edited');
    expect(view.rawMessages.value[0]?.content).toEqual([{ type: 'text', text: 'edited' }, image]);
});
