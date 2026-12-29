import type { ORStreamEvent } from '~~/shared/openrouter/parseOpenRouterSSE';
import { OpenRouterProviderError } from '~~/shared/openrouter/errors';
import { presentError } from '~~/shared/errors';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    openRouterStream,
    openRouterStreamWithRetry,
    startBackgroundStream,
    isBackgroundStreamingEnabled,
    getBackgroundClientToolCapability,
    clearBackgroundClientToolCapability,
    pollJobStatus,
    BackgroundJobPollError,
    abortBackgroundAdmission,
    abortBackgroundJob,
    subscribeBackgroundJobStream,
    type BackgroundJobStatus,
} from '../openrouterStream';
import { OpenRouterTimeoutError } from '~~/shared/openrouter/deadlines';
import { captureUsagePrefix } from '~~/shared/chat/request-usage';
import { estimateChatRequest } from '~~/shared/chat/context-budget';
import { countTokensApprox } from '../tokens';
import { Blob as NodeBlob } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
import { shallowRef } from 'vue';
import type { OfflineWorkspace } from '~/composables/auth/offline-workspace';
import type { SessionContext } from '~/core/hooks/hook-types';

const offlineWorkspace = shallowRef<OfflineWorkspace | null>(null);
let revalidatedSession: SessionContext | null = null;
let validatedWorkspaceAccess = true;
vi.mock('~/composables/auth/offline-workspace', async importOriginal => ({
    ...await importOriginal<typeof import('~/composables/auth/offline-workspace')>(),
    getOfflineWorkspace: () => offlineWorkspace.value,
    useOfflineWorkspace: () => offlineWorkspace,
}));
vi.mock('~/composables/auth/useSessionContext', async importOriginal => ({
    ...await importOriginal<typeof import('~/composables/auth/useSessionContext')>(),
    getCachedSessionPayload: () => ({ session: revalidatedSession, appAccessAllowed: validatedWorkspaceAccess }),
}));

const runtimeConfigMock = {
    public: {
        ssrAuthEnabled: false,
        gzipRequests: false,
        backgroundStreaming: { enabled: true },
    },
};

const parseMock = vi.fn(async function* (..._args: unknown[]): AsyncGenerator<ORStreamEvent> {
    yield { type: 'text', text: 'hello' };
});

vi.mock('~~/shared/openrouter/parseOpenRouterSSE', async (importOriginal) => ({
    ...(await importOriginal<typeof import('~~/shared/openrouter/parseOpenRouterSSE')>()),
    parseOpenRouterSSE: (...args: unknown[]) => parseMock(...args),
}));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => runtimeConfigMock,
}));

function createStreamResponse(headers?: Record<string, string>) {
    return new Response('data: test', {
        status: 200,
        headers,
    });
}

function createJsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

const backgroundMeasurement = {
    prompt_tokens: 180000, completion_tokens: 42, model: 'model-1', request_id: 'request-2', iteration: 2,
    measured_at: 123, prefix_message_count: 5, prefix_hash: 'prefix',
    configuration_hash: 'configuration', input_estimate_tokens: 170000,
};

describe('openrouterStream', () => {
    beforeEach(() => {
        parseMock.mockClear();
        localStorage.clear();
        vi.restoreAllMocks();
        runtimeConfigMock.public.ssrAuthEnabled = false;
        runtimeConfigMock.public.gzipRequests = false;
        runtimeConfigMock.public.backgroundStreaming.enabled = true;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it.each([false, true])('uses gzip for large server requests only when advertised: %s', async enabled => {
        vi.stubGlobal('Blob', NodeBlob);
        runtimeConfigMock.public.ssrAuthEnabled = true;
        runtimeConfigMock.public.gzipRequests = enabled;
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        const content = 'long conversation '.repeat(3000);
        for await (const _event of openRouterStream({ apiKey: null, model: 'model-1', orMessages: [{ role: 'user', content }] })) { /* drain */ }
        const [url, init] = fetchMock.mock.calls[0]!;
        expect(url).toBe('/api/openrouter/stream');
        const body = enabled ? gunzipSync(Buffer.from(await init.body.arrayBuffer())).toString() : init.body;
        expect(JSON.parse(body).messages[0].content).toBe(content);
        expect(init.headers['Content-Encoding']).toBe(enabled ? 'gzip' : undefined);
    });

    it('retains omitted SSE state and clears it on explicit clear or a fresh snapshot', () => {
        let source!: { onmessage?: (event: { data: string }) => void; close: () => void };
        let url = '';
        vi.stubGlobal('EventSource', class extends EventTarget {
            onmessage?: (event: { data: string }) => void;
            close = vi.fn();
            constructor(value: string) { super(); url = value; source = this; }
        });
        const received: BackgroundJobStatus[] = [];
        const stop = subscribeBackgroundJobStream({ jobId: 'job-1', onStatus: value => received.push(value) });
        expect(url).toContain('stateDeltas=1');
        const base = { id: 'job-1', status: 'streaming', threadId: 't', messageId: 'm', model: 'test', chunksReceived: 1, startedAt: 1, attempt: 0 };
        const tools = [{ id: 'tool', name: 'tool', status: 'complete', result: 'saved' }];
        const send = (event: string, status: object) => source.onmessage?.({ data: JSON.stringify({ event, stateDeltas: 1, status: { ...base, ...status } }) });
        send('snapshot', { tool_calls: tools });
        send('delta', { content_delta: 'a' });
        send('delta', { tool_calls: null });
        send('snapshot', { attempt: 1 });
        expect(received.map(value => value.tool_calls)).toEqual([tools, tools, undefined, undefined]);
        // An older server ignores the query and sends full frames without the
        // marker: absent fields then mean cleared, not retained.
        source.onmessage?.({ data: JSON.stringify({ event: 'delta', status: { ...base, tool_calls: tools } }) });
        source.onmessage?.({ data: JSON.stringify({ event: 'delta', status: base }) });
        expect(received.slice(-2).map(value => value.tool_calls)).toEqual([tools, undefined]);
        stop();
    });

    it('sends saved online selections as a server search tool alongside client tools', async () => {
        localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        const tool = { type: 'function' as const, function: { name: 'lookup', description: 'Look up', parameters: { type: 'object' as const, properties: {} } } };
        for await (const _event of openRouterStream({ apiKey: 'key', model: 'model-1:online',
            orMessages: [{ role: 'user', content: 'Question' }], tools: [tool] })) { /* drain */ }
        expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
            model: 'model-1', tools: [tool, { type: 'openrouter:web_search' }],
        });
    });

    it.each(['server', 'direct'])('keeps Online search separate from connector revalidation on the %s route', async route => {
        if (route === 'direct') localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        else runtimeConfigMock.public.ssrAuthEnabled = true;
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        parseMock.mockImplementationOnce(async function* () {
            yield { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 10 } };
        });
        const name = 'or3_connector_01234567-0123-4567-89ab-0123456789ab';
        const connector = { type: 'function' as const, function: { name, description: 'Lookup', parameters: { type: 'object' as const, properties: {} } } };
        const messages = [{ role: 'user', content: 'Question' }];
        const events: ORStreamEvent[] = [];
        for await (const event of openRouterStream({ apiKey: 'synthetic', model: 'vendor/model:online',
            orMessages: messages, tools: [connector],
            filterProviderTools: async tools => tools.filter(tool => tool.function.name !== name),
        })) events.push(event);

        const wire = JSON.parse(fetchMock.mock.calls[0]![1].body);
        const tools = [{ type: 'openrouter:web_search' }];
        expect(wire.tools).toEqual(route === 'direct' ? tools : undefined);
        expect(wire.model).toBe(route === 'direct' ? 'vendor/model' : 'vendor/model:online');
        expect(wire.tool_choice).toBeUndefined();
        const configuration = { model: 'vendor/model', stream: true, tools };
        const expected = await captureUsagePrefix({ model: configuration.model, messages, tools, configuration, countText: countTokensApprox });
        const usage = events.find(event => event.type === 'usage');
        expect(usage?.type === 'usage' && usage.requestUsage?.configuration_hash).toBe(expected.configuration_hash);
    });

    it('binds Online usage provenance to the request actually sent upstream', async () => {
        localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        parseMock.mockImplementationOnce(async function* () {
            yield { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 10 } };
        });
        const events: ORStreamEvent[] = [];
        for await (const event of openRouterStream({ apiKey: 'synthetic', model: 'vendor/model:online',
            orMessages: [{ role: 'user', content: 'Find a source' }], modalities: ['text'] })) events.push(event);
        const wire = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
        expect(wire.model).toBe('vendor/model');
        expect(wire.tools).toEqual([{ type: 'openrouter:web_search' }]);
        const { messages, ...configuration } = wire;
        const expected = await captureUsagePrefix({ model: wire.model, messages, tools: wire.tools,
            modalities: wire.modalities, configuration, countText: countTokensApprox });
        const usage = events.find((event) => event.type === 'usage');
        expect(usage?.type === 'usage' && usage.requestUsage?.configuration_hash).toBe(expected.configuration_hash);
    });

    it('admits the Online provider tool before sending a full-context request', async () => {
        localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        const messages = [{ role: 'user', content: 'Question' }];
        const estimate = await estimateChatRequest({ model: 'vendor/model', messages,
            tools: [{ type: 'openrouter:web_search' }],
            configuration: { model: 'vendor/model', stream: true }, countText: countTokensApprox });
        await expect((async () => {
            for await (const _event of openRouterStream({ apiKey: 'synthetic', model: 'vendor/model:online',
                orMessages: messages, maxCompletionTokens: 1,
                contextPolicy: { model: { context_length: 1_000_000 }, source: 'openrouter-live',
                    userMaxContextTokens: estimate.input_tokens, requestedCompletionTokens: 1 } })) { /* drain */ }
        })()).rejects.toMatchObject({ code: 'context_full' });
        expect(fetchMock).not.toHaveBeenCalled();
    });


    it('closes the provider iterator when its retry wrapper consumer exits early', async () => {
        let closed = false;
        parseMock.mockImplementationOnce(async function* () {
            try { yield { type: 'text', text: 'first' }; yield { type: 'text', text: 'unconsumed' }; }
            finally { closed = true; }
        });
        vi.stubGlobal('fetch', vi.fn(async () => createStreamResponse()));
        const stream = openRouterStreamWithRetry({ apiKey: 'synthetic', model: 'model',
            orMessages: [{ role: 'user', content: 'Question' }], modalities: ['text'] });
        expect(await stream.next()).toMatchObject({ done: false, value: { type: 'text', text: 'first' } });
        await stream.return();
        expect(closed).toBe(true);
    });

    it.each(['context_length_exceeded', 'context_window_exceeded'] as const)('preserves %s as a permanent actionable context error without retrying', async (providerCode) => {
        parseMock.mockImplementationOnce(async function* () {
            throw new OpenRouterProviderError('Untrusted upstream text token=secret', { status: 400, providerCode });
        });
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        await expect((async () => {
            for await (const _event of openRouterStreamWithRetry({ apiKey: 'key', model: 'model-1',
                orMessages: [{ role: 'user', content: 'Keep full input' }], modalities: ['text'] })) { /* consume */ }
        })()).rejects.toMatchObject({ code: 'ERR_CONTEXT_FULL', retryable: false,
            message: 'Context full — compact, edit the request, or choose a larger supported model.' });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('preserves structured server context denial and sends only captured user choices to the host', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ code: 'context_full', retryable: false }, 400));
        vi.stubGlobal('fetch', fetchMock);
        await expect((async () => {
            for await (const _event of openRouterStream({ apiKey: 'key', model: 'model-1',
                orMessages: [{ role: 'user', content: 'Keep input' }], modalities: ['text'],
                contextPolicy: { model: { context_length: 1_000_000 }, userMaxContextTokens: 500,
                    requestedCompletionTokens: 100, source: 'openrouter-live' } })) { /* consume */ }
        })()).rejects.toMatchObject({ code: 'ERR_CONTEXT_FULL', retryable: false });
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
        expect(body._context).toEqual({ version: 1, user_max_context_tokens: 500, requested_completion_tokens: 100 });
    });

    it('preserves structured background context denial before job acceptance without transport retry', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ code: 'context_full', error: 'Scripted capacity rejection', retryable: false }, 400));
        vi.stubGlobal('fetch', fetchMock);
        await expect(startBackgroundStream({ apiKey: 'key', model: 'model-1', threadId: 'thread', messageId: 'assistant',
            history: { version: 1, kind: 'new-turn', admissionId: 'admission', generationId: 'generation', workspaceId: 'workspace',
                threadId: 'thread', messageId: 'assistant', thread: { id: 'thread', clock: 1 },
                userMessage: { id: 'user', thread_id: 'thread', role: 'user', clock: 1, data: { content: 'Keep complete request' } },
                assistantMessage: { id: 'assistant', thread_id: 'thread', role: 'assistant', clock: 1, pending: true,
                    data: { content: '', generation_id: 'generation' } } },
            orMessages: [{ role: 'user', content: 'Keep complete request' }], modalities: ['text'] }))
            .rejects.toMatchObject({ code: 'ERR_CONTEXT_FULL', retryable: false, backgroundAdmissionRetryable: false });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each(['server', 'direct'] as const)('classifies provider context HTTP errors on the %s route without retrying or exposing upstream text', async (route) => {
        if (route === 'direct') localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ error: {
            code: 'context_length_exceeded', message: 'secret=upstream-private' } }, 400));
        vi.stubGlobal('fetch', fetchMock);
        await expect((async () => {
            for await (const _event of openRouterStreamWithRetry({ apiKey: 'key', model: 'model-1',
                orMessages: [{ role: 'user', content: 'Keep input' }], modalities: ['text'] })) { /* consume */ }
        })()).rejects.toMatchObject({ code: 'ERR_CONTEXT_FULL', retryable: false,
            message: 'Context full — compact, edit the request, or choose a larger supported model.' });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each(['poll', 'sse'] as const)('validates background request usage at the %s boundary without failing valid text', async (transport) => {
        const payloads = [
            { ...backgroundMeasurement, untrusted: 'drop' },
            { ...backgroundMeasurement, prompt_tokens: -1 },
            { prompt_tokens: 2, completion_tokens: 3 },
            undefined,
            { ...backgroundMeasurement, prompt_tokens: 0, completion_tokens: 0 },
        ];
        const statuses = payloads.map((usage) => ({ id: 'job-1', status: 'streaming', threadId: 'thread',
            messageId: 'assistant', model: 'model-1', chunksReceived: 1, startedAt: 1,
            content: 'answer', usage }));
        const accepted: BackgroundJobStatus[] = [];
        if (transport === 'poll') {
            const fetchMock = vi.fn();
            for (const status of statuses) fetchMock.mockResolvedValueOnce(createJsonResponse(status));
            vi.stubGlobal('fetch', fetchMock);
            for (const _status of statuses) accepted.push(await pollJobStatus('job-1'));
        } else {
            let source!: { onmessage?: (event: { data: string }) => void; close: () => void };
            class EventSourceMock extends EventTarget {
                onmessage?: (event: { data: string }) => void;
                close = vi.fn();
                constructor() { super(); source = this; }
            }
            vi.stubGlobal('EventSource', EventSourceMock);
            const onError = vi.fn();
            try {
                const stop = subscribeBackgroundJobStream({ jobId: 'job-1', onStatus: (status) => accepted.push(status), onError });
                for (const status of statuses) source.onmessage?.({ data: JSON.stringify({ event: 'status', status }) });
                expect(onError).not.toHaveBeenCalled();
                stop();
                expect(source.close).toHaveBeenCalledOnce();
            } finally { vi.unstubAllGlobals(); }
        }
        expect(accepted.map((status) => status.content)).toEqual(payloads.map(() => 'answer'));
        expect(accepted.map((status) => (status as BackgroundJobStatus & { usage?: unknown }).usage)).toEqual([
            backgroundMeasurement, undefined, undefined, undefined,
            { ...backgroundMeasurement, prompt_tokens: 0, completion_tokens: 0 },
        ]);
    });

    it.each(['server-key', 'personal-static'] as const)('sends an admitted auxiliary reply maximum through the existing %s auth route', async (route) => {
        runtimeConfigMock.public.ssrAuthEnabled = route === 'server-key';
        const fetchMock = vi.fn();
        if (route === 'personal-static') fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
        fetchMock.mockResolvedValue(createStreamResponse()); vi.stubGlobal('fetch', fetchMock);
        for await (const _event of openRouterStream({ apiKey: route === 'server-key' ? null : 'scripted', model: 'captured-model',
            orMessages: [{ role: 'user', content: 'Summary reference' }], modalities: ['text'], maxCompletionTokens: 512 })) { /* drain */ }
        const request = fetchMock.mock.calls.at(-1)!;
        expect(request[0]).toBe(route === 'server-key' ? '/api/openrouter/stream' : 'https://openrouter.ai/api/v1/chat/completions');
        expect(JSON.parse(request[1].body)).toMatchObject({ max_tokens: 512, model: 'captured-model', modalities: ['text'] });
        expect(JSON.parse(request[1].body)).not.toHaveProperty('tools'); expect(JSON.parse(request[1].body)).not.toHaveProperty('_background');
        expect(fetchMock).toHaveBeenCalledTimes(route === 'server-key' ? 1 : 2);
    });

    it('binds final usage to the actual provider payload without leaking internal provenance into the request', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse()); vi.stubGlobal('fetch', fetchMock);
        parseMock.mockImplementationOnce(async function* () {
            yield { type: 'text', text: 'Answer' };
            yield { type: 'usage', usage: { prompt_tokens: 180000, completion_tokens: 42, model: 'resolved-model', response_id: 'provider-response' } };
            yield { type: 'done' };
        });
        const events: ORStreamEvent[] = [];
        for await (const event of openRouterStream({ apiKey: 'not-in-provenance', model: 'model-1', orMessages: [{ role: 'user', content: 'Task' }], modalities: ['text'] })) events.push(event);
        const usage = events.find((event) => event.type === 'usage');
        expect(usage).toMatchObject({ requestUsage: { prompt_tokens: 180000, completion_tokens: 42, model: 'resolved-model', request_id: 'provider-response',
            prefix_message_count: 1, prefix_hash: expect.any(String), configuration_hash: expect.any(String), input_estimate_tokens: expect.any(Number) } });
        expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).not.toHaveProperty('requestUsage');
        expect(JSON.stringify(usage)).not.toContain('not-in-provenance');
        expect(events.filter((event) => event.type !== 'usage')).toEqual([{ type: 'text', text: 'Answer' }, { type: 'done' }]);
    });

    it.each(['personal', 'server'] as const)('preserves canonical auth guidance from a %s HTTP error envelope', async (owner) => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({
            error: {
                code: 'ERR_AUTH', status: 400, source: 'provider',
                credentialSource: owner, retryable: false,
                message: 'upstream token=private-token',
            },
        }, 400));
        vi.stubGlobal('fetch', fetchMock);
        let failure: unknown;
        try {
            for await (const _event of openRouterStream({
                apiKey: 'key-1', model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }],
            })) { /* consume */ }
        } catch (error) { failure = error; }

        expect(failure).toMatchObject({ code: 'ERR_AUTH', status: 400, source: 'provider', credentialSource: owner, retryable: false });
        expect(presentError(failure)).toMatchObject(owner === 'personal'
            ? { title: 'OpenRouter key rejected', action: 'update_key' }
            : { title: 'Server AI connection needs attention', action: undefined });
        expect((failure as Error).message).not.toContain('private-token');
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each(['personal', 'server'])('retains %s credential ownership on an SSE provider failure', async (owner) => {
        const input = new OpenRouterProviderError('User not found. token=secret-token', { status: 401, providerCode: 401, retryable: false });
        parseMock.mockImplementationOnce(async function* () { throw input; });
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse({ 'x-or3-credential-source': owner }));
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
        await expect((async () => {
            for await (const _event of openRouterStream({ apiKey: 'key-1', model: 'model-1', orMessages: [{ role: 'user', content: 'hi' }], modalities: ['text'] })) { /* consume */ }
        })()).rejects.toMatchObject({ status: 401, providerCode: 401, credentialSource: owner, retryable: false });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('uses server route for streaming when available', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        const events: Array<{ type: string; text?: string }> = [];

        for await (const event of openRouterStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
        })) {
            events.push(event);
        }

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/openrouter/stream',
            expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'x-or3-cloud-intent': 'mutation-incarnation-v1' }) })
        );
        expect(events).toHaveLength(1);
        expect(parseMock).toHaveBeenCalledTimes(1);
    });

    it('omits optional output modalities when a provider does not accept them', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        for await (const _event of openRouterStream({
            apiKey: 'key-1',
            model: 'text-provider/model',
            orMessages: [{ role: 'user', content: 'hi' }],
        })) {
            // drain
        }

        const request = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
        const body = JSON.parse(String(request?.body)) as Record<
            string,
            unknown
        >;
        expect(body).not.toHaveProperty('modalities');
    });

    it('hands the explicit streamed-field mode to the shared parser', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        for await (const _event of openRouterStream({
            apiKey: 'key-1',
            model: 'snapshot-provider/model',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            streamedFieldMode: 'cumulative-snapshot',
        })) {
            // drain
        }

        expect(parseMock).toHaveBeenCalledWith(expect.any(ReadableStream), {
            streamedFieldMode: 'cumulative-snapshot',
        });
    });

    it('sends reasoning effort and Anthropic cache control through the server route', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        for await (const _event of openRouterStream({
            apiKey: 'key-1',
            model: '~anthropic/claude-sonnet-latest',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            reasoning: { effort: 'high' },
        })) {
            // drain
        }

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const body = JSON.parse(String(init.body));
        expect(body.reasoning).toEqual({ effort: 'high' });
        expect(body.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('does not send cache control for non-Anthropic models', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createStreamResponse());
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        for await (const _event of openRouterStream({
            apiKey: 'key-1',
            model: '~openai/gpt-luna-latest',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
        })) {
            // drain
        }

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const body = JSON.parse(String(init.body));
        expect(body.cache_control).toBeUndefined();
    });

    it('falls back to direct OpenRouter on 404 and caches unavailability', async () => {
        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (url === '/api/openrouter/stream') {
                return Promise.resolve(
                    createJsonResponse({ error: 'missing' }, 404)
                );
            }
            return Promise.resolve(createStreamResponse());
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        const events: Array<{ type: string; text?: string }> = [];
        for await (const event of openRouterStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
        })) {
            events.push(event);
        }

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://openrouter.ai/api/v1/chat/completions',
            expect.objectContaining({ method: 'POST' })
        );
        const cached = localStorage.getItem('or3:server-route-available');
        expect(cached).toBeTruthy();
        const parsed = cached ? JSON.parse(cached) : null;
        expect(parsed?.available).toBe(false);
        expect(events).toHaveLength(1);
    });

    it.each([
        ['retries a default reply allowance once at the affordable size', null, ['4096', '2048']],
        ['keeps the credit error for an explicit reply allowance', 4096, ['4096']],
    ] as const)('direct OpenRouter %s', async (_label, requested, sizes) => {
        const refusal = () => createJsonResponse({ error: { code: 402, message:
            'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 2048.' } }, 402);
        const direct: number[] = [];
        const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
            if (url === '/api/openrouter/stream') return Promise.resolve(createJsonResponse({ error: 'missing' }, 404));
            direct.push(JSON.parse(init!.body as string).max_tokens);
            return Promise.resolve(direct.length === 1 ? refusal() : createStreamResponse());
        });
        vi.stubGlobal('fetch', fetchMock);
        const run = (async () => {
            for await (const _event of openRouterStream({ apiKey: 'key-1', model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }], modalities: ['text'],
                contextPolicy: { model: { context_length: 100_000, top_provider: { max_completion_tokens: 4096 } },
                    userMaxContextTokens: null, requestedCompletionTokens: requested, source: 'openrouter-live' } })) { /* consume */ }
        })();
        if (requested === null) await run;
        else await expect(run).rejects.toMatchObject({ code: 'ERR_CREDITS', status: 402 });
        expect(direct.map(String)).toEqual(sizes);
    });

    it.each([false, true])('preserves server route discovery after a transport failure (online=%s)', async connected => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(connected);
        const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockImplementation(async () => createStreamResponse());
        vi.stubGlobal('fetch', fetchMock);
        const consume = async () => {
            const events = [];
            for await (const event of openRouterStream({ apiKey: 'key-1', model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }], modalities: ['text'] })) events.push(event);
            return events;
        };
        if (connected) await expect(consume()).resolves.toEqual([{ type: 'text', text: 'hello' }]);
        else await expect(consume()).rejects.toMatchObject({ status: 0, retryable: true });
        expect(fetchMock).toHaveBeenCalledTimes(connected ? 2 : 1);
        expect(localStorage.getItem('or3:server-route-available')).toBeNull();
        online.mockReturnValue(true);
        await consume();
        expect(fetchMock.mock.lastCall?.[0]).toBe('/api/openrouter/stream');
        online.mockRestore();
    });

    it('does not fall back on proxy 5xx; error propagates and cache is not poisoned', async () => {
        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (url === '/api/openrouter/stream') {
                return Promise.resolve(
                    createJsonResponse({ error: 'proxy-failed' }, 500)
                );
            }
            return Promise.resolve(createStreamResponse());
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            (async () => {
                for await (const _event of openRouterStream({
                    apiKey: 'key-1',
                    model: 'model-1',
                    orMessages: [{ role: 'user', content: 'hi' }],
                    modalities: ['text'],
                })) {
                    // noop
                }
            })()
        ).rejects.toMatchObject({ status: 500, retryable: true, message: 'The service could not complete the request. Please try again later.' });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalledWith(
            'https://openrouter.ai/api/v1/chat/completions',
            expect.anything()
        );
        const cached = localStorage.getItem('or3:server-route-available');
        expect(cached).toBeFalsy();
    });

    it('requires server route in SSR mode when no client API key is available', async () => {
        runtimeConfigMock.public.ssrAuthEnabled = true;
        runtimeConfigMock.public.backgroundStreaming.enabled = false;

        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (url === '/api/openrouter/stream') {
                return Promise.resolve(
                    createJsonResponse({ error: 'missing' }, 404)
                );
            }
            return Promise.resolve(createStreamResponse());
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            (async () => {
                for await (const _event of openRouterStream({
                    model: 'model-1',
                    orMessages: [{ role: 'user', content: 'hi' }],
                    modalities: ['text'],
                })) {
                    // noop
                }
            })()
        ).rejects.toThrow('OpenRouter server route unavailable in SSR mode');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            '/api/openrouter/stream',
            expect.objectContaining({ method: 'POST' })
        );
    });

    // A provider 404 ("No endpoints found that support image input", retired
    // model, data policy) relayed by the proxy is not a missing route.
    it.each([
        ['personal key', 'key-1', false],
        ['SSR server key', undefined, true],
    ] as const)('keeps the server route for a relayed provider 404 with a %s', async (_label, apiKey, ssr) => {
        runtimeConfigMock.public.ssrAuthEnabled = ssr;
        runtimeConfigMock.public.backgroundStreaming.enabled = false;
        const fetchMock = vi.fn((url: RequestInfo | URL) => url === '/api/openrouter/stream'
            ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'ERR_UNSUPPORTED_MODEL', status: 404,
                source: 'provider', retryable: false, message: 'Choose another model and try again.' } }), {
                status: 404, headers: { 'Content-Type': 'application/json', 'X-OR3-Stream-Route': '1' } }))
            : Promise.resolve(createStreamResponse()));
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect((async () => {
            for await (const _event of openRouterStream({ apiKey, model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }], modalities: ['text'] })) { /* drain */ }
        })()).rejects.toMatchObject({ status: 404, retryable: false, message: 'Choose another model and try again.' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem('or3:server-route-available')).toBeNull();
    });

    it.each([
        { name: 'stream', stream: openRouterStream },
        { name: 'retry wrapper', stream: openRouterStreamWithRetry },
    ])('preserves a pre-header abort without fallback or replay ($name)', async ({ stream }) => {
        const controller = new AbortController();
        const fetchMock = vi.fn().mockImplementation(() => {
            controller.abort();
            return Promise.reject(new DOMException('Aborted', 'AbortError'));
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        const failure = await (async () => {
            try {
                for await (const _event of stream({
                    apiKey: 'key-1',
                    model: 'model-1',
                    orMessages: [{ role: 'user', content: 'hi' }],
                    modalities: ['text'],
                    signal: controller.signal,
                })) {
                    // drain
                }
            } catch (error) {
                return error;
            }
        })();

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).name).toBe('AbortError');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('prefers explicit enabled config over stale false cache', () => {
        runtimeConfigMock.public.backgroundStreaming.enabled = true;
        localStorage.setItem('or3:background-streaming-available', 'false');
        const enabled = isBackgroundStreamingEnabled();
        expect(enabled).toBe(true);
    });

    it('does not let a stale server-route veto beat explicit config', () => {
        runtimeConfigMock.public.backgroundStreaming.enabled = true;
        localStorage.setItem(
            'or3:server-route-available',
            JSON.stringify({ available: false, timestamp: Date.now() })
        );
        expect(isBackgroundStreamingEnabled()).toBe(true);
    });

    it('openRouterStreamWithRetry retries on 429 and yields events', async () => {
        let attempts = 0;
        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (url !== '/api/openrouter/stream') {
                return Promise.resolve(createStreamResponse());
            }
            attempts++;
            if (attempts === 1) {
                return Promise.resolve(
                    new Response(JSON.stringify({ error: 'rate-limited' }), {
                        status: 429,
                        headers: { 'Retry-After': '0' },
                    })
                );
            }
            return Promise.resolve(createStreamResponse());
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        const events: Array<{ type: string; text?: string }> = [];
        for await (const event of openRouterStreamWithRetry({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
        })) {
            events.push(event);
        }

        expect(attempts).toBe(2);
        expect(events).toHaveLength(1);
    });

    it('openRouterStreamWithRetry gives up after maxRetries', async () => {
        const fetchMock = vi.fn((url: RequestInfo | URL) => {
            if (url !== '/api/openrouter/stream') {
                return Promise.resolve(createStreamResponse());
            }
            return Promise.resolve(
                new Response(JSON.stringify({ error: 'rate-limited' }), {
                    status: 429,
                    headers: { 'Retry-After': '0' },
                })
            );
        });
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            (async () => {
                for await (const _event of openRouterStreamWithRetry({
                    apiKey: 'key-1',
                    model: 'model-1',
                    orMessages: [{ role: 'user', content: 'hi' }],
                    modalities: ['text'],
                    maxRetries: 1,
                })) {
                    // noop
                }
            })()
        ).rejects.toMatchObject({ status: 429, retryable: true, retryAfterMs: 0 });

        expect(fetchMock).toHaveBeenCalledTimes(2); // initial + 1 retry
    });
});

describe('background streaming helpers', () => {
    const startTurn = (idleTimeoutMs?: number) => startBackgroundStream({
        idleTimeoutMs,
        model: 'model-1', orMessages: [{ role: 'user', content: 'Hi' }],
        modalities: ['text'], threadId: 't1', messageId: 'm1', history: testHistory(),
    });
    it.each([['ERR_DAILY_LIMIT', '43200'], ['ERR_RATE_LIMIT', '30']])(
        'rejects %s without retry or lookup', async (code, delay) => {
            const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code } }),
                { status: 429, headers: { 'Retry-After': delay } }));
            vi.stubGlobal('fetch', fetch);
            await expect(startTurn()).rejects.toMatchObject({
                code, retryAfterMs: Number(delay) * 1000, backgroundAdmissionRetryable: false,
            });
            expect(fetch).toHaveBeenCalledOnce();
        });
    it('bounds a stalled admission error body without replaying a rate-limited turn', async () => {
        const cancel = vi.fn();
        const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), {
            status: 429, headers: { 'Retry-After': '30' },
        }));
        vi.stubGlobal('fetch', fetch);
        await expect(startTurn(25))
            .rejects.toMatchObject({ status: 429, retryAfterMs: 30_000, backgroundAdmissionRetryable: false });
        expect(cancel).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
    });
    it('preserves cancellation while reading the error body of a tracked poll', async () => {
        const controller = new AbortController();
        const body = new ReadableStream({
            pull(stream) { controller.abort(); stream.close(); },
        }, { highWaterMark: 0 });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 503 })));
        await expect(pollJobStatus('job', 0, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });
    it('still looks up an ambiguous admission when its next attempt is rate limited', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(createJsonResponse({}, 503))
            .mockResolvedValueOnce(createJsonResponse({}, 429))
            .mockResolvedValueOnce(createJsonResponse({}, 404));
        vi.stubGlobal('fetch', fetch);
        await expect(startTurn()).rejects.toMatchObject({ backgroundAdmissionUncertain: true });
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(fetch.mock.calls[2]?.[0]).toContain('/api/jobs/admission/');
    });
    it('shows the full daily wait without sleeping or retrying the foreground request', async () => {
        const fetch = vi.fn(async () => new Response('Daily limit reached', {
            status: 429, headers: { 'Retry-After': '43200' },
        }));
        vi.stubGlobal('fetch', fetch);
        runtimeConfigMock.public.ssrAuthEnabled = true;
        const stream = openRouterStreamWithRetry({ apiKey: null, model: 'model-1', orMessages: [{ role: 'user', content: 'Hi' }] });
        const failure = await stream.next().catch(error => error);
        expect(presentError(failure).message).toContain('12 hours');
        expect(fetch).toHaveBeenCalledOnce();
    });

    it.each([
        [43_187_000, '12 hours'],
        [5_000_000, '84 minutes'],
        [25_000, '25 seconds'],
        [1_000, '1 second'],
    ])('rounds a %i ms wait up to %s', (retryAfterMs, wait) => {
        expect(presentError({ status: 429, retryAfterMs }).message).toBe(`Please wait ${wait} before trying again.`);
    });

    it('sends the captured originating workspace when cancelling an early admission', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ pending: true, aborted: false }));
        vi.stubGlobal('fetch', fetchMock);
        await abortBackgroundAdmission('admission-1', 'original-workspace');
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toEqual({ admissionId: 'admission-1', workspaceId: 'original-workspace' });
        expect(new Headers(init.headers).get('x-or3-cloud-intent')).toBe('mutation-incarnation-v1');
    });

    it('sends mutation intent and JSON when stopping a known job', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ aborted: true }));
        vi.stubGlobal('fetch', fetchMock);
        expect(await abortBackgroundJob('job-1')).toBe(true);
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(new Headers(init.headers).get('x-or3-cloud-intent')).toBe('mutation-incarnation-v1');
        expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    });
    const testHistory = () => ({
        version: 1 as const,
        kind: 'new-turn' as const,
        admissionId: 'admission-1',
        generationId: 'generation-1',
        workspaceId: 'workspace-1',
        threadId: 't1',
        messageId: 'm1',
        thread: { id: 't1', clock: 1 },
        userMessage: {
            id: 'user-m1',
            thread_id: 't1',
            role: 'user',
            clock: 1,
        },
        assistantMessage: {
            id: 'm1',
            thread_id: 't1',
            role: 'assistant',
            clock: 1,
        },
    });

    it('shares capability probes across sends while isolating cancellation and retrying failures', async () => {
        clearBackgroundClientToolCapability();
        const fetchMock = vi.fn().mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(createJsonResponse({ available: true }));
        vi.stubGlobal('fetch', fetchMock);
        expect((await getBackgroundClientToolCapability()).available).toBe(false);
        const controller = new AbortController();
        const cancelled = getBackgroundClientToolCapability(controller.signal);
        const other = getBackgroundClientToolCapability();
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        expect((await other).available).toBe(true);
        expect((await getBackgroundClientToolCapability()).available).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        clearBackgroundClientToolCapability();
    });

    it('expires capability data after five minutes and isolates replacement sessions', async () => {
        clearBackgroundClientToolCapability();
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const fetchMock = vi.fn().mockImplementation(async () => createJsonResponse({ available: true }));
        vi.stubGlobal('fetch', fetchMock);
        try {
            await getBackgroundClientToolCapability();
            now.mockReturnValue(1_299_999);
            await getBackgroundClientToolCapability();
            expect(fetchMock).toHaveBeenCalledOnce();
            now.mockReturnValue(1_300_000);
            await getBackgroundClientToolCapability();
            expect(fetchMock).toHaveBeenCalledTimes(2);
            revalidatedSession = { authenticated: true, user: { id: 'new-user' }, authorizationRevision: 12,
                workspace: { id: 'workspace-2', name: 'Shared' }, role: 'editor' };
            await getBackgroundClientToolCapability();
            expect(fetchMock).toHaveBeenCalledTimes(3);
        } finally {
            revalidatedSession = null;
            clearBackgroundClientToolCapability();
            now.mockRestore();
        }
    });

    it('negotiates durable delegation separately from defaults metadata and sends both in admission', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(createJsonResponse({ available: true }))
            .mockResolvedValueOnce(createJsonResponse({ available: true, delegationDefaultsCaptureVersion: 1, durableDelegationVersion: 1, serverModelSearchVersion: 1 }))
            .mockResolvedValueOnce(createJsonResponse({ jobId: 'job-1', status: 'streaming', historyVersion: 1 }));
        vi.stubGlobal('fetch', fetchMock);
        expect(await getBackgroundClientToolCapability()).toEqual({ available: true, defaultsCapture: false, durableDelegation: false, serverModelSearch: false });
        clearBackgroundClientToolCapability();
        expect(await getBackgroundClientToolCapability()).toEqual({ available: true, defaultsCapture: true, durableDelegation: true, serverModelSearch: true });
        const instruction = { role: 'system' as const, content: [{ type: 'text' as const, text: 'Selected prompt' }] };
        await startBackgroundStream({ model: 'model-1', orMessages: [instruction, { role: 'user', content: 'Task' }],
            modalities: ['text'], threadId: 't1', messageId: 'm1', history: testHistory(),
            delegationDefaults: { version: 1, instructions: [instruction] }, durableDelegation: true });
        const request = JSON.parse(String(fetchMock.mock.calls[2]![1]!.body));
        expect(request._delegationDefaults).toEqual({ version: 1, instructions: [instruction] });
        expect(request._durableDelegation).toBe(1);
        expect(request.messages).toEqual([instruction, { role: 'user', content: 'Task' }]);
    });

    it('compresses background admission without changing its idempotency identity or messages', async () => {
        vi.stubGlobal('Blob', NodeBlob);
        runtimeConfigMock.public.gzipRequests = true;
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ jobId: 'job-1', status: 'streaming', historyVersion: 1 }));
        vi.stubGlobal('fetch', fetchMock);
        const content = 'long background message '.repeat(2500);
        await startBackgroundStream({ model: 'model-1', orMessages: [{ role: 'user', content }], modalities: ['text'],
            threadId: 't1', messageId: 'm1', admissionId: 'admission-test', history: testHistory() });
        const init = fetchMock.mock.calls[0]![1]!;
        expect(init.headers['Content-Encoding']).toBe('gzip');
        const body = JSON.parse(gunzipSync(Buffer.from(await init.body.arrayBuffer())).toString());
        expect(body._backgroundAdmissionId).toBe('admission-test');
        expect(body.messages[0].content).toBe(content);
    });

    it('stops after one definitive capacity rejection', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({
            code: 'background_capacity_exceeded', error: 'Background slots are occupied.',
        }, 429));
        vi.stubGlobal('fetch', fetchMock);
        await expect(startBackgroundStream({ model: 'model-1', orMessages: [{ role: 'user', content: 'Hi' }],
            modalities: ['text'], threadId: 't1', messageId: 'm1', history: testHistory() }))
            .rejects.toMatchObject({ backgroundAdmissionRetryable: false });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('does not retry or disable ordinary background streaming after durable delegation is refused', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ code: 'background_delegation_unsupported',
            error: 'Durable delegation is unavailable.' }, 503));
        vi.stubGlobal('fetch', fetchMock);
        await expect(startBackgroundStream({ model: 'model-1', orMessages: [{ role: 'user', content: 'Task' }],
            modalities: ['text'], threadId: 't1', messageId: 'm1', history: testHistory(), durableDelegation: true }))
            .rejects.toMatchObject({ backgroundAdmissionRetryable: false, message: 'Durable delegation is unavailable.' });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(isBackgroundStreamingEnabled(true)).toBe(true);
    });

    beforeEach(() => {
        localStorage.clear();
    });

    it('returns an accepted job even when the browser cannot cache availability', async () => {
        const fetch = vi.fn().mockResolvedValue(createJsonResponse({ jobId: 'accepted', status: 'streaming', historyVersion: 1 }));
        vi.stubGlobal('fetch', fetch);
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage full', 'QuotaExceededError');
        });
        try {
            await expect(startTurn()).resolves.toMatchObject({ jobId: 'accepted', status: 'streaming' });
            expect(fetch).toHaveBeenCalledOnce();
        } finally { write.mockRestore(); }
    });

    it('startBackgroundStream sets availability cache', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            createJsonResponse({
                jobId: 'job-1',
                status: 'streaming',
                historyVersion: 1,
            })
        );
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        const result = await startBackgroundStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            threadId: 't1',
            messageId: 'm1',
            history: testHistory(),
            streamedFieldMode: 'cumulative-snapshot',
        });

        expect(result).toMatchObject({ status: 'streaming', jobId: 'job-1' });
        expect(localStorage.getItem('or3:background-streaming-available')).toBe(
            'true'
        );
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(new Headers(init.headers).get('x-or3-cloud-intent')).toBe('mutation-incarnation-v1');
        expect(JSON.parse(String(init.body))._streamedFieldMode).toBe(
            'cumulative-snapshot'
        );
    });

    it('bounds the background-start wait before a job ID exists', async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            'fetch',
            vi.fn(() => new Promise<Response>(() => {}))
        );
        const start = startBackgroundStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            threadId: 't1',
            messageId: 'm1',
            history: testHistory(),
            responseTimeoutMs: 20,
        });
        const assertion = expect(start).rejects.toMatchObject({
            name: 'BackgroundAdmissionUncertainError',
            backgroundAdmissionUncertain: true,
            admissionId: expect.any(String),
            cause: expect.any(OpenRouterTimeoutError),
        });

        await vi.advanceTimersByTimeAsync(600);

        await assertion;
    });

    it('retries ambiguous admission with the same idempotency key', async () => {
        vi.useFakeTimers();
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                createJsonResponse({ error: 'temporary' }, 503)
            )
            .mockResolvedValueOnce(
                createJsonResponse({
                    jobId: 'job-1',
                    status: 'streaming',
                    historyVersion: 1,
                })
            );
        vi.stubGlobal('fetch', fetchMock);

        const start = startBackgroundStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            threadId: 't1',
            messageId: 'm1',
            history: testHistory(),
        });
        await vi.advanceTimersByTimeAsync(150);
        await expect(start).resolves.toMatchObject({ jobId: 'job-1' });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        const bodies = fetchMock.mock.calls.map((call) =>
            JSON.parse(String((call[1] as RequestInit).body))
        );
        expect(bodies[0]._backgroundAdmissionId).toBeTruthy();
        expect(bodies[1]._backgroundAdmissionId).toBe(
            bodies[0]._backgroundAdmissionId
        );
    });

    it.each(['same membership', 'changed workspace', 'changed role', 'changed user', 'access denied', 'signed out'] as const)(
        'waits for verified workspace scope before retrying after reconnect: %s', async mode => {
            vi.useFakeTimers();
            const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
            runtimeConfigMock.public.ssrAuthEnabled = true;
            const fetchMock = vi.fn()
                .mockImplementationOnce(async () => {
                    online.mockReturnValue(false);
                    offlineWorkspace.value = { userId: 'user-1', workspaceId: 'workspace-1', workspaceName: 'Shared', role: 'editor' };
                    throw new TypeError('Disconnected');
                })
                .mockResolvedValueOnce(createJsonResponse({ jobId: 'job-1', status: 'streaming', historyVersion: 1 }));
            vi.stubGlobal('fetch', fetchMock);
            try {
                const start = startBackgroundStream({
                    model: 'model-1', orMessages: [], modalities: ['text'], threadId: 't1', messageId: 'm1',
                    admissionId: 'reconnect-1', history: testHistory(),
                });
                const outcome = start.then(result => ({ result }), error => ({ error }));
                await vi.advanceTimersByTimeAsync(200);
                online.mockReturnValue(true);
                window.dispatchEvent(new Event('online'));
                await vi.advanceTimersByTimeAsync(0);
                expect(fetchMock).toHaveBeenCalledTimes(1);

                validatedWorkspaceAccess = mode !== 'access denied';
                revalidatedSession = mode === 'signed out' ? null : {
                    authenticated: true, user: { id: mode === 'changed user' ? 'user-2' : 'user-1' },
                    authorizationRevision: 12,
                    workspace: { id: mode === 'changed workspace' ? 'workspace-2' : 'workspace-1', name: 'Shared' },
                    role: mode === 'changed role' ? 'viewer' : 'editor',
                };
                offlineWorkspace.value = null;
                await vi.advanceTimersByTimeAsync(0);

                if (mode === 'same membership') {
                    expect(await outcome).toMatchObject({ result: { jobId: 'job-1' } });
                    expect(fetchMock).toHaveBeenCalledTimes(2);
                    const [first, retry] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
                    expect(retry._backgroundAdmissionId).toBe(first._backgroundAdmissionId);
                    expect(retry._backgroundAdmissionId).toBe('reconnect-1');
                } else {
                    expect(await outcome).toMatchObject({ error: { message: 'Workspace access changed. Refresh and try again.' } });
                    expect(fetchMock).toHaveBeenCalledTimes(1);
                }
            } finally {
                revalidatedSession = null;
                validatedWorkspaceAccess = true;
                offlineWorkspace.value = null;
                online.mockRestore();
            }
        }
    );

    it('recovers a committed admission when a retry rejects a now-missing attachment', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn()
            .mockRejectedValueOnce(new TypeError('response lost after commit'))
            .mockResolvedValueOnce(createJsonResponse({ error: 'Cloud attachment unavailable' }, 404))
            .mockResolvedValueOnce(createJsonResponse({ jobId: 'committed-job', status: 'streaming', historyVersion: 1,
                threadId: 't1', messageId: 'm1' }));
        vi.stubGlobal('fetch', fetchMock);
        const start = startBackgroundStream({ model: 'model-1', threadId: 't1', messageId: 'm1',
            admissionId: 'admission-1', history: testHistory(), orMessages: [], modalities: ['text'] });
        const assertion = expect(start).resolves.toMatchObject({ jobId: 'committed-job' });
        await vi.advanceTimersByTimeAsync(150);
        await assertion;
        expect(String(fetchMock.mock.calls[2]![0])).toContain('/api/jobs/admission/admission-1');
    });

    it('does not recover an admission into another thread or message', async () => {
        vi.useRealTimers();
        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
            if (url.startsWith('/api/jobs/admission/')) return createJsonResponse({
                jobId: 'wrong-job', status: 'streaming', historyVersion: 1,
                threadId: 'other-thread', messageId: 'm1',
            });
            throw new TypeError('response lost');
        });
        vi.stubGlobal('fetch', fetchMock);
        await expect(startBackgroundStream({
            apiKey: 'key', model: 'model-1', threadId: 't1', messageId: 'm1',
            admissionId: 'admission-1', history: testHistory(), orMessages: [], modalities: ['text'],
        })).rejects.toMatchObject({ name: 'BackgroundAdmissionUncertainError', admissionId: 'admission-1' });
    });

    it.each(['transport', 'json', 'non-json', 'shape'] as const)(
        'keeps the original admission identity uncertain after %s failure and lookup outage', async (kind) => {
            vi.useRealTimers();
            const fetchMock = vi.fn().mockImplementation(async (url: string) => {
                if (url.startsWith('/api/jobs/admission/')) return createJsonResponse({ error: 'unavailable' }, 503);
                if (kind === 'transport') throw new TypeError('response lost');
                if (kind === 'json') return new Response('{', { headers: { 'content-type': 'application/json' } });
                if (kind === 'non-json') return new Response('<html>proxy</html>');
                return createJsonResponse({ jobId: 'maybe-committed' });
            });
            vi.stubGlobal('fetch', fetchMock);
            await expect(startBackgroundStream({
                apiKey: 'key', model: 'model-1', threadId: 't1', messageId: 'm1',
                admissionId: 'admission-1', history: testHistory(), orMessages: [], modalities: ['text'],
            })).rejects.toMatchObject({ name: 'BackgroundAdmissionUncertainError',
                admissionId: 'admission-1', workspaceId: 'workspace-1', backgroundAdmissionRetryable: false });
            expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/jobs/admission/'))).toHaveLength(1);
        }
    );
    it('lets caller abort cancel background admission before a job ID exists', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(() => new Promise<Response>(() => {}))
        );
        const controller = new AbortController();
        const start = startBackgroundStream({
            apiKey: 'key-1',
            model: 'model-1',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            threadId: 't1',
            messageId: 'm1',
            history: testHistory(),
            signal: controller.signal,
        });
        const assertion = expect(start).rejects.toMatchObject({
            name: 'AbortError',
        });

        controller.abort();

        await assertion;
    });

    it.each(['streaming', 'complete', 'error', 'aborted'] as const)(
        'recovers a %s job after all start responses are lost without resubmitting', async (status) => {
            vi.useFakeTimers();
            const fetchMock = vi.fn()
                .mockRejectedValueOnce(new TypeError('Lost response'))
                .mockRejectedValueOnce(new TypeError('Lost response'))
                .mockRejectedValueOnce(new TypeError('Lost response'))
                .mockResolvedValueOnce(createJsonResponse({ jobId: 'committed-job', status,
                    threadId: 't1', messageId: 'm1', historyVersion: 1 }));
            vi.stubGlobal('fetch', fetchMock);
            const start = startBackgroundStream({ model: 'model-1', orMessages: [], modalities: ['text'],
                threadId: 't1', messageId: 'm1', admissionId: 'lost-admission', history: { ...testHistory(), admissionId: 'lost-admission' } });
            const settled = start.then(value => ({ value }), error => ({ error }));
            await vi.advanceTimersByTimeAsync(500);
            expect(await settled).toEqual({ value: { jobId: 'committed-job', status: 'streaming', historyVersion: 1 } });
            expect(fetchMock).toHaveBeenCalledTimes(4);
            expect(fetchMock.mock.calls.slice(0, 3).every(([, init]) =>
                JSON.parse(String(init.body))._backgroundAdmissionId === 'lost-admission')).toBe(true);
            const [url, init] = fetchMock.mock.calls[3]!;
            const lookup = new URL(String(url), 'http://localhost');
            expect(lookup.pathname).toBe('/api/jobs/admission/lost-admission');
            expect(Object.fromEntries(lookup.searchParams)).toMatchObject({ workspaceId: 'workspace-1', threadId: 't1', messageId: 'm1' });
            expect(init).toMatchObject({ credentials: 'include', cache: 'no-store' });
        }
    );

    it.each([
        { jobId: 'legacy', status: 'streaming', threadId: 't1', messageId: 'm1' },
        { jobId: 'other-chat', status: 'streaming', threadId: 'other', messageId: 'm1', historyVersion: 1 },
    ])('rejects an incompatible recovery response (%j)', async (recovered) => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('Lost response'))
            .mockRejectedValueOnce(new TypeError('Lost response')).mockRejectedValueOnce(new TypeError('Lost response'))
            .mockResolvedValueOnce(createJsonResponse(recovered));
        vi.stubGlobal('fetch', fetchMock);
        const assertion = expect(startBackgroundStream({ model: 'model-1', orMessages: [], modalities: ['text'],
            threadId: 't1', messageId: 'm1', history: testHistory() })).rejects.toThrow('server may still be running');
        await vi.advanceTimersByTimeAsync(500);
        await assertion;
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('startBackgroundStream sends Anthropic cache control', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            createJsonResponse({
                jobId: 'job-1',
                status: 'streaming',
                historyVersion: 1,
            })
        );
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await startBackgroundStream({
            apiKey: 'key-1',
            model: 'anthropic/claude-sonnet-latest',
            orMessages: [{ role: 'user', content: 'hi' }],
            modalities: ['text'],
            threadId: 't1',
            messageId: 'm1',
            history: testHistory(),
        });

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const body = JSON.parse(String(init.body));
        expect(body.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('startBackgroundStream caches unavailability on 404', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse({ error: 'nope' }, 404));
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            startBackgroundStream({
                apiKey: 'key-1',
                model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }],
                modalities: ['text'],
                threadId: 't1',
                messageId: 'm1',
                history: testHistory(),
            })
        ).rejects.toMatchObject({ status: 404, retryable: false, message: 'This item could not be found. Refresh and check that it still exists.' });

        expect(localStorage.getItem('or3:background-streaming-available')).toBe(
            'false'
        );
        const cached = localStorage.getItem('or3:server-route-available');
        const parsed = cached ? JSON.parse(cached) : null;
        expect(parsed?.available).toBe(false);
    });

    it.each([
        [undefined, null],
        [0, '0'],
        [12.8, '12'],
        [-1, null],
        [Infinity, null],
        [NaN, null],
    ] as const)(
        'sends a valid reasoning cursor independently of the answer cursor (%s)',
        async (reasoningOffset, expected) => {
            const fetchMock = vi.fn().mockResolvedValue(createJsonResponse({ status: 'streaming' }));
            vi.stubGlobal('fetch', fetchMock);
            const controller = new AbortController();
            await pollJobStatus('job-1', 42, controller.signal, 3, reasoningOffset);
            const url = new URL(fetchMock.mock.calls[0]![0], 'https://or3.test');
            expect(url.searchParams.get('offset')).toBe('42');
            expect(url.searchParams.get('attempt')).toBe('3');
            expect(url.searchParams.get('reasoning_offset')).toBe(expected);
        }
    );

    it.each([
        [429, 'rate_limit', true],
        [503, 'server', true],
        [404, 'not_found', true],
        [401, 'auth', true],
        [400, 'protocol', false],
    ] as const)(
        'classifies poll HTTP %s as %s',
        async (status, kind, retryable) => {
            const fetchMock = vi.fn().mockResolvedValue(
                new Response(JSON.stringify({ error: 'poll failed' }), {
                    status,
                    headers: {
                        'Content-Type': 'application/json',
                        'Retry-After': '2',
                    },
                })
            );
            (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

            const failure = await pollJobStatus('job-1').catch(
                (error) => error
            );

            expect(failure).toBeInstanceOf(BackgroundJobPollError);
            expect(failure).toMatchObject({
                kind,
                retryable,
                statusCode: status,
            });
            if (status === 429) expect(failure.retryAfterMs).toBe(2_000);
        }
    );

    it('preserves uncertain admission after non-JSON start and failed recovery instead of switching modes', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response('data: some-sse-payload\n\n', {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            })
        );
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            startBackgroundStream({
                apiKey: 'key-1',
                model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }],
                modalities: ['text'],
                threadId: 't1',
                messageId: 'm1',
                history: testHistory(),
            })
        ).rejects.toMatchObject({ backgroundAdmissionRetryable: false, backgroundAdmissionUncertain: true, admissionId: expect.any(String) });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('treats a background capability rejection as terminal and disables the session', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            createJsonResponse(
                {
                    error: 'Background streaming is not enabled on this server',
                    code: 'background_streaming_disabled',
                },
                503
            )
        );
        (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

        await expect(
            startBackgroundStream({
                apiKey: 'key-1',
                model: 'model-1',
                orMessages: [{ role: 'user', content: 'hi' }],
                modalities: ['text'],
                threadId: 't1',
                messageId: 'm1',
                history: testHistory(),
            })
        ).rejects.toMatchObject({
            backgroundAdmissionRetryable: false,
            backgroundCapabilityDisabled: true,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(isBackgroundStreamingEnabled(true)).toBe(false);
    });

    it('classifies a rejected poll fetch as retryable transport failure', async () => {
        (globalThis as unknown as { fetch: unknown }).fetch = vi
            .fn()
            .mockRejectedValue(new TypeError('offline'));

        const failure = await pollJobStatus('job-1').catch((error) => error);

        expect(failure).toBeInstanceOf(BackgroundJobPollError);
        expect(failure).toMatchObject({ kind: 'transport', retryable: true });
    });

    it('classifies malformed poll JSON as non-retryable protocol failure', async () => {
        (globalThis as unknown as { fetch: unknown }).fetch = vi
            .fn()
            .mockResolvedValue(
                new Response('not-json', {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
            );

        const failure = await pollJobStatus('job-1').catch((error) => error);

        expect(failure).toBeInstanceOf(BackgroundJobPollError);
        expect(failure).toMatchObject({ kind: 'protocol', retryable: false });
    });

    it('classifies a structurally invalid poll payload as protocol failure', async () => {
        (globalThis as unknown as { fetch: unknown }).fetch = vi
            .fn()
            .mockResolvedValue(createJsonResponse({ nope: true }));

        const failure = await pollJobStatus('job-1').catch((error) => error);

        expect(failure).toBeInstanceOf(BackgroundJobPollError);
        expect(failure).toMatchObject({ kind: 'protocol', retryable: false });
    });

});
