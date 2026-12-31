import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openRouterStreamWithRetry } from '../openrouterStream';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const call = { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"🌍"}' } };
const reasoning = { type: 'reasoning', encrypted_content: 'synthetic' };
const openAi = '@openai/gpt-5.4';
const router = 'vendor/model:nitro';
const request = vi.fn<typeof fetch>();
beforeEach(() => { vi.stubGlobal('fetch', request.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); });

function start(model: string, signal?: AbortSignal) {
    return openRouterStreamWithRetry({
        model, signal, apiKey: null, orMessages: [{ role: 'user', content: 'hello' }],
    });
}

// The request tests mock the parser. Here the actual adapters must propagate
// cancellation and must never replay a tool, even when no text preceded it.
it.each([
    [router, 'text', frame({ choices: [{ delta: { content: 'partial' } }] })],
    [openAi, 'text', frame({ type: 'response.output_text.delta', delta: 'partial' })],
    [router, 'tool_call', frame({ choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })],
] as const)('does not replay %s after the first %s', async (model, kind, wire) => {
    const abort = new AbortController();
    const cancel = vi.fn();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            body = controller;
            controller.enqueue(new TextEncoder().encode(wire));
        },
        cancel,
    })));
    const stream = start(model, abort.signal);
    const first = (await stream.next()).value;
    if (kind === 'tool_call') {
        expect(first).toEqual({ type: kind, tool_call: call });
        body.error(new Error('disconnected'));
        await expect(stream.next()).rejects.toMatchObject({ kind: 'transport', retryable: true });
    } else {
        expect(first).toEqual({ type: 'text', text: 'partial' });
        abort.abort();
        await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancel).toHaveBeenCalledOnce();
    }
    expect(request).toHaveBeenCalledOnce();
});

it('retries a 429 before output and attributes usage to the requested route', async () => {
    request.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '0' } }))
        .mockResolvedValueOnce(new Response(frame({ id: 'r1', model: 'vendor/model',
            choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + frame({
            usage: { prompt_tokens: 23, completion_tokens: 7, cost: 0.25 } })));
    expect(await Array.fromAsync(start(router))).toMatchObject([
        { type: 'text', text: 'ok' },
        { type: 'usage', requestUsage: { model: router, request_id: 'r1', cost: 0.25 } },
        { type: 'done' },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
});

it('passes OpenAI reasoning, tools and measured usage to the foreground loop in order', async () => {
    request.mockResolvedValueOnce(new Response(frame({ type: 'response.completed', response: {
        id: 'r1', model: 'gpt-5.4-snapshot',
        output: [reasoning, { type: 'function_call', call_id: call.id, ...call.function }],
        usage: { input_tokens: 23, output_tokens: 7, input_tokens_details: { cached_tokens: 4 } },
    } })));
    const counters = { prompt_tokens: 23, completion_tokens: 7, model: openAi, cached_tokens: 4 };
    expect(await Array.fromAsync(start(openAi))).toEqual([
        { type: 'provider_state', items: [reasoning] },
        { type: 'tool_call', tool_call: call },
        { type: 'usage', usage: { ...counters, response_id: 'r1' },
            requestUsage: expect.objectContaining({ ...counters, request_id: 'r1', iteration: 1, prefix_message_count: 1 }) },
        { type: 'done' },
    ]);
});
