import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setResponseHeader, type H3Event } from 'h3';
import { checkAndRecordLlmRequest } from '../../../utils/llm/rate-limiter';
import { isSsrAuthEnabled } from '../../../utils/auth/is-ssr-auth-enabled';
import type { ToolDefinition } from '~/utils/chat/types';
import { registerServerTool, unregisterServerTool } from '../../../utils/chat/tool-registry';
import { clearOpenRouterModelCache, resolveServerContextPolicy, warmOpenRouterCatalog } from '../../../utils/chat/context-admission';
import { estimateChatRequest } from '~~/shared/chat/context-budget';
import { countTokensApprox } from '~/utils/chat/tokens';

const readBodyMock = vi.fn();
const getHeaderMock = vi.fn();
const setResponseStatusMock = vi.fn();
const sendStreamMock = vi.fn((_event, stream) => stream);
const resolveSessionContextMock = vi.fn();
const requireCanMock = vi.fn();
const startBackgroundStreamMock = vi.fn();
const monitorForegroundStreamForClientMock = vi.fn((params) => params.stream);
const backgroundStreamingAvailableMock = vi.fn();
const catalogBoundary = vi.hoisted(() => ({ capacity: 1_000_000, calls: 0, unreachable: false }));
const bodyReader = vi.hoisted(() => ({ useActual: false }));

vi.mock('~~/shared/openrouter', async (original) => ({
    ...await original<typeof import('~~/shared/openrouter')>(),
    createOpenRouterClient: () => ({ models: { list: async () => ({
        async *[Symbol.asyncIterator]() {
            catalogBoundary.calls++;
            if (catalogBoundary.unreachable) throw Object.assign(new Error('Unable to make request'), { name: 'ConnectionError' });
            // The selected record is on a later SDK page.
            for (const id of ['unrelated/model', 'test/model']) yield { result: { data: [{
                id, name: id, canonicalSlug: id, contextLength: catalogBoundary.capacity,
                architecture: { inputModalities: ['text'], outputModalities: ['text'] },
                topProvider: { contextLength: catalogBoundary.capacity, maxCompletionTokens: 4096, isModerated: false },
                pricing: { prompt: '0', completion: '0' }, supportedParameters: ['tools'],
            }] } };
        },
    }) } }),
}));

vi.mock('#imports', () => ({ useRuntimeConfig: () => runtimeConfig }));
// Memory routes read the workspace fast model; the default keeps them on OpenRouter.
vi.mock('../../../admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => ({ get: async () => undefined }) }));

// Most tests feed bodies through `readBodyMock`. Tests that need real stream
// and size semantics switch to the production bounded reader.
vi.mock('../../../utils/security/limited-json-body', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../utils/security/limited-json-body')>();
    return {
        ...actual,
        readLimitedJsonBody: (event: H3Event, maxBytes?: number, options?: { allowGzip?: boolean }) =>
            bodyReader.useActual
                ? actual.readLimitedJsonBody(event, maxBytes, options)
                : readBodyMock(event, maxBytes),
    };
});

vi.mock('h3', async (importOriginal) => ({
    ...await importOriginal<typeof import('h3')>(),
    defineEventHandler: (handler: unknown) => handler,
    getRequestIP: vi.fn(() => '127.0.0.1'),
    setResponseHeader: vi.fn(),
}));

vi.mock('../../../auth/session', () => ({
    resolveSessionContext: resolveSessionContextMock,
}));

vi.mock('../../../auth/can', () => ({
    requireCan: requireCanMock,
}));

vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: vi.fn(() => true),
}));

vi.mock('../../../utils/llm/rate-limiter', () => ({
    checkAndRecordLlmRequest: vi.fn(),
    admitLlmUpload: vi.fn(() => ({ allowed: true, remaining: 1 })),
}));

vi.mock('../../../utils/rate-limit/store', () => ({
    getRateLimitProvider: vi.fn(() => null),
}));

vi.mock('../../../utils/net/request-identity', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../utils/net/request-identity')>(),
    getClientIp: vi.fn(() => '127.0.0.1'),
    getProxyRequestProtocol: vi.fn(() => 'https'),
    normalizeProxyTrustConfig: vi.fn(() => ({ trustProxy: false })),
}));

vi.mock('~~/shared/openrouter/url', async (original) => ({
    ...await original<typeof import('~~/shared/openrouter/url')>(),
    getOpenRouterChatCompletionsUrl: vi.fn(
        () => 'https://openrouter.test/api/v1/chat/completions'
    ),
}));

vi.mock('../../../utils/background-jobs/stream-handler', () => ({
    isBackgroundModeRequest: (body: Record<string, unknown>) =>
        body._background === true,
    validateBackgroundParams: vi.fn(() => ({
        valid: true,
        threadId: 'thread-1',
        messageId: 'message-1',
    })),
    startBackgroundStream: startBackgroundStreamMock,
    isBackgroundStreamingAvailable: () => backgroundStreamingAvailableMock(),
}));

vi.mock('../../../utils/webhooks/foreground-stream-monitor', () => ({
    monitorForegroundStreamForClient: monitorForegroundStreamForClientMock,
}));

let handler: (event: H3Event) => Promise<unknown>;
let runtimeConfig: Record<string, unknown>;

/** The outgoing response: it, not the already-consumed request, reports a client disconnect. */
function makeResponse() {
    return Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
}

function makeEvent(headers: Record<string, string> = {}, res = makeResponse()): H3Event {
    return {
        method: 'POST',
        context: {},
        node: {
            req: {
                headers: { host: 'chat.test', origin: 'https://chat.test', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation', ...headers },
                socket: { remoteAddress: '127.0.0.1' },
                on: vi.fn(),
                off: vi.fn(),
            },
            res,
        },
    } as unknown as H3Event;
}

/** An event whose request body arrives as a real Node-style chunk stream. */
function makeStreamedEvent(chunks: Buffer[], headers: Record<string, string> = {}): H3Event {
    const event = makeEvent({ 'x-or3-openrouter-key': 'caller-key', ...headers });
    (event.node.req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
        for (const chunk of chunks) yield chunk;
    };
    return event;
}

function forbidden(statusCode: number): Error & { statusCode: number } {
    const error = new Error(statusCode === 401 ? 'Unauthorized' : 'Forbidden') as Error & {
        statusCode: number;
    };
    error.statusCode = statusCode;
    return error;
}

beforeAll(async () => {
    vi.stubGlobal('defineEventHandler', (value: unknown) => value);
    vi.stubGlobal('readBody', readBodyMock);
    vi.stubGlobal('getHeader', getHeaderMock);
    vi.stubGlobal('setResponseStatus', setResponseStatusMock);
    vi.stubGlobal('setHeader', vi.fn());
    vi.stubGlobal('sendStream', sendStreamMock);
    vi.stubGlobal('useRuntimeConfig', () => runtimeConfig);

    const mod = await import('../stream.post');
    handler = mod.default as (event: H3Event) => Promise<unknown>;
});

describe('POST /api/openrouter/stream credential authorization', () => {
    beforeEach(() => {
        clearOpenRouterModelCache();
        catalogBoundary.capacity = 1_000_000; catalogBoundary.calls = 0; catalogBoundary.unreachable = false;
        bodyReader.useActual = false;
        vi.unstubAllGlobals();
        vi.stubGlobal('defineEventHandler', (value: unknown) => value);
        vi.stubGlobal('readBody', readBodyMock);
        vi.stubGlobal('getHeader', getHeaderMock);
        vi.stubGlobal('setResponseStatus', setResponseStatusMock);
        vi.stubGlobal('setHeader', vi.fn());
        vi.stubGlobal('sendStream', sendStreamMock);
        vi.stubGlobal('useRuntimeConfig', () => runtimeConfig);

        runtimeConfig = {
            openrouterApiKey: 'managed-key',
            openrouterBaseUrl: 'https://openrouter.test/api/v1',
            openrouterAllowUserOverride: true,
            openrouterRequireUserKey: false,
            public: {},
            limits: {
                enabled: false,
                requestsPerMinute: 0,
                maxMessagesPerDay: 0,
            },
            security: { proxy: {}, allowedOrigins: [] },
        };
        readBodyMock.mockReset().mockResolvedValue({ model: 'test/model' });
        getHeaderMock.mockReset().mockImplementation(
            (event: H3Event, name: string) =>
                (event.node.req.headers as Record<string, string | undefined>)[
                    name.toLowerCase()
                ]
        );
        setResponseStatusMock.mockReset();
        sendStreamMock.mockClear();
        resolveSessionContextMock.mockReset().mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'workspace-1' },
            role: 'editor',
        });
        requireCanMock.mockReset();
        startBackgroundStreamMock.mockReset().mockResolvedValue({
            jobId: 'job-1',
            status: 'streaming',
        });
        monitorForegroundStreamForClientMock.mockReset().mockImplementation(
            (params) => params.stream
        );
        backgroundStreamingAvailableMock.mockReset().mockReturnValue(true);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                new Response('data: [DONE]\n\n', {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                })
            )
        );
    });

    it('reuses live capacity across model switches within the same credential and endpoint', async () => {
        const request = (model: string, key = 'fixture-a', url = 'https://router.example/v1') =>
            resolveServerContextPolicy({ model, messages: [], _context: { version: 1 } }, key, url);
        await request('test/model');
        await request('unrelated/model:online');
        expect(catalogBoundary.calls).toBe(1);
        await request('test/model', 'fixture-b');
        await request('test/model', 'fixture-a', 'https://second.example/v1');
        expect(catalogBoundary.calls).toBe(3);
        await request('unrelated/model');
        expect(catalogBoundary.calls).toBe(3);
        await expect(request('new/model')).rejects.toBeDefined();
        await expect(request('new/model')).rejects.toBeDefined();
        expect(catalogBoundary.calls).toBe(5);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
        try {
            catalogBoundary.capacity = 8000;
            expect((await request('test/model'))?.model.context_length).toBe(1_000_000);
            await vi.waitFor(async () => expect((await request('test/model'))?.model.context_length).toBe(8000));
            expect(catalogBoundary.calls).toBe(6);
        } finally { clock.mockRestore(); }
    });

    it('shares a cold lookup with warmup and isolates a cancelled reader', async () => {
        const controller = new AbortController();
        const body = { model: 'test/model', messages: [], _context: { version: 1 } };
        const warm = warmOpenRouterCatalog('fixture');
        const cancelled = resolveServerContextPolicy(body, 'fixture', undefined, controller.signal);
        const active = resolveServerContextPolicy(body, 'fixture');
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        await warm;
        expect((await active)?.model.context_length).toBe(1_000_000);
        expect(catalogBoundary.calls).toBe(1);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_601_000);
        try {
            catalogBoundary.unreachable = true;
            await expect(resolveServerContextPolicy(body, 'fixture')).rejects.toMatchObject({ status: 502 });
        } finally { clock.mockRestore(); }
    });

    it('discards in-flight catalog results after the cache is cleared', async () => {
        const body = { model: 'test/model', messages: [], _context: { version: 1 } };
        const pending = resolveServerContextPolicy(body, 'fixture');
        clearOpenRouterModelCache();
        await expect(pending).rejects.toBeDefined();
        catalogBoundary.capacity = 5000;
        expect((await resolveServerContextPolicy(body, 'fixture'))?.model.context_length).toBe(5000);
        expect(catalogBoundary.calls).toBe(2);
    });

    it('uses the direct OpenAI catalog once when switching between authorized direct models', async () => {
        const list = vi.fn(async () => Response.json({ data: [{ id: 'gpt-6-luna' }, { id: 'gpt-6.1-sol' }] }));
        vi.stubGlobal('fetch', list);
        for (const model of ['@openai/gpt-6-luna', '@openai/gpt-6.1-sol', '@openai/gpt-6-luna']) {
            const policy = await resolveServerContextPolicy({ model, messages: [], _context: { version: 1 } }, 'fixture');
            expect(policy?.model.context_length).toBeGreaterThan(0);
        }
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('rejects an oversized native envelope using independent catalog capacity instead of forged client facts', async () => {
        catalogBoundary.capacity = 100;
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true,
            messages: [{ role: 'user', content: 'Keep every source turn. '.repeat(100) }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null,
                model_context_tokens: 9_000_000 } });
        const res = makeResponse();
        expect(await handler(makeEvent({}, res))).toMatchObject({ code: 'context_full', retryable: false });
        expect(res.listenerCount('close')).toBe(0);
        expect(catalogBoundary.calls).toBe(1); expect(fetch).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('keeps unknown server capacity explicit and recoverable without an application fallback', async () => {
        catalogBoundary.capacity = 0;
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'Draft' }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        expect(await handler(makeEvent())).toMatchObject({ code: 'model_metadata_unavailable', retryable: false });
        expect(fetch).not.toHaveBeenCalled(); expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('reports an unreachable model catalog as a provider outage, not a model choice problem', async () => {
        catalogBoundary.unreachable = true;
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'Draft' }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        expect(await handler(makeEvent())).toMatchObject({ error: { code: 'ERR_PROVIDER', status: 502, source: 'provider' } });
        expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), 502);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('strips the native context envelope while preserving full provider messages and default reply capacity', async () => {
        const text = 'Source text '.repeat(50_000);
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: text }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        await handler(makeEvent());
        expect(fetch).toHaveBeenCalledOnce();
        const body = JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string);
        expect(body.model).toBe('test/model'); expect(body.max_tokens).toBe(4096);
        expect(body.messages).toHaveLength(1); expect(body.messages[0].content === text).toBe(true);
        expect(body).not.toHaveProperty('_context'); expect(catalogBoundary.calls).toBe(1);
    });

    it('converts a saved online model to server-side web search when proxying', async () => {
        readBodyMock.mockResolvedValue({ model: 'test/model:online', stream: true,
            messages: [{ role: 'user', content: 'Question' }] });
        await handler(makeEvent());
        expect(fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string)).toMatchObject({
            model: 'test/model', tools: [{ type: 'openrouter:web_search' }],
        });
    });

    it('counts the Online provider tool in independent server admission', async () => {
        const messages = [{ role: 'user', content: 'Question' }];
        const estimate = await estimateChatRequest({ model: 'test/model', messages,
            tools: [{ type: 'openrouter:web_search' }],
            configuration: { model: 'test/model', stream: true, max_tokens: 1 }, countText: countTokensApprox });
        readBodyMock.mockResolvedValue({ model: 'test/model:online', stream: true, max_tokens: 1, messages,
            _context: { version: 1, user_max_context_tokens: estimate.input_tokens, requested_completion_tokens: 1 } });
        expect(await handler(makeEvent())).toMatchObject({ code: 'context_full', retryable: false });
        expect(fetch).not.toHaveBeenCalled();
    });

    // OpenRouter reserves credit for max_tokens. The default allowance is the
    // model's whole output window, which a small balance cannot reserve.
    const creditRefusal = (affordable: number) => new Response(JSON.stringify({ error: { code: 402, message:
        `This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford ${affordable}. To increase, visit https://openrouter.ai/settings/keys` } }),
        { status: 402, headers: { 'Content-Type': 'application/json' } });
    const stream = () => new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

    it('retries a default reply allowance once at the size the key can afford', async () => {
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'Say hi' }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(creditRefusal(2048)).mockResolvedValueOnce(stream()));
        await handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }));
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string).max_tokens).toBe(4096);
        expect(JSON.parse(vi.mocked(fetch).mock.calls[1]![1]!.body as string).max_tokens).toBe(2048);
        expect(sendStreamMock).toHaveBeenCalledOnce();
    });

    it.each([
        ['an explicit reply allowance', 4096, 2048],
        ['a balance below a useful reply', null, 100],
    ] as const)('keeps the credit error for %s', async (_label, requested, affordable) => {
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'Say hi' }],
            ...(requested ? { max_tokens: requested } : {}),
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: requested } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(creditRefusal(affordable)).mockResolvedValueOnce(stream()));
        await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }))).resolves.toMatchObject({
            error: { code: 'ERR_CREDITS', status: 402, retryable: false } });
        expect(fetch).toHaveBeenCalledOnce();
        expect(sendStreamMock).not.toHaveBeenCalled();
    });

    // Arrives steadily, so no idle timer fires. It stops at 8 MiB only to end an unbounded read.
    it.each([402, 500])('bounds an endless %i refusal without resending', async (status) => {
        // The affordable size is up front: reading it from an abusive body must not resend.
        const head = new TextEncoder().encode('fewer max_tokens, can only afford 2048. ');
        const filler = new Uint8Array(16 * 1024).fill(32);
        let pulled = 0; let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (pulled >= 8 * 1024 * 1024) return controller.close();
                const chunk = pulled ? filler : head;
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
            },
            cancel() { cancelled = true; },
        }, { highWaterMark: 0 });
        readBodyMock.mockResolvedValue({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'Draft' }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
        expect(await handler(makeEvent())).toMatchObject({ error: { status, source: 'provider',
            ...(status === 402 ? { code: 'ERR_CREDITS' } : {}) } });
        expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), status);
        expect(fetch).toHaveBeenCalledOnce();
        expect(cancelled).toBe(true);
        expect(pulled).toBeLessThanOrEqual(128 * 1024);
    });

    it('rejects background context overflow before durable job admission', async () => {
        readBodyMock.mockResolvedValue({ model: 'test/model', messages: [{ role: 'user', content: 'full source '.repeat(100) }],
            _background: true, _threadId: 'thread-1', _messageId: 'message-1',
            _context: { version: 1, user_max_context_tokens: 100, requested_completion_tokens: null } });
        expect(await handler(makeEvent())).toMatchObject({ code: 'context_full', retryable: false });
        expect(fetch).not.toHaveBeenCalled(); expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, 'invalid'])('rejects malformed provider reply maximum %s even when the native envelope requests the default', async (max_tokens) => {
        readBodyMock.mockResolvedValue({ model: 'test/model', max_tokens, messages: [{ role: 'user', content: 'Draft' }],
            _context: { version: 1, user_max_context_tokens: null, requested_completion_tokens: null } });
        expect(await handler(makeEvent())).toMatchObject({ code: 'invalid_output_limit', retryable: false });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('passes only canonical captured choices into durable background admission', async () => {
        readBodyMock.mockResolvedValue({ model: 'test/model', messages: [{ role: 'user', content: 'Draft' }],
            _background: true, _threadId: 'thread-1', _messageId: 'message-1',
            _context: { version: 1, user_max_context_tokens: 500, requested_completion_tokens: 100,
                model_context_tokens: 9_000_000, forged_configuration: 'discard' } });
        expect(await handler(makeEvent())).toMatchObject({ jobId: 'job-1' });
        expect(startBackgroundStreamMock.mock.calls[0]?.[0].body._context)
            .toEqual({ version: 1, user_max_context_tokens: 500, requested_completion_tokens: 100 });
    });

    it('rejects anonymous use of the managed key before contacting OpenRouter', async () => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });
        requireCanMock.mockImplementation(() => {
            throw forbidden(401);
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 401,
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('rejects viewer use of the managed key before contacting OpenRouter', async () => {
        resolveSessionContextMock.mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'workspace-1' },
            role: 'viewer',
        });
        requireCanMock.mockImplementation(() => {
            throw forbidden(403);
        });

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('rejects Cloud guest credentials before contacting OpenRouter', async () => {
        runtimeConfig.openrouterApiKey = 'managed-key';
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });
        await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key', host: 'chat.test' }))).rejects.toMatchObject({ statusCode: 401 });
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([400, 401, 403, 503])('does not charge rejected background requests (%i)', async status => {
        const { validateBackgroundParams } = await import('../../../utils/background-jobs/stream-handler');
        const { getRateLimitProvider } = await import('../../../utils/rate-limit/store');
        const attachments = await import('../../../utils/chat/cloud-attachments');
        const resolve = vi.spyOn(attachments, 'resolveCloudAttachments');
        vi.mocked(checkAndRecordLlmRequest).mockClear();
        vi.mocked(getRateLimitProvider).mockClear();
        runtimeConfig.limits = { enabled: true, requestsPerMinute: 5, maxMessagesPerDay: 10 };
        readBodyMock.mockResolvedValue({ model: 'test/model', _background: true });
        if (status === 400) vi.mocked(validateBackgroundParams).mockReturnValueOnce({ valid: false, error: 'Invalid IDs' });
        if (status === 401) resolveSessionContextMock.mockResolvedValue({ authenticated: false });
        if (status === 403) requireCanMock.mockImplementation(() => { throw forbidden(403); });
        if (status === 503) backgroundStreamingAvailableMock.mockReturnValue(false);
        try {
            if (status === 401 || status === 403) await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: status });
            else {
                await handler(makeEvent());
                expect(setResponseStatusMock).toHaveBeenCalledWith(expect.anything(), status);
            }
            expect(checkAndRecordLlmRequest).not.toHaveBeenCalled();
            expect(getRateLimitProvider).not.toHaveBeenCalled();
            expect(resolve).not.toHaveBeenCalled();
        } finally { resolve.mockRestore(); }
    });

    it('returns the server daily limit and refuses dispatch even with client turn metadata', async () => {
        const { getRateLimitProvider } = await import('../../../utils/rate-limit/store');
        const checkAndRecord = vi.fn().mockResolvedValue({ allowed: false, remaining: 0, retryAfterMs: 43200000 });
        vi.mocked(getRateLimitProvider).mockReturnValueOnce({ checkAndRecord } as never);
        runtimeConfig.limits = { enabled: true, requestsPerMinute: 0, maxMessagesPerDay: 10 };
        readBodyMock.mockResolvedValue({ model: 'test/model', _background: true,
            _threadId: 'thread-1', _messageId: 'message-1', _iteration: 2 });
        await expect(handler(makeEvent())).resolves.toMatchObject({
            error: { code: 'ERR_DAILY_LIMIT', status: 429, retryAfterMs: 43200000 },
        });
        expect(checkAndRecord).toHaveBeenCalledOnce();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('redacts unexpected background admission failures and correlates the log', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            readBodyMock.mockResolvedValue({ model: 'test/model', _background: true, _threadId: 'thread-1', _messageId: 'message-1' });
            startBackgroundStreamMock.mockRejectedValueOnce(new TypeError('fetch failed', {
                cause: Object.assign(new Error('secret-host'), { code: 'ECONNREFUSED' }) }));
            const result = await handler(makeEvent());
            expect(result).toMatchObject({ error: { status: 500 } });
            expect(log).toHaveBeenCalledWith(expect.objectContaining({ status: 500, provider: 'openrouter', requestId: expect.any(String), errorCode: 'ECONNREFUSED' }));
            expect(JSON.stringify([result, log.mock.calls])).not.toContain('secret-host');
        } finally { log.mockRestore(); }
    });

    it('requires workspace.write before starting background work', async () => {
        readBodyMock.mockResolvedValue({
            model: 'test/model',
            _background: true,
            _threadId: 'thread-1',
            _messageId: 'message-1',
        });
        resolveSessionContextMock.mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'workspace-1' },
            role: 'viewer',
        });
        requireCanMock.mockImplementation(() => {
            throw forbidden(403);
        });

        await expect(
            handler(
                makeEvent({
                    'x-or3-openrouter-key': 'caller-key',
                    host: 'chat.test',
                })
            )
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('passes the managed key to background work for an authorized writer', async () => {
        readBodyMock.mockResolvedValue({
            model: 'test/model',
            _background: true,
            _threadId: 'thread-1',
            _messageId: 'message-1',
        });

        await expect(handler(makeEvent({ host: 'chat.test' }))).resolves.toEqual({
            jobId: 'job-1',
            status: 'streaming',
        });
        expect(requireCanMock).toHaveBeenCalledWith(
            expect.objectContaining({ role: 'editor' }),
            'workspace.write',
            { kind: 'workspace', id: 'workspace-1' }
        );
        expect(startBackgroundStreamMock).toHaveBeenCalledWith(
            expect.objectContaining({
                apiKey: 'managed-key',
                workspaceId: 'workspace-1',
            })
        );
    });

    it('rejects malformed tool schemas before contacting the provider', async () => {
        readBodyMock.mockResolvedValue({
            model: 'test/model',
            tools: [{
                type: 'function',
                function: {
                    name: 'bad_schema',
                    description: 'bad',
                    parameters: {
                        type: 'object',
                        properties: { value: { type: 'not-a-real-type' } },
                    },
                },
            }],
        });

        await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' })))
            .resolves.toMatchObject({ error: expect.stringContaining('Invalid JSON Schema') });
        expect(setResponseStatusMock).toHaveBeenCalledWith(expect.anything(), 400);
        expect(fetch).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('rejects mismatched background server definitions before provider invocation', async () => {
        const registered: ToolDefinition = {
            type: 'function',
            function: {
                name: 'boundary_tool',
                description: 'registered definition',
                parameters: { type: 'object', properties: {} },
            },
            runtime: 'server',
        };
        registerServerTool(registered, () => 'nope', { override: true });
        const requested = structuredClone(registered);
        requested.function.description = 'tampered definition';
        readBodyMock.mockResolvedValue({
            model: 'test/model',
            _background: true,
            _threadId: 'thread-1',
            _messageId: 'message-1',
            _toolRuntime: { boundary_tool: 'server' },
            tools: [requested],
        });

        try {
            await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' })))
                .resolves.toMatchObject({ error: expect.stringContaining('does not match') });
            expect(setResponseStatusMock).toHaveBeenCalledWith(expect.anything(), 400);
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
            expect(fetch).not.toHaveBeenCalled();
        } finally {
            unregisterServerTool('boundary_tool');
        }
    });

    it('marks a relayed provider 404 as a route response with model guidance', async () => {
        const setHeaderMock = vi.fn(); vi.stubGlobal('setHeader', setHeaderMock);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 404,
            message: 'No endpoints found that support image input' } }), { status: 404, headers: { 'Content-Type': 'application/json' } })));

        const res = makeResponse();
        await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res))).resolves.toMatchObject({
            error: { code: 'ERR_UNSUPPORTED_MODEL', status: 404, source: 'provider', retryable: false,
                message: 'Choose another model and try again.' } });
        expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), 404);
        expect(setHeaderMock).toHaveBeenCalledWith(expect.anything(), 'X-OR3-Stream-Route', '1');
        expect(res.listenerCount('close')).toBe(0);
    });

    it('isolates a transient OpenRouter network outage and serves the next request', async () => {
        const fetchMock = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('network partition'))
            .mockResolvedValueOnce(
                new Response('data: [DONE]\n\n', {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                })
            );
        vi.stubGlobal('fetch', fetchMock);

        const res = makeResponse();
        await expect(
            handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res))
        ).resolves.toMatchObject({ error: { code: 'ERR_PROVIDER', status: 502, source: 'provider', retryable: true, message: 'The AI provider could not complete the request. Please try again later.' } });
        expect(setResponseStatusMock).toHaveBeenLastCalledWith(
            expect.anything(),
            502
        );
        expect(res.listenerCount('close')).toBe(0);

        await handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }));
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(sendStreamMock).toHaveBeenCalledTimes(1);
    });

    it.each([
        { label: 'simple cross-origin body', origin: 'https://untrusted.example.test', intent: false, callerKey: false, trusted: false, status: 403 },
        { label: 'untrusted origin with intent', origin: 'https://untrusted.example.test', intent: true, callerKey: false, trusted: false, status: 403 },
        { label: 'same-origin managed request', origin: 'https://chat.example.test', intent: true, callerKey: false, trusted: false, status: 200 },
        { label: 'configured browser origin', origin: 'https://trusted.example.test', intent: true, callerKey: false, trusted: true, status: 200 },
        { label: 'Cloud originless guest is refused', origin: '', intent: false, callerKey: true, trusted: false, status: 403 },
    ])('enforces mutation protection without breaking $label', async ({ origin, intent, callerKey, trusted, status }) => {
        const h3 = await vi.importActual<typeof import('h3')>('h3');
        const auth = await vi.importActual<typeof import('../../../auth/can')>('../../../auth/can');
        requireCanMock.mockImplementation(auth.requireCan);
        if (callerKey) resolveSessionContextMock.mockResolvedValue({ authenticated: false });
        if (trusted) runtimeConfig.security = { proxy: {}, allowedOrigins: [origin] };
        bodyReader.useActual = true;
        vi.stubGlobal('readBody', h3.readBody);
        vi.stubGlobal('getHeader', h3.getHeader);
        vi.stubGlobal('setResponseStatus', h3.setResponseStatus);
        vi.stubGlobal('setHeader', h3.setHeader);
        vi.stubGlobal('sendStream', h3.sendStream);
        const app = h3.createApp().use('/api/openrouter/stream', h3.defineEventHandler(handler));
        const headers: Record<string, string> = { host: 'chat.example.test' };
        if (origin) { headers.origin = origin; headers.cookie = 'or3-auth=test-session'; }
        if (intent) { headers['x-or3-cloud-intent'] = 'mutation'; headers['content-type'] = 'application/json'; }
        if (callerKey) headers['x-or3-openrouter-key'] = 'personal-key';
        const request = new Request('https://chat.example.test/api/openrouter/stream', {
            method: 'POST', headers,
            // A byte-array fetch body sends no implicit Content-Type or CORS preflight.
            body: new TextEncoder().encode(JSON.stringify({
                model: 'test/model', messages: [{ role: 'user', content: 'hello' }], stream: true,
            })),
        });
        const response = await h3.toWebHandler(app)(request);
        await response.text();
        expect(response.status).toBe(status);
        if (status === 403) expect(fetch).not.toHaveBeenCalled();
        else expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            headers: expect.objectContaining({ Authorization: `Bearer ${callerKey ? 'personal-key' : 'managed-key'}` }),
        }));
    });

    it('rejects a durable delegation request that does not request background execution', async () => {
        readBodyMock.mockResolvedValue({ model: 'test/model', messages: [], stream: true, _durableDelegation: 1 });
        expect(await handler(makeEvent())).toMatchObject({ code: 'background_delegation_unsupported' });
        expect(setResponseStatusMock).toHaveBeenCalledWith(expect.anything(), 400);
        expect(fetch).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it.each([
        { models: ['hidden/model'] },
        { route: 'fallback' },
    ])('rejects OpenRouter fallback routing that bypasses the workspace model policy (%o)', async (routing) => {
        readBodyMock.mockResolvedValue({ model: 'test/model', messages: [], stream: true, ...routing });
        expect(await handler(makeEvent())).toMatchObject({ code: 'unsupported_model_routing' });
        expect(setResponseStatusMock).toHaveBeenCalledWith(expect.anything(), 400);
        expect(fetch).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it('strips OR3 metadata from a foreground provider request', async () => {
        backgroundStreamingAvailableMock.mockReturnValue(false);
        readBodyMock.mockResolvedValue({
            model: 'test/model',
            messages: [],
            stream: true,
            _background: false,
            _threadId: 'thread-1',
            _messageId: 'message-1',
            _toolRuntime: { private_tool: 'server' },
            _streamedFieldMode: 'delta',
        });

        await handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }));

        expect(fetch).toHaveBeenCalledOnce();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        const request = vi.mocked(fetch).mock.calls[0]![1]!;
        const body = JSON.parse(request.body as string) as Record<string, unknown>;
        expect(body).not.toHaveProperty('_background');
        expect(body).not.toHaveProperty('_threadId');
        expect(body).not.toHaveProperty('_messageId');
        expect(body).not.toHaveProperty('_toolRuntime');
        expect(body).not.toHaveProperty('_streamedFieldMode');
    });

    it.each(['foreground', 'background'] as const)('resolves Cloud attachments before %s model admission', async mode => {
        const [syncRegistry, storageRegistry, storageAccess] = await Promise.all([
            import('../../../sync/gateway/registry'), import('../../../storage/gateway/registry'), import('../../../utils/storage/workspace-access'),
        ]);
        const bytes = Buffer.from('image bytes for model');
        const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        const storageId = `workspace-1:${hash}`;
        const sync = vi.spyOn(syncRegistry, 'getActiveSyncGatewayAdapter').mockReturnValue({
            queryCanonicalStorage: async () => ({ hasMore: false, items: [{ kind: 'metadata', hash,
                storageId, sizeBytes: bytes.length, fileKind: 'image', mimeType: 'image/png' }] }),
        } as never);
        const storage = vi.spyOn(storageRegistry, 'getActiveStorageGatewayAdapter').mockReturnValue({
            readChatAttachment: async () => new Response(bytes),
        } as never);
        const access = vi.spyOn(storageAccess, 'requireStorageWorkspaceAccess').mockResolvedValue(undefined);
        try {
            const body = { model: 'test/model', stream: true, messages: [{ role: 'user', content: [
                { type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'or3-cloud-attachment:0' } },
            ] }], _cloudAttachments: [{ messageIndex: 0, partIndex: 1, hash, storageId, prefix: 'data:image/png;base64,' }],
            ...(mode === 'background' ? { _background: true, _threadId: 'thread-1', _messageId: 'message-1' } : {}) };
            readBodyMock.mockResolvedValue(body);
            await handler(makeEvent());
            const sent = mode === 'background' ? startBackgroundStreamMock.mock.calls[0]![0].body
                : JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string);
            expect(sent).not.toHaveProperty('_cloudAttachments');
            expect(sent.messages[0].content).toEqual([{ type: 'text', text: 'look' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } }]);
        } finally { sync.mockRestore(); storage.mockRestore(); access.mockRestore(); }
    });
    describe('client disconnect', () => {
        /** A provider whose response headers have not arrived; resolves only if never aborted. */
        function stubHeldProvider() {
            const seen: { signal?: AbortSignal } = {};
            vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                seen.signal = init.signal as AbortSignal;
                seen.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
            })));
            return seen;
        }

        // Regression: the route listened for 'close' on the incoming request. Its
        // body is fully read before the provider is contacted, so that request has
        // already closed and its event can never report a later disconnect: the
        // provider request outlived a cancelled client. Failure case: the signal
        // handed to the provider is never aborted and the handler never settles.
        it('aborts the provider request when the client disconnects before provider headers arrive', async () => {
            const provider = stubHeldProvider();
            const res = makeResponse();
            const pending = handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res));
            await vi.waitFor(() => expect(provider.signal).toBeDefined());
            // The POST body is done, yet the chat request is still live.
            expect(provider.signal!.aborted).toBe(false);

            res.emit('close');

            await expect(pending).resolves.toBeUndefined();
            expect(provider.signal!.aborted).toBe(true);
            expect(sendStreamMock).not.toHaveBeenCalled();
            expect(res.listenerCount('close')).toBe(0);
        });

        // Stop and a closed tab are the same transport event: the browser drops
        // the connection. Failure case: the upstream stream keeps being drained
        // (and billed) after nobody is listening, or the abort surfaces as an
        // unhandled error response.
        it('cancels the upstream stream and settles quietly when the client disconnects mid-stream', async () => {
            let upstreamCancelled = false;
            const upstream = new ReadableStream<Uint8Array>({
                start(controller) { controller.enqueue(new TextEncoder().encode('data: {"partial":true}\n\n')); },
                pull: () => new Promise<void>(() => {}),
                cancel() { upstreamCancelled = true; },
            });
            vi.stubGlobal('fetch', vi.fn(async () => new Response(upstream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
            let firstChunk!: () => void;
            const gotFirstChunk = new Promise<void>((resolve) => { firstChunk = resolve; });
            // h3 resolves sendStream only when the pipe ends; model that pipe.
            sendStreamMock.mockImplementationOnce((async (_event: unknown, stream: ReadableStream<Uint8Array>) => {
                const reader = stream.getReader();
                for (;;) {
                    const { done } = await reader.read();
                    firstChunk();
                    if (done) return;
                }
            }) as never);
            const res = makeResponse();
            const pending = handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res));
            await gotFirstChunk;

            res.emit('close');

            await expect(pending).resolves.toBeUndefined();
            expect(upstreamCancelled).toBe(true);
            expect(res.listenerCount('close')).toBe(0);
        });

        it('removes its close listener once the stream settles and never cancels a finished response', async () => {
            let upstreamCancelled = false;
            const upstream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                    controller.close();
                },
                cancel() { upstreamCancelled = true; },
            });
            vi.stubGlobal('fetch', vi.fn(async () => new Response(upstream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
            sendStreamMock.mockImplementationOnce((async (_event: unknown, stream: ReadableStream<Uint8Array>) => {
                const reader = stream.getReader();
                for (;;) {
                    const { done } = await reader.read();
                    if (done) return;
                }
            }) as never);
            const res = makeResponse();

            await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res))).resolves.toBeUndefined();

            // Settled: nothing is left attached to the response.
            expect(res.listenerCount('close')).toBe(0);
            // Node emits 'close' after 'finish' for every completed response.
            res.writableFinished = true;
            res.emit('close');
            expect(upstreamCancelled).toBe(false);
        });

        it('treats a client that is already gone before the provider call as a disconnect', async () => {
            const provider = stubHeldProvider();
            const res = makeResponse();
            res.destroyed = true;

            await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }, res))).resolves.toBeUndefined();

            expect(provider.signal?.aborted ?? true).toBe(true);
            expect(sendStreamMock).not.toHaveBeenCalled();
        });

        it('never ties background admission to the foreground response lifetime', async () => {
            readBodyMock.mockResolvedValue({ model: 'test/model', _background: true, _threadId: 'thread-1', _messageId: 'message-1' });
            const res = makeResponse();

            await handler(makeEvent({}, res));
            res.emit('close');

            expect(startBackgroundStreamMock).toHaveBeenCalledTimes(1);
            expect(res.listenerCount('close')).toBe(0);
            expect(startBackgroundStreamMock.mock.calls[0]?.[0]).not.toHaveProperty('signal');
        });
    });

    describe('request body bounds', () => {
        const limits = () => vi.importActual<typeof import('../../../utils/security/limited-json-body')>('../../../utils/security/limited-json-body');

        // Regression: the body was parsed by the unbounded framework reader, then
        // `'tools' in body` ran on whatever came back. Failure cases: any size is
        // buffered; JSON null or a primitive throws a TypeError (500); an oversized
        // body is reported as a generic 400, hiding the real reason.
        it('rejects a body declared above the model-request limit with 413 and reaches no provider', async () => {
            bodyReader.useActual = true;
            const { MODEL_REQUEST_BODY_LIMIT_BYTES } = await limits();

            await expect(handler(makeStreamedEvent(
                [Buffer.from('{"model":"test/model"}')],
                { 'content-length': String(MODEL_REQUEST_BODY_LIMIT_BYTES + 1) }
            ))).rejects.toMatchObject({ statusCode: 413 });

            expect(setResponseStatusMock).not.toHaveBeenCalledWith(expect.anything(), 400);
            expect(fetch).not.toHaveBeenCalled();
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        });

        it('lets a bounded-reader size rejection through instead of reporting it as a malformed body', async () => {
            readBodyMock.mockRejectedValue(Object.assign(new Error('The request body is too large.'), { statusCode: 413 }));

            await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }))).rejects.toMatchObject({ statusCode: 413 });

            expect(fetch).not.toHaveBeenCalled();
        });

        it('reads the body with the model-request limit, not a control-message limit', async () => {
            const { MODEL_REQUEST_BODY_LIMIT_BYTES } = await limits();

            await handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }));

            expect(readBodyMock).toHaveBeenCalledWith(expect.anything(), MODEL_REQUEST_BODY_LIMIT_BYTES);
            // Chat histories with inline attachments are legitimately far larger than any control message.
            expect(MODEL_REQUEST_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
        });

        it('accepts a multi-megabyte structured chat history', async () => {
            bodyReader.useActual = true;
            const history = JSON.stringify({
                model: 'test/model', stream: true,
                messages: [{ role: 'user', content: 'x'.repeat(6 * 1024 * 1024) }],
            });
            const bytes = Buffer.from(history);
            const chunks: Buffer[] = [];
            for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) chunks.push(bytes.subarray(offset, offset + 64 * 1024));

            await handler(makeStreamedEvent(chunks));

            expect(fetch).toHaveBeenCalledTimes(1);
            expect(setResponseStatusMock).not.toHaveBeenCalledWith(expect.anything(), 413);
        });

        it.each([
            ['JSON null', null],
            ['a JSON string', 'foo'],
            ['a JSON number', 123],
            ['a JSON array', [{ model: 'test/model' }]],
        ])('answers 400, not a server error, for %s', async (_label, parsed) => {
            readBodyMock.mockResolvedValue(parsed);

            await expect(handler(makeEvent({ 'x-or3-openrouter-key': 'caller-key' }))).resolves.toBe('Invalid request body');

            expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), 400);
            expect(fetch).not.toHaveBeenCalled();
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        });

        it('answers 400 for malformed JSON and reaches no provider', async () => {
            bodyReader.useActual = true;

            await expect(handler(makeStreamedEvent([Buffer.from('{"model": ')]))).resolves.toBe('Invalid request body');

            expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), 400);
            expect(fetch).not.toHaveBeenCalled();
        });
    });

    // Regression: up to 128 MiB was buffered, gunzipped and parsed before the
    // session, origin and rate checks, so callers who were about to be refused
    // (and any number of them at once) could exhaust the process.
    describe('admission before the body is read', () => {
        const limits = () => vi.importActual<typeof import('../../../utils/security/limited-json-body')>('../../../utils/security/limited-json-body');
        beforeEach(() => { bodyReader.useActual = true; });
        afterEach(() => { vi.mocked(isSsrAuthEnabled).mockReturnValue(true); });
        const noAccounts = () => vi.mocked(isSsrAuthEnabled).mockReturnValue(false);

        /** A request that records whether anything started reading its body. */
        function unread(headers: Record<string, string> = {}) {
            const event = makeEvent(headers);
            const read = vi.fn();
            (event.node.req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = () => {
                read();
                return { next: async () => ({ done: true, value: undefined }) };
            };
            return { event, read };
        }

        /** Everything anonymous callers can hold, minus `spare` bytes, held by two other clients. */
        async function fillBudget(spare = 0) {
            const { anonymousModelBodies, MODEL_REQUEST_BODY_LIMIT_BYTES } = await import('../../../utils/security/limited-json-body');
            const others = ['198.51.100.1', '198.51.100.2'].map(client => anonymousModelBodies.claim(makeEvent(), client));
            const release = () => others.forEach(claim => claim.release());
            try {
                others[0]!.add(2 * MODEL_REQUEST_BODY_LIMIT_BYTES);
                others[1]!.add(MODEL_REQUEST_BODY_LIMIT_BYTES - spare);
            } catch (error) { release(); throw error; }
            return { release };
        }
        /** Succeeds only when no request still holds any bytes. */
        const expectBudgetFree = async () => (await fillBudget()).release();

        const body = JSON.stringify({ model: 'test/model' });

        it('refuses a signed-out caller on an accounts server', async () => {
            resolveSessionContextMock.mockResolvedValue({ authenticated: false });
            const { event, read } = unread({ 'x-or3-openrouter-key': 'caller-key' });
            await expect(handler(event)).rejects.toMatchObject({ statusCode: 401 });
            expect(read).not.toHaveBeenCalled();
        });

        it.each([true, false])('refuses a cross-site request (accounts: %s)', async accounts => {
            if (!accounts) noAccounts();
            const { event, read } = unread({ origin: 'https://evil.test' });
            await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
            expect(read).not.toHaveBeenCalled();
            expect(checkAndRecordLlmRequest).not.toHaveBeenCalledWith('user:user-1', expect.anything());
        });

        describe('with the real rate limiter', () => {
            beforeEach(async () => {
                const real = await vi.importActual<typeof import('../../../utils/llm/rate-limiter')>('../../../utils/llm/rate-limiter');
                const mocked = await import('../../../utils/llm/rate-limiter');
                vi.mocked(mocked.admitLlmUpload).mockImplementation(real.admitLlmUpload);
                vi.mocked(checkAndRecordLlmRequest).mockImplementation(real.checkAndRecordLlmRequest);
                runtimeConfig.limits = { enabled: true, requestsPerMinute: 2, maxMessagesPerDay: 0 };
            });
            afterEach(async () => {
                const mocked = await import('../../../utils/llm/rate-limiter');
                vi.mocked(mocked.admitLlmUpload).mockReset().mockReturnValue({ allowed: true, remaining: 1 });
                vi.mocked(checkAndRecordLlmRequest).mockReset();
            });
            const as = (id: string) => resolveSessionContextMock.mockResolvedValue({
                authenticated: true, user: { id }, workspace: { id: 'workspace-1' }, role: 'editor',
            });

            it('refuses a rate-limited caller with the same status and headers', async () => {
                as('limited-user');
                await handler(makeStreamedEvent([Buffer.from(body)]));
                await handler(makeStreamedEvent([Buffer.from(body)]));
                vi.mocked(setResponseHeader).mockClear();
                const { event, read } = unread();
                await expect(handler(event)).resolves.toMatch(/^Rate limit exceeded\. Retry after \d+s$/);
                expect(read).not.toHaveBeenCalled();
                expect(setResponseStatusMock).toHaveBeenLastCalledWith(expect.anything(), 429);
                expect(setResponseHeader).toHaveBeenCalledWith(event, 'Retry-After', expect.any(Number));
                expect(setResponseHeader).toHaveBeenCalledWith(event, 'X-RateLimit-Limit', '2');
                expect(setResponseHeader).toHaveBeenCalledWith(event, 'X-RateLimit-Remaining', '0');
                expect(fetch).toHaveBeenCalledTimes(2);
            });

            it('bounds uploads that are refused only after they are read', async () => {
                as('invalid-uploads');
                const invalid = () => handler(makeStreamedEvent([Buffer.from('not json')]));
                for (let i = 0; i < 6; i++) await expect(invalid()).resolves.toBe('Invalid request body');
                const { event, read } = unread();
                await expect(handler(event)).resolves.toMatch(/^Rate limit exceeded/);
                expect(read).not.toHaveBeenCalled();
            });
        });

        it('bounds concurrent uploads without accounts and keeps serving after they leave', async () => {
            noAccounts();
            const others = await fillBudget(1500);
            try {
                let drop!: () => void;
                const stalled = makeStreamedEvent([]);
                const arrived = vi.fn();
                (stalled.node.req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
                    yield Buffer.alloc(1000, ' ');
                    arrived();
                    await new Promise<void>((_, reject) => { drop = () => reject(new Error('aborted')); });
                };
                const first = handler(stalled);
                await vi.waitFor(() => expect(arrived).toHaveBeenCalled());

                await expect(handler(makeStreamedEvent([Buffer.from(body.padEnd(1000))])))
                    .rejects.toMatchObject({ statusCode: 503 });
                expect(fetch).not.toHaveBeenCalled();

                drop(); // the first client disconnects
                await expect(first).resolves.toBe('Invalid request body');
                await handler(makeStreamedEvent([Buffer.from(body.padEnd(1000))]));
                expect(fetch).toHaveBeenCalledTimes(1);
            } finally { others.release(); }
        });

        it('keeps serving other clients while one holds all it can', async () => {
            noAccounts();
            const { anonymousModelBodies, MODEL_REQUEST_BODY_LIMIT_BYTES } = await import('../../../utils/security/limited-json-body');
            const from = (address: string, payload: string) => {
                const event = makeStreamedEvent([Buffer.from(payload)]);
                (event.node.req.socket as { remoteAddress: string }).remoteAddress = address;
                return event;
            };
            const greedy = anonymousModelBodies.claim(makeEvent(), '198.51.100.7');
            try {
                greedy.add(2 * MODEL_REQUEST_BODY_LIMIT_BYTES);
                await expect(handler(from('198.51.100.7', body))).rejects.toMatchObject({ statusCode: 503 });
                expect(fetch).not.toHaveBeenCalled();
                await handler(from('198.51.100.8', JSON.stringify({ model: 'test/model',
                    messages: [{ role: 'user', content: 'x'.repeat(28 * 1024 * 1024) }] })));
                expect(fetch).toHaveBeenCalledTimes(1);
            } finally { greedy.release(); }
            await expectBudgetFree();
        });

        it('holds a share while the reply streams and frees it on disconnect, errors and success', async () => {
            noAccounts();
            let end!: (error: Error) => void;
            sendStreamMock.mockImplementationOnce(() => new Promise((_, reject) => { end = reject; }) as never);
            const streaming = handler(makeStreamedEvent([Buffer.from(body)]));
            await vi.waitFor(() => expect(sendStreamMock).toHaveBeenCalled());
            await expect(fillBudget()).rejects.toMatchObject({ statusCode: 503 });
            end(new Error('client went away'));
            await expect(streaming).rejects.toThrow('client went away');
            await expectBudgetFree();

            vi.mocked(fetch).mockResolvedValueOnce(new Response('upstream broke', { status: 500 }));
            await handler(makeStreamedEvent([Buffer.from(body)]));
            await expectBudgetFree();

            await handler(makeStreamedEvent([Buffer.from(body)]));
            await expectBudgetFree();
        });

        it('rejects a small gzip body that expands past the limit', async () => {
            noAccounts();
            const { MODEL_REQUEST_BODY_LIMIT_BYTES } = await limits();
            const bomb = gzipSync(Buffer.alloc(MODEL_REQUEST_BODY_LIMIT_BYTES + 1, 'a'), { level: 9 });
            expect(bomb.byteLength).toBeLessThan(1024 * 1024);
            await expect(handler(makeStreamedEvent([bomb], { 'content-encoding': 'gzip' })))
                .rejects.toMatchObject({ statusCode: 413 });
            expect(fetch).not.toHaveBeenCalled();
            await expectBudgetFree();
        }, 30_000);

        it('counts decompressed bytes against the shared budget', async () => {
            noAccounts();
            const others = await fillBudget(64 * 1024);
            try {
                const expands = gzipSync(JSON.stringify({ model: 'test/model', filler: 'a'.repeat(256 * 1024) }));
                await expect(handler(makeStreamedEvent([expands], { 'content-encoding': 'gzip' })))
                    .rejects.toMatchObject({ statusCode: 503 });
            } finally { others.release(); }
        });

        it('accepts a signed-in caller\'s large attachment while anonymous room is used up', async () => {
            const others = await fillBudget();
            try {
                await handler(makeStreamedEvent([Buffer.from(JSON.stringify({ model: 'test/model',
                    messages: [{ role: 'user', content: 'x'.repeat(28 * 1024 * 1024) }] }))]));
                expect(fetch).toHaveBeenCalledTimes(1);
            } finally { others.release(); }
        });

        it('still serves a server without accounts, with the caller\'s key or the server\'s', async () => {
            noAccounts();
            // A caller's own key needs no browser origin.
            const keyed = makeStreamedEvent([Buffer.from(body)]);
            delete (keyed.node.req.headers as Record<string, string>).origin;
            delete (keyed.node.req.headers as Record<string, string>)['x-or3-cloud-intent'];
            await handler(keyed);
            const hosted = makeStreamedEvent([Buffer.from(body)]);
            delete (hosted.node.req.headers as Record<string, string>)['x-or3-openrouter-key'];
            await handler(hosted);
            expect(vi.mocked(fetch).mock.calls.map(([, init]) => (init!.headers as Record<string, string>).Authorization))
                .toEqual(['Bearer caller-key', 'Bearer managed-key']);
        });

        it('still origin-checks a background request without accounts', async () => {
            noAccounts();
            await expect(handler(makeStreamedEvent([Buffer.from('{"model":"test/model","_background":true}')],
                { origin: 'https://evil.test' }))).rejects.toMatchObject({ statusCode: 403 });
        });
    });
});

// Failure inventory: caller-controlled model/questions, oversized state,
// unauthenticated/viewer/cross-workspace billing, missing/forbidden personal key.
// This route owns auth/key/limits; Dexie tests own stale classification commits.
describe('project memory classification proxy admission', () => {
    let classify: (event: H3Event) => Promise<unknown>;
    beforeAll(async () => { classify = (await import('../classify-memory.post')).default as typeof classify; });
    afterEach(() => { vi.mocked(isSsrAuthEnabled).mockReturnValue(true); });
    beforeEach(() => {
        bodyReader.useActual = false;
        runtimeConfig = { auth: { enabled: true }, security: { proxy: {}, allowedOrigins: [] },
            openrouterApiKey: 'managed-fixture', openrouterAllowUserOverride: true, openrouterRequireUserKey: false,
            limits: { enabled: false } };
        vi.stubGlobal('useRuntimeConfig', () => runtimeConfig);
        readBodyMock.mockReset().mockResolvedValue({ workspaceId: 'workspace-1', state: { memory: 'We chose SQLite.', messages: [] } });
        getHeaderMock.mockImplementation((event: H3Event, name: string) => event.node.req.headers[name.toLowerCase()]);
        requireCanMock.mockReset();
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'user-1' }, workspace: { id: 'workspace-1' }, role: 'editor' });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ model: 'typesafe/jev-1.14-20261014',
            answers: { memory_kind: { type: 'choice', choice: 'decision', probabilities: { fact: 0.01, decision: 0.98, uncertain: 0.01 } } },
            usage: { input_tokens: 30, output_tokens: 0 } }), { headers: { 'Content-Type': 'application/json' } })));
    });
    const requestEvent = () => makeEvent({ host: 'chat.test', origin: 'https://chat.test',
        'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' });
    it('uses a fixed classifier and hides provider failures and keys', async () => {
        expect(await classify(requestEvent())).toMatchObject({ kind: 'decision' });
        const fetcher = vi.mocked(fetch); const req = new Request(...fetcher.mock.calls[0]!);
        expect(req.url).toBe('https://openrouter.ai/api/v1/decisions');
        expect((await req.json()).model).toBe('~typesafe/jev-latest');
        fetcher.mockRejectedValueOnce(new Error('secret upstream failure'));
        expect(await classify(requestEvent())).toMatchObject({ kind: 'fact' });
    });
    it('refuses a workspace mismatch before provider dispatch', async () => {
        readBodyMock.mockResolvedValue({ workspaceId: 'foreign', state: { memory: 'We chose SQLite.', messages: [] } });
        await expect(classify(requestEvent())).rejects.toMatchObject({ statusCode: 403 });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('enforces write admission before dispatch', async () => {
        requireCanMock.mockImplementation(() => { throw forbidden(403); });
        await expect(classify(requestEvent())).rejects.toMatchObject({ statusCode: 403 });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('rejects an oversized streamed memory envelope before buffering or inference', async () => {
        bodyReader.useActual = true;
        try {
            // A valid state with oversized transport whitespace still has to
            // obey the route's buffering ceiling, even without Content-Length.
            const event = makeStreamedEvent([
                Buffer.from(' '.repeat(300 * 1024)),
                Buffer.from(JSON.stringify({ workspaceId: 'workspace-1', state: { memory: 'We chose SQLite.', messages: [] } })),
            ]);
            await expect(classify(event)).rejects.toMatchObject({ statusCode: 413 });
            expect(fetch).not.toHaveBeenCalled();
        } finally { bodyReader.useActual = false; }
    });
    it.each([
        { workspaceId: 'workspace-1', state: { memory: 'text', messages: [] }, model: 'attacker/model' },
        { workspaceId: 'workspace-1', state: { memory: 'text', messages: Array(7).fill({ role: 'user', text: 'text' }) } },
        { workspaceId: 'workspace-1', state: { memory: 'text', messages: [{ role: 'user', text: 'x'.repeat(240 * 1024) }] } },
        { workspaceId: 'workspace-1', state: { memory: 'text', messages: Array(2).fill({ role: 'user', text: 'x'.repeat(130000) }) } },
        { workspaceId: 'workspace-1', state: { memory: 'text', messages: [{ role: 'user', text: '界'.repeat(90000) }] } },
    ])('rejects unbounded or caller-configured input %#', async body => {
        readBodyMock.mockResolvedValue(body);
        await expect(classify(requestEvent())).rejects.toMatchObject({ statusCode: 400 });
        expect(fetch).not.toHaveBeenCalled();
    });

    // Local installs: an OpenAI fast model runs here so it reaches the configured
    // OpenAI endpoint, paid only with this device's key, never the instance key.
    const openAiAnswer = (name: string, choice: string, choices: string[]) => new Response(JSON.stringify({ model: 'gpt-6-luna',
        answers: [{ name, type: 'choice', choice, probabilities: choices.map(value => ({ value, probability: value === choice ? 0.98 : 0.01 })) }] }),
        { headers: { 'Content-Type': 'application/json' } });
    const localInstall = () => {
        vi.mocked(isSsrAuthEnabled).mockReturnValue(false);
        runtimeConfig = { ...runtimeConfig, auth: { enabled: false }, openaiApiKey: 'instance-openai-key', openaiBaseUrl: 'https://gateway.example/v1' };
        resolveSessionContextMock.mockResolvedValue({ authenticated: false });
    };
    it('classifies a local install\'s OpenAI memory on the configured endpoint with the device key', async () => {
        localInstall();
        readBodyMock.mockResolvedValue({ workspaceId: 'local-workspace', state: { memory: 'We chose SQLite.', messages: [] }, model: '@openai/gpt-6-luna' });
        vi.mocked(fetch).mockResolvedValueOnce(openAiAnswer('memory_kind', 'decision', ['fact', 'decision', 'uncertain']));
        expect(await classify(makeEvent({ 'x-or3-openai-key': 'device-openai-key' }))).toMatchObject({ kind: 'decision', model: 'gpt-6-luna' });
        const [url, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://gateway.example/v1/decisions');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer device-openai-key');
    });
    it('captures a local install\'s OpenAI memory without a signed-in user', async () => {
        localInstall();
        readBodyMock.mockResolvedValue({ workspaceId: 'local-workspace', model: '@openai/gpt-6-luna', capture: {
            project: { name: 'Atlas', brief: 'Team planning app.' },
            messages: [{ id: 'u-local', role: 'user', text: 'What is SQLite?', fresh: true }], existing: [] } });
        vi.mocked(fetch).mockResolvedValueOnce(openAiAnswer('worth_saving', 'skip', ['save', 'skip', 'uncertain']));
        expect(await classify(makeEvent({ 'x-or3-openai-key': 'device-openai-key' }))).toEqual({ memories: [] });
        expect((vi.mocked(fetch).mock.calls[0] as unknown as [string])[0]).toBe('https://gateway.example/v1/decisions');
    });
    it.each([
        ['without the device key', {}, '@openai/gpt-6-luna'],
        ['for an OpenRouter fast model', { 'x-or3-openrouter-key': 'device-openrouter-key' }, 'deepseek/deepseek-v4.1-flash:nitro'],
        ['without a fast model', { 'x-or3-openai-key': 'device-openai-key' }, undefined],
    ])('refuses a local request %s before dispatch', async (_label, headers, model) => {
        localInstall();
        readBodyMock.mockResolvedValue({ workspaceId: 'local-workspace', state: { memory: 'We chose SQLite.', messages: [] }, ...(model ? { model } : {}) });
        await expect(classify(makeEvent(headers))).rejects.toMatchObject({ statusCode: 400 });
        expect(fetch).not.toHaveBeenCalled();
    });
});

// Capture shares the existing route's admission/key policy. This transport test
// protects the fixed model task and skip-before-extraction contract, not Dexie writes.
describe('automatic memory proxy', () => {
    it('runs only the fixed gate when no durable memory is present', async () => {
        const capture = (await import('../classify-memory.post')).default;
        runtimeConfig = { auth: { enabled: true }, security: { proxy: {}, allowedOrigins: [] },
            openrouterApiKey: 'managed-fixture', openrouterAllowUserOverride: true,
            openrouterRequireUserKey: false, limits: { enabled: false } };
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'user-1' },
            workspace: { id: 'workspace-1' }, role: 'editor' });
        requireCanMock.mockReset();
        getHeaderMock.mockImplementation((event: H3Event, name: string) => event.node.req.headers[name.toLowerCase()]);
        readBodyMock.mockResolvedValue({ workspaceId: 'workspace-1', capture: {
            project: { name: 'Atlas', brief: 'Team planning app.' },
            messages: [{ id: 'u', role: 'user', text: 'What is SQLite?', fresh: true }], existing: [] } });
        const fetcher = vi.fn(async () => new Response(JSON.stringify({ model: 'typesafe/jev-1.14-20261014',
            answers: { worth_saving: { type: 'choice', choice: 'skip', probabilities: { save: 0.01, skip: 0.98, uncertain: 0.01 } } } })));
        vi.stubGlobal('fetch', fetcher);
        const event = () => makeEvent({ host: 'chat.test', origin: 'https://chat.test',
            'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' });
        expect(await capture(event())).toEqual({ memories: [] });
        expect(fetcher).toHaveBeenCalledTimes(1);
        const dispatched = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
        expect(dispatched.model).toBe('~typesafe/jev-latest');
        expect(dispatched.state.project).toEqual({ name: 'Atlas', brief: 'Team planning app.' });
        requireCanMock.mockImplementation(() => { throw forbidden(403); });
        await expect(capture(event())).rejects.toMatchObject({ statusCode: 403 });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
});

// Failure inventory for batch admission: two sessions finishing one turn both
// reach the model; a replay skips auth/key checks or spends the rate budget; a
// failed batch is redispatched by every caller; a closed tab discards an answer
// another session could use; batches leak across users or workspaces.
describe('automatic memory batch admission', () => {
    let capture: (event: H3Event) => Promise<unknown>;
    const gateSkip = () => new Response(JSON.stringify({ model: 'typesafe/jev-1.14-20261014',
        answers: { worth_saving: { type: 'choice', choice: 'skip', probabilities: { save: 0.01, skip: 0.98, uncertain: 0.01 } } } }));
    const body = (text: string, workspaceId = 'workspace-1') => ({ workspaceId, capture: {
        project: { name: 'Atlas', brief: 'Team planning app.' },
        messages: [{ id: 'u-' + text, role: 'user', text, fresh: true }], existing: [] } });
    const event = () => makeEvent({ host: 'chat.test', origin: 'https://chat.test',
        'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' });
    let user = 0;
    beforeEach(async () => {
        capture = (await import('../classify-memory.post')).default as typeof capture;
        // A fresh user per test keeps process-local batches from leaking between cases.
        user++;
        runtimeConfig = { auth: { enabled: true }, security: { proxy: {}, allowedOrigins: [] },
            openrouterApiKey: 'managed-fixture', openrouterAllowUserOverride: true,
            openrouterRequireUserKey: false, limits: { enabled: false } };
        vi.stubGlobal('useRuntimeConfig', () => runtimeConfig);
        vi.stubGlobal('readBody', readBodyMock);
        vi.stubGlobal('getHeader', getHeaderMock);
        getHeaderMock.mockImplementation((e: H3Event, name: string) => e.node.req.headers[name.toLowerCase()]);
        requireCanMock.mockReset();
        vi.mocked(setResponseHeader).mockClear();
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'batch-user-' + user },
            workspace: { id: 'workspace-1' }, role: 'editor' });
    });

    it('lets concurrent sessions share one inference and replays the answer afterwards', async () => {
        let release!: () => void;
        const fetcher = vi.fn(() => new Promise<Response>((resolve) => { release = () => resolve(gateSkip()); }));
        vi.stubGlobal('fetch', fetcher);
        readBodyMock.mockResolvedValue(body('Concurrent tabs share one request.'));
        const first = capture(event()); const second = capture(event());
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        release();
        expect(await Promise.all([first, second])).toEqual([{ memories: [] }, { memories: [] }]);
        expect(await capture(event())).toEqual({ memories: [] });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('replays without spending the rate budget but never without admission', async () => {
        runtimeConfig = { ...runtimeConfig, limits: { enabled: true, requestsPerMinute: 5, maxMessagesPerDay: 0 } };
        vi.mocked(checkAndRecordLlmRequest).mockClear().mockReturnValue({ allowed: true } as never);
        const fetcher = vi.fn(async () => gateSkip()); vi.stubGlobal('fetch', fetcher);
        readBodyMock.mockResolvedValue(body('Replay spends nothing.'));
        await capture(event()); await capture(event());
        expect(checkAndRecordLlmRequest).toHaveBeenCalledTimes(1);
        requireCanMock.mockImplementation(() => { throw forbidden(403); });
        await expect(capture(event())).rejects.toMatchObject({ statusCode: 403 });
        requireCanMock.mockReset();
        readBodyMock.mockResolvedValue(body('Replay spends nothing.', 'foreign'));
        await expect(capture(event())).rejects.toMatchObject({ statusCode: 403 });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('holds a failed batch back for the cooldown instead of redispatching it', async () => {
        const fetcher = vi.fn(async () => new Response('{}', { status: 502 })); vi.stubGlobal('fetch', fetcher);
        readBodyMock.mockResolvedValue(body('A failing batch is not hammered.'));
        await expect(capture(event())).rejects.toMatchObject({ statusCode: 503 });
        await expect(capture(event())).rejects.toMatchObject({ statusCode: 503 });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.mocked(setResponseHeader)).toHaveBeenLastCalledWith(expect.anything(), 'Retry-After', expect.any(Number));
    });

    it('does not share a batch between users', async () => {
        const fetcher = vi.fn(async () => gateSkip()); vi.stubGlobal('fetch', fetcher);
        readBodyMock.mockResolvedValue(body('Users never share batches.'));
        await capture(event());
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, user: { id: 'someone-else' },
            workspace: { id: 'workspace-1' }, role: 'editor' });
        await capture(event());
        expect(fetcher).toHaveBeenCalledTimes(2);
    });
});
