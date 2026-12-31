import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    abortableDelay,
    fetchBoundedProviderResponse,
    fetchWithResponseDeadline,
    readResponseJsonWithIdleDeadline,
    readResponseTextWithIdleDeadline,
    withIdleWatchdog,
} from '../deadlines';
import { createOpenRouterClient } from '../client';
import { createOpenRouterDecisions } from '../decisions';
import { decodeChatCompletion } from '../adapter';
import { fetchOpenAiCatalog } from '../../openai/models';
import { createOpenAiDecisions } from '../../openai/decisions';
import { publicCatalog } from '../../or-media/catalog';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('OpenRouter upstream deadlines', () => {
    it('cancels an upstream body on abort while the watchdog has a full prefetched queue', async () => {
        const controller = new AbortController();
        let pulls = 0; let cancelled = false;
        const source = new ReadableStream<Uint8Array>({
            pull(stream) { pulls++; stream.enqueue(new Uint8Array([1])); },
            cancel() { cancelled = true; },
        }, { highWaterMark: 0 });
        const wrapped = withIdleWatchdog(source, { signal: controller.signal });
        await vi.waitFor(() => expect(pulls).toBe(1));
        controller.abort();
        expect(cancelled).toBe(true);
        await expect(wrapped.getReader().read()).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('terminates a request whose headers never resolve', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
        const request = fetchWithResponseDeadline('/never', {}, { timeoutMs: 25 });
        const assertion = expect(request).rejects.toMatchObject({
            name: 'OpenRouterTimeoutError', phase: 'response', timeoutMs: 25,
        });

        await vi.advanceTimersByTimeAsync(25);

        await assertion;
    });

    it('terminates a response body that goes silent', async () => {
        vi.useFakeTimers();
        const silent = new ReadableStream<Uint8Array>({ pull() {} });
        const reader = withIdleWatchdog(silent, { timeoutMs: 40 }).getReader();
        const read = reader.read();
        const assertion = expect(read).rejects.toMatchObject({
            name: 'OpenRouterTimeoutError', phase: 'idle', timeoutMs: 40,
        });

        await vi.advanceTimersByTimeAsync(40);

        await assertion;
    });

    it('preserves caller abort and cancels an abortable retry sleep', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const wait = abortableDelay(30_000, controller.signal);
        controller.abort();

        await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
        expect(vi.getTimerCount()).toBe(0);
    });
});

const MIB = 1024 * 1024;

/** Keeps arriving, so the idle timer never fires. Ends at `limit` bytes only to stop an unbounded reader. */
function flood(chunk: Uint8Array, limit: number) {
    const seen = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (seen.pulled >= limit) return controller.close();
            seen.pulled += chunk.byteLength;
            controller.enqueue(chunk);
        },
        cancel() { seen.cancelled = true; },
    }, { highWaterMark: 0 });
    return { body, seen };
}

const spaces = new Uint8Array(64 * 1024).fill(32);

describe('buffered provider body limits', () => {
    it('cancels an endless refusal once it passes 64 KiB', async () => {
        const { body, seen } = flood(spaces, 8 * MIB);
        await expect(readResponseTextWithIdleDeadline(new Response(body, { status: 500 })))
            .rejects.toMatchObject({ name: 'OpenRouterResponseSizeError', maxBytes: 64 * 1024, retryable: false });
        expect(seen.cancelled).toBe(true);
        expect(seen.pulled).toBeLessThanOrEqual(64 * 1024 + 3 * spaces.byteLength);
    });

    it('gives a trickling refusal a total deadline, not only an idle one', async () => {
        vi.useFakeTimers();
        let cancelled = false; let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                await new Promise(resolve => setTimeout(resolve, 1_000));
                if (cancelled) return;
                if (++sent > 100) return controller.close();
                controller.enqueue(new Uint8Array([32]));
            },
            cancel() { cancelled = true; },
        });
        const read = readResponseTextWithIdleDeadline(new Response(body, { status: 500 }));
        const assertion = expect(read).rejects.toMatchObject({ name: 'OpenRouterTimeoutError', phase: 'body', timeoutMs: 15_000 });
        await vi.advanceTimersByTimeAsync(120_000);
        await assertion;
        expect(cancelled).toBe(true);
        expect(sent).toBeLessThanOrEqual(16);
    });

    it('refuses a declared oversized body without reading it', async () => {
        const { body, seen } = flood(spaces, 8 * MIB);
        await expect(readResponseJsonWithIdleDeadline(new Response(body, { headers: { 'content-length': '2000' } }), { maxBytes: 1000 }))
            .rejects.toMatchObject({ name: 'OpenRouterResponseSizeError' });
        expect(seen).toEqual({ pulled: 0, cancelled: true });
    });

    it('returns large and split multi-byte bodies intact', async () => {
        const value = { text: 'héllo € 😀', filler: 'x'.repeat(2 * MIB) };
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        const split = () => {
            let offset = 0;
            // Seven-byte pieces cut characters apart before growing to network-sized reads.
            return new Response(new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (offset >= bytes.length) return controller.close();
                    const width = offset < 70 ? 7 : 64 * 1024;
                    controller.enqueue(bytes.slice(offset, offset += width));
                },
            }));
        };
        await expect(readResponseJsonWithIdleDeadline(split())).resolves.toEqual(value);
        await expect(readResponseTextWithIdleDeadline(split())).resolves.toBe(JSON.stringify(value));
        await expect(decodeChatCompletion(Response.json({ choices: [{ message: { content: value.text }, finish_reason: 'stop' }] })))
            .resolves.toMatchObject({ content: value.text, finishReason: 'stop' });
    });

    const signal = new AbortController().signal;
    it.each([
        ['chat completion', 16, (response: Response) => decodeChatCompletion(response)],
        ['OpenAI model list', 8, () => fetchOpenAiCatalog('fixture', undefined)],
        ['OpenAI Decisions', 1, () => createOpenAiDecisions({ apiKey: 'fixture', baseUrl: undefined, signal })(
            { model: 'gpt-6-luna', state: {}, questions: {} }, 1_000)],
        ['OpenRouter Decisions', 1, () => createOpenRouterDecisions({ apiKey: 'fixture', origin: 'https://openrouter.test', signal })(
            { model: 'test/model', state: {}, questions: {} } as never, 1_000)],
        ['media catalog', 16, () => publicCatalog('image', 'https://openrouter.test/api/v1')],
    ] as const)('stops an oversized successful %s body at %i MiB', async (_label, mib, operation) => {
        const { body, seen } = flood(spaces, 40 * MIB);
        const response = new Response(body, { headers: { 'content-type': 'application/json' } });
        vi.stubGlobal('fetch', vi.fn(async () => response));
        await expect(operation(response)).rejects.toMatchObject({ name: 'OpenRouterResponseSizeError' });
        expect(seen.cancelled).toBe(true);
        expect(seen.pulled).toBeLessThanOrEqual(mib * MIB + 3 * spaces.byteLength);
    });

    it.each([429, 401])('keeps the SDK error for status %i when the refusal never ends', async (status) => {
        const { body, seen } = flood(spaces, 8 * MIB);
        const request = vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }));
        vi.stubGlobal('fetch', request);
        const list = createOpenRouterClient({ apiKey: 'fixture' }).models.list();
        await expect(list).rejects.toMatchObject({ statusCode: status,
            name: status === 429 ? 'TooManyRequestsResponseError' : 'UnauthorizedResponseError' });
        expect(request).toHaveBeenCalledOnce();
        expect(seen.cancelled).toBe(true);
        expect(seen.pulled).toBeLessThanOrEqual(64 * 1024 + 3 * spaces.byteLength);
    });

    it('bounds an SDK success body but leaves a requested event stream alone', async () => {
        const { body, seen } = flood(spaces, 40 * MIB);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } })));
        await expect((await fetchBoundedProviderResponse('https://openrouter.test/models')).text())
            .rejects.toMatchObject({ name: 'OpenRouterResponseSizeError' });
        expect(seen.cancelled).toBe(true);
        const events = new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
        vi.stubGlobal('fetch', vi.fn(async () => events));
        await expect(fetchBoundedProviderResponse(new Request('https://openrouter.test/chat',
            { headers: { accept: 'text/event-stream' } }))).resolves.toBe(events);
        // Unasked-for event streams are buffered by the SDK, so they stay bounded.
        await expect(fetchBoundedProviderResponse('https://openrouter.test/models')).resolves.not.toBe(events);
    });

    it('bounds an event stream the SDK marked as not acceptable', async () => {
        const { body, seen } = flood(spaces, 40 * MIB);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })));
        // The SDK sends `text/event-stream;q=0` here, yet still buffers one that arrives.
        const embeddings = createOpenRouterClient({ apiKey: 'fixture' }).embeddings
            .generate({ requestBody: { model: 'test/model', input: 'hi' } });
        await expect(embeddings).rejects.toThrow();
        expect(seen.cancelled).toBe(true);
        expect(seen.pulled).toBeLessThanOrEqual(32 * MIB + 3 * spaces.byteLength);
    });

    it.each(['text/event-stream', 'Text/Event-Stream; charset=utf-8'])('streams an SDK chat reply sent as %s before it ends', async (type) => {
        let end!: () => void;
        const chunk = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'test/model',
            choices: [{ index: 0, delta: { content: 'first' }, finish_reason: null }] };
        const body = new ReadableStream<Uint8Array>({ start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
            end = () => controller.close();
        } });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': type } })));
        const stream = await Promise.race([
            createOpenRouterClient({ apiKey: 'fixture' }).chat.send({ chatRequest: {
                model: 'test/model', messages: [{ role: 'user', content: 'hi' }], stream: true } }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('reply was held until it ended')), 1_000)),
        ]);
        const first = await (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
        expect(first).toMatchObject({ done: false, value: { choices: [{ delta: { content: 'first' } }] } });
        end();
    });

    it('stops the download when a bounded body is cancelled part-way through', async () => {
        vi.useFakeTimers();
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new Uint8Array([32])); },
            cancel() { cancelled = true; },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-encoding': 'gzip' } })));
        const response = await fetchBoundedProviderResponse('https://openrouter.test/models');
        // fetch has already decompressed the body.
        expect(response.headers.has('content-encoding')).toBe(false);
        const reader = response.body!.getReader();
        const read = reader.read();
        await vi.advanceTimersByTimeAsync(10);
        await reader.cancel('no longer needed');
        await expect(read).resolves.toMatchObject({ done: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(cancelled).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reports a cancelled request as cancelled even when the body is also too large', async () => {
        const controller = new AbortController();
        controller.abort();
        const { body, seen } = flood(spaces, 8 * MIB);
        await expect(readResponseTextWithIdleDeadline(new Response(body, { headers: { 'content-length': '2000' } }),
            { maxBytes: 1000, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
        expect(seen).toEqual({ pulled: 0, cancelled: true });
    });
});
