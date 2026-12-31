import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openRouterStreamWithRetry } from '../openrouterStream';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));

// Exercise both real decoders through the same retry and usage boundary. Every
// byte is a separate read, including inside UTF-8 code points and CRLF pairs.
function splitResponse(wire: string, cancel?: () => void) {
    return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte));
            if (!cancel) controller.close();
        },
        cancel,
    }));
}

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const call = { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"🌍"}' } };
const reasoning = { type: 'reasoning', encrypted_content: 'synthetic' };
const openAi = '@openai/gpt-5.4';
const router = 'vendor/model:nitro';
const providers = [
    {
        model: openAi,
        partial: frame({ type: 'response.output_text.delta', delta: 'hé🌍' }),
        refused: frame({ type: 'response.refusal.delta', delta: 'no' }) +
            frame({ type: 'response.completed', response: { output: [] } }),
        failure: frame({ type: 'response.failed', response: { error: { code: 'bad_request', message: 'failed' } } }),
        complete: frame({ type: 'response.function_call_arguments.delta', delta: '{"q":' }) +
            frame({ type: 'response.completed', response: {
                id: 'r1', model: 'gpt-5.4-snapshot',
                output: [reasoning, { type: 'function_call', call_id: call.id, ...call.function }],
                usage: { input_tokens: 23, output_tokens: 7, input_tokens_details: { cached_tokens: 4 } },
            } }),
    },
    {
        model: router,
        partial: frame({ choices: [{ delta: { content: 'hé🌍' } }] }),
        refused: frame({ choices: [{ delta: { refusal: 'no' }, finish_reason: 'content_filter' }] }),
        failure: frame({ error: { code: 400, message: 'failed' } }),
        complete: frame({ id: 'r1', model: 'vendor/model', choices: [{ delta: {
            tool_calls: [{ index: 0, id: call.id, function: { name: 'look', arguments: '{"q":' } }],
        } }] }) + frame({ choices: [{ delta: {
            tool_calls: [{ index: 0, function: { name: 'up', arguments: '"🌍"}' } }],
        }, finish_reason: 'tool_calls' }] }) +
            // EOF after a finish reason still delivers an unterminated usage line.
            'data: {"usage":{"prompt_tokens":23,"completion_tokens":7,"cost":0.25}}',
    },
];

const request = vi.fn<typeof fetch>();
beforeEach(() => { vi.stubGlobal('fetch', request.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); });

function start(model: string, signal?: AbortSignal) {
    return openRouterStreamWithRetry({
        model, signal, apiKey: null, orMessages: [{ role: 'user', content: 'hello' }],
    });
}

it('never retries a transport failure after a tool call, even with no text', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            body = controller;
            controller.enqueue(new TextEncoder().encode(frame({
                choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }],
            })));
        },
    }));
    request.mockResolvedValueOnce(response);
    const stream = start(router);
    expect((await stream.next()).value).toEqual({ type: 'tool_call', tool_call: call });
    body.error(new Error('disconnected'));
    await expect(stream.next()).rejects.toMatchObject({ kind: 'transport', retryable: true });
    expect(request).toHaveBeenCalledOnce();
});

describe.each(providers)('$model foreground stream', ({ model, partial, complete, refused, failure }) => {
    it('retries before output, then preserves tool order, routed usage and completion', async () => {
        request.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '0' } }))
            .mockResolvedValueOnce(splitResponse(partial + complete));
        const events = await Array.fromAsync(start(model));
        expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/openrouter/stream', '/api/openrouter/stream']);
        const counters = { prompt_tokens: 23, completion_tokens: 7, model,
            ...(model === openAi ? { cached_tokens: 4 } : { cost: 0.25 }) };
        expect(events).toEqual([
            { type: 'text', text: 'hé🌍' },
            ...(model === openAi ? [{ type: 'provider_state', items: [reasoning] }] : []),
            { type: 'tool_call', tool_call: call },
            { type: 'usage', usage: { ...counters, response_id: 'r1' },
                requestUsage: expect.objectContaining({ ...counters, request_id: 'r1', iteration: 1, prefix_message_count: 1 }) },
            { type: 'done' },
        ]);
    });

    it('keeps provider-specific refusal text and notice', async () => {
        request.mockResolvedValueOnce(splitResponse(refused));
        const events = await Array.fromAsync(start(model));
        expect(events).toEqual([
            ...(model === openAi ? [{ type: 'text', text: 'no' }] : []),
            { type: 'done', notice: 'provider_refused', refused: true },
        ]);
    });

    it.each([['interrupted', '', 'protocol'], ['malformed', 'data: {\n\n', 'protocol'], ['failed', failure, 'provider']])(
        'preserves partial text without replay on %s input', async (_name, suffix, kind) => {
            request.mockResolvedValueOnce(splitResponse(partial + suffix));
            const stream = start(model);
            expect((await stream.next()).value).toEqual({ type: 'text', text: 'hé🌍' });
            await expect(stream.next()).rejects.toMatchObject({ kind });
            expect(request).toHaveBeenCalledOnce();
        });

    it('cancels the pending body after the first delta without replay', async () => {
        const controller = new AbortController();
        const cancel = vi.fn();
        request.mockResolvedValueOnce(splitResponse(partial, cancel));
        const stream = start(model, controller.signal);
        expect((await stream.next()).value).toEqual({ type: 'text', text: 'hé🌍' });
        controller.abort();
        await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancel).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledOnce();
    });

    it('treats [DONE] as terminal only on OpenRouter', async () => {
        request.mockResolvedValueOnce(splitResponse('data: [DONE]\r\n\r\n'));
        const stream = start(model);
        if (model === openAi) await expect(stream.next()).rejects.toMatchObject({ kind: 'protocol' });
        else {
            expect((await stream.next()).value).toEqual({ type: 'done' });
            expect((await stream.next()).done).toBe(true);
        }
    });
});
