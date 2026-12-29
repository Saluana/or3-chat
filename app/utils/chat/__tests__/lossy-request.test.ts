// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { captureUsagePrefix } from '~~/shared/chat/request-usage';
import { confirmLossyRequest, prepareLossyRequest } from '../lossy-request';
import { prepareOpenRouterRequest, type OpenRouterStreamParams } from '../openrouter-request';
import * as stream from '../openrouterStream';
import { countTokensApprox } from '../tokens';

const scope = { db: {}, generation: 1, threadId: 'thread' };
function request(turns: number, model = 'test/model') {
    const orMessages = Array.from({ length: turns }, (_, i) => [
        { role: 'user', content: 'question ' + i },
        { role: 'assistant', content: 'reply '.repeat(i + 1) },
    ]).flat();
    orMessages.push({ role: 'user', content: 'latest' });
    return { model, orMessages, signal: new AbortController().signal, contextPolicy: {
        model: { context_length: 8192 }, userMaxContextTokens: 8192, source: 'openrouter-cache' as const,
    } };
}

// With no output cap the admitted allowance is the unused context.
async function exactLimit(params: OpenRouterStreamParams, orMessages: OpenRouterStreamParams['orMessages']) {
    const admitted = await prepareOpenRouterRequest({ ...params, orMessages });
    return 8192 - admitted.max_tokens! + 1;
}

it.each(['test/model', '@openai/gpt-4o'])('selects every minimum omission count at the exact limit for %s', async model => {
    const params = request(17, model);
    for (let count = 0; count <= 17; count++) {
        const retained = params.orMessages.slice(count * 2);
        const limit = await exactLimit(request(17, model), retained);
        params.contextPolicy.userMaxContextTokens = limit;
        if (!count) {
            await expect(prepareLossyRequest(params, scope)).rejects.toThrow('fits without omissions');
            continue;
        }
        const preview = await prepareLossyRequest(params, scope);
        expect(preview.omitted_turn_count).toBe(count);
        expect(preview.input_tokens).toBe(limit - 1);
        const confirmed = await confirmLossyRequest(preview, params, scope);
        expect(confirmed.messages).toEqual(retained);
        expect(confirmed.omission.omitted_positions).toEqual(Array.from({ length: count * 2 }, (_, i) => i));
    }
    params.contextPolicy.userMaxContextTokens--;
    await expect(prepareLossyRequest(params, scope)).rejects.toThrow('do not fit');
});

it('keeps system rows, incomplete turns, cross-turn tools and the latest suffix in place', async () => {
    const params: OpenRouterStreamParams = { ...request(0), orMessages: [
        { role: 'user', content: 'old' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'a' }] },
        { role: 'system', content: 'summary' },
        { role: 'tool', content: 'result', tool_call_id: 'a' },
        { role: 'user', content: 'incomplete' },
        { role: 'user', content: 'call' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'b' }] },
        { role: 'user', content: 'other turn' },
        { role: 'tool', content: 'result', tool_call_id: 'b' },
        { role: 'assistant', content: 'reply' },
        ...request(2).orMessages,
        { role: 'assistant', content: 'suffix' },
    ] };
    const positions = [0, 1, 3, 10, 11];
    const retained = params.orMessages.filter((_, i) => !positions.includes(i));
    params.contextPolicy!.userMaxContextTokens = await exactLimit(params, retained);
    const preview = await prepareLossyRequest(params, scope);
    expect(preview.omitted_messages.map(row => row.position)).toEqual(positions);
    expect((await confirmLossyRequest(preview, params, scope)).messages).toEqual(retained);
});

it('omits only the oldest complete tool turn when a later turn reused its call ID', async () => {
    const turn = (content: string) => [
        { role: 'user', content },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call-0', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', content: 'result for ' + content, tool_call_id: 'call-0' },
        { role: 'assistant', content: 'done' },
    ];
    const retained = [...turn('recent'), { role: 'user', content: 'latest' }];
    const params = { ...request(0), orMessages: [...turn('old'), ...retained] };
    params.contextPolicy.userMaxContextTokens = await exactLimit(params, retained);
    const preview = await prepareLossyRequest(params, scope);
    expect(preview.omitted_turn_count).toBe(1);
    expect((await confirmLossyRequest(preview, params, scope)).messages).toEqual(retained);
});

it('does not jump past an isolated measured fit, even at equal prefix length', async () => {
    const params = request(12);
    const messages = params.orMessages.slice(6);
    const prefix = await captureUsagePrefix({ model: params.model, messages, countText: countTokensApprox,
        configuration: { model: params.model, stream: true } });
    const measuredUsage = { ...prefix, request_id: 'previous', iteration: 0, measured_at: 1,
        prompt_tokens: 12, completion_tokens: 1 };
    const preview = await prepareLossyRequest({ ...params, contextPolicy: { ...params.contextPolicy,
        userMaxContextTokens: 13, measuredUsage } }, scope);
    expect(preview).toMatchObject({ omitted_turn_count: 3, input_tokens: 12 });
});

it('bounds admission probes once previous usage can no longer match', async () => {
    const params = request(64);
    const prefix = await captureUsagePrefix({ model: params.model, messages: params.orMessages.slice(0, -2),
        countText: countTokensApprox, configuration: { model: params.model, stream: true } });
    const measuredUsage = { ...prefix, request_id: 'previous', iteration: 0, measured_at: 1,
        prompt_tokens: prefix.input_estimate_tokens, completion_tokens: 1 };
    const limit = await exactLimit(params, params.orMessages.slice(92));
    const spy = vi.spyOn(stream, 'prepareOpenRouterRequest');
    try {
        const preview = await prepareLossyRequest({ ...params, contextPolicy: { ...params.contextPolicy,
            userMaxContextTokens: limit, measuredUsage } }, scope);
        expect(preview.omitted_turn_count).toBe(46);
        expect(spy.mock.calls.slice(0, 3).map(([candidate]) => candidate.orMessages.length)).toEqual([129, 127, 125]);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(11);
    } finally { spy.mockRestore(); }
});

it('walks uncertain usage, media and project candidates in order', async () => {
    const params = request(10);
    params.contextPolicy.userMaxContextTokens = await exactLimit(params, params.orMessages.slice(12));
    const media: OpenRouterStreamParams = { ...request(10) };
    media.orMessages[20] = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image' } }] };
    media.contextPolicy!.userMaxContextTokens = await exactLimit(media, media.orMessages.slice(12));
    const projectContext = { purpose: 'handoff', messages: [], receipt: { sources: [] } } as unknown as OpenRouterStreamParams['projectContext'];
    const spy = vi.spyOn(stream, 'prepareOpenRouterRequest');
    try {
        for (const extra of [media, { projectContext }, { contextPolicy: { ...params.contextPolicy, measuredUsage: {} } }]) {
            spy.mockClear();
            await prepareLossyRequest({ ...params, ...extra }, scope);
            expect(spy.mock.calls.map(([candidate]) => candidate.orMessages.length)).toEqual([21, 19, 17, 15, 13, 11, 9]);
        }
    } finally { spy.mockRestore(); }
});

it('rejects cancellation, invalid limits, changed sources and replay after failed confirmation', async () => {
    const params = request(5);
    params.contextPolicy.userMaxContextTokens = await exactLimit(params, params.orMessages.slice(6));
    await expect(prepareLossyRequest({ ...params, signal: AbortSignal.abort() }, scope)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(prepareLossyRequest({ ...params, maxCompletionTokens: -1 }, scope)).rejects.toMatchObject({ code: 'invalid_output_limit' });
    const preview = await prepareLossyRequest(params, scope);
    await expect(confirmLossyRequest(preview, params, { ...scope, generation: 2 })).rejects.toThrow('changed');
    await expect(confirmLossyRequest(preview, params, scope)).rejects.toThrow('changed');
    const next = await prepareLossyRequest(params, scope);
    params.orMessages[0]!.content = 'edited';
    await expect(confirmLossyRequest(next, params, scope)).rejects.toThrow('changed');
});
