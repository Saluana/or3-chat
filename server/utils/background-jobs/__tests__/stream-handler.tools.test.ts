import { MAX_CANONICAL_MESSAGE_OUTPUT_BYTES } from '~~/shared/chat/tool-limits';
import { createNormalizedStreamState } from '~~/shared/chat/normalized-stream-reducer';
import { readToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { useRuntimeConfig } from '#imports';
import { registerAuthWorkspaceStore } from '../../../auth/store/registry';
import type { AuthWorkspaceStore } from '../../../auth/store/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableBackgroundJobProvider, BackgroundJob, BackgroundJobExecution, JobUpdate } from '../types';
import {
    type BackgroundStreamParams,
    consumeBackgroundStream,
    consumeBackgroundStreamWithTools,
    executeBackgroundJob,
    startBackgroundStream,
} from '../stream-handler';
import { buildDelegationResume } from '../delegation-resume';
import { clearAllJobs, memoryJobProvider } from '../providers/memory';
import { reconcileBackgroundJobHistory, reconcilePendingBackgroundHistory } from '../history';
import { registerSyncGatewayAdapter } from '../../../sync/gateway/registry';
import type { SyncGatewayAdapter } from '../../../sync/gateway/types';
import type { CanonicalGenerationSnapshot, ChatGenerationAdmissionEnvelope, CanonicalHistoryActor } from '~~/shared/chat/background-history';
import { captureUsagePrefix } from '~~/shared/chat/request-usage';
import { readRequestUsage } from '~~/shared/chat/compaction';
import { countTokensApprox } from '~/utils/chat/tokens';
import type { ContextRequestEnvelope } from '~~/shared/chat/context-budget';
import {
    registerServerTool,
    unregisterServerTool,
} from '../../chat/tool-registry';
import type { ToolDefinition } from '~/utils/chat/types';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { canonicalToolResultData } from '~~/shared/chat/canonical-tool-transcript';
import { toolResultTranscriptData } from '~/utils/chat/transcript';
import { modelSearchDefinition } from '~~/shared/openrouter/delegation-model-catalog';
import { normalizeError } from '~~/shared/errors';
import { clearOpenRouterModelCache } from '../../chat/context-admission';
import {
    registerJobStream,
    resetJobViewersForTests,
    emitJobStatus,
    getJobLiveState,
} from '../viewers';

const contextCatalog = vi.hoisted(() => ({ capacity: 1_000_000, calls: 0, unavailable: false, apiKey: '', reasoning: false }));
vi.mock('~~/shared/openrouter', async (original) => ({
    ...await original<typeof import('~~/shared/openrouter')>(),
    createOpenRouterClient: (options: { apiKey?: string }) => {
        contextCatalog.apiKey = options.apiKey ?? '';
        return { models: { list: async () => ({
        async *[Symbol.asyncIterator]() {
            contextCatalog.calls++;
            if (contextCatalog.unavailable) throw new Error('fixture credential must not leak');
            yield { result: { data: [{ id: 'test-model', name: 'Test', contextLength: contextCatalog.capacity,
                architecture: { inputModalities: ['text'], outputModalities: ['text'] },
                topProvider: { contextLength: contextCatalog.capacity, maxCompletionTokens: 4096, isModerated: false },
                pricing: { prompt: '0', completion: '0' }, supportedParameters: contextCatalog.reasoning ? ['tools', 'reasoning'] : ['tools'] }] } };
        },
        }) } };
    },
}));

function streamContext(overrides: Partial<BackgroundStreamParams> = {}): BackgroundStreamParams {
    return {
        body: {}, apiKey: 'key', userId: 'user-1', workspaceId: 'ws-1',
        threadId: 'thread-1', messageId: 'msg-1', referer: 'http://localhost:3000',
        ...overrides,
    };
}

type ToolStreamParams = Parameters<typeof consumeBackgroundStreamWithTools>[0];

function toolStream(input: Pick<ToolStreamParams, 'body' | 'provider'> & Partial<ToolStreamParams>) {
    return consumeBackgroundStreamWithTools({
        jobId: 'job-1', apiKey: 'key', referer: 'http://localhost:3000',
        context: streamContext(),
        ...input,
    });
}

function makeSseStream(chunks: unknown[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const payload =
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
        'data: [DONE]\n\n';
    return new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
        },
    });
}

function makeToolCallResponse(name = 'server_echo', args = '{"value":"ok"}'): Response {
    return new Response(
        makeSseStream([
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    id: 'call-1',
                                    function: {
                                        name,
                                        arguments: args,
                                    },
                                },
                            ],
                        },
                        finish_reason: 'tool_calls',
                    },
                ],
            },
        ])
    );
}

function makeTextResponse(text: string): Response {
    return new Response(
        makeSseStream([
            {
                choices: [
                    {
                        delta: {
                            content: text,
                        },
                    },
                ],
            },
        ])
    );
}

function makeManyTextResponse(count: number): Response {
    return new Response(makeSseStream(Array.from({ length: count }, () => ({
        choices: [{ delta: { content: 'x' } }],
    }))));
}

function createProvider(
    statusRef: { status: BackgroundJob['status'] } = { status: 'streaming' },
    initialToolCalls?: BackgroundJob['tool_calls']
) {
    const updateJob = vi.fn(async (_jobId: string, _update: JobUpdate) => {});
    const completeJob = vi.fn(async (_id?: string, _content?: string, _leaseOwner?: string) => {
        statusRef.status = 'complete';
    });
    let checkpoint: BackgroundJobExecution | undefined, owner: string | undefined;
    const updateJobExecution = vi.fn(async (_id: string, execution: BackgroundJobExecution, leaseOwner: string) => {
        checkpoint = execution;
        owner = leaseOwner;
        return true;
    });
    const failJob = vi.fn(async (_id?: string, _error?: string, _leaseOwner?: string) => {});

    const provider: DurableBackgroundJobProvider = {
        name: 'memory',
        async createJob() {
            return 'job-1';
        },
        async getJob() {
            return {
                id: 'job-1',
                userId: 'user-1',
                threadId: 'thread-1',
                messageId: 'msg-1',
                model: 'test-model',
                status: statusRef.status,
                content: '',
                reasoning: '',
                chunksReceived: 0,
                startedAt: Date.now(),
                execution: checkpoint, leaseOwner: owner, leaseExpiresAt: Date.now() + 30_000,
                tool_calls: initialToolCalls,
            };
        },
        updateJob,
        completeJob,
        failJob,
        async abortJob() {
            return false;
        },
        async cleanupExpired() {
            return 0;
        },
        updateJobExecution,
        async claimJob() { return null; },
        async claimNextJob() { return null; },
        async renewJobLease() { return true; },
        async setHistoryPhase() { return true; },
        async getPendingHistoryJobs() { return []; },
        async saveTerminalSnapshot(_id, snapshot, leaseOwner) {
            if (snapshot.status === 'complete') {
                if (leaseOwner) await completeJob(_id, snapshot.content, leaseOwner);
                else await completeJob(_id, snapshot.content);
            }
            if (snapshot.status === 'error') {
                if (leaseOwner) await failJob(_id, snapshot.error, leaseOwner);
                else await failJob(_id, snapshot.error);
            }
            return true;
        },
    };

    return {
        provider, updateJob, completeJob, updateJobExecution, failJob,
    };
}

const toolDef: ToolDefinition = {
    type: 'function',
    function: {
        name: 'server_echo',
        description: 'Echo value',
        parameters: {
            type: 'object',
            properties: {
                value: { type: 'string' },
            },
            required: ['value'],
        },
    },
    runtime: 'hybrid',
};

const clientToolDef: ToolDefinition = {
    ...toolDef,
    function: { ...toolDef.function, name: 'client_echo' },
    runtime: 'client',
};

describe('consumeBackgroundStreamWithTools', () => {
    // These execution tests use an authorized unowned canonical chat. The
    // project policy itself is production code, not a mocked permission check.
    beforeEach(() => {
        vi.mocked(useRuntimeConfig).mockReturnValue({ public: { sync: { provider: 'unowned-tools-fixture' } } } as ReturnType<typeof useRuntimeConfig>);
        registerSyncGatewayAdapter({ id: 'unowned-tools-fixture', create: () => ({
            capabilities: { canonicalChatHistory: 'v1' },
            readChatHistory: async (_actor: CanonicalHistoryActor, query: import('~~/shared/chat/history-reader').CanonicalChatQuery) => ({ status: 'ok', project_ownership: 'resolved',
                thread: query.kind === 'thread' ? { id: query.thread_id, project_id: null, clock: 1 } : undefined }),
        }) as SyncGatewayAdapter });
        registerAuthWorkspaceStore({ id: 'unowned-tools-fixture', create: () => ({
            listUserWorkspaces: async subject => subject === 'user-1' ? [{ id: 'ws-1', name: 'Fixture', role: 'owner' }] : [],
        }) as AuthWorkspaceStore });
    });

    beforeEach(() => {
        registerServerTool(
            toolDef,
            ({ value }: { value: string }) => value,
            { override: true }
        );
    });

    afterEach(() => {
        unregisterServerTool('server_echo');
        unregisterServerTool('search_models');
        clearOpenRouterModelCache();
        contextCatalog.unavailable = false;
        vi.unstubAllGlobals();
        resetJobViewersForTests();
    });

    it.each(['chat', 'tools'])('sanitizes %s notification and webhook errors', async mode => {
        const secret = 'connect ECONNREFUSED 10.0.3.17:8443 (internal-gateway)';
        const registry = await import('../../notifications/registry');
        const hooks = await import('../../webhooks/hook-emissions');
        const { provider } = createProvider();
        const notify = vi.fn(async () => null);
        const webhook = vi.spyOn(hooks, 'emitBackgroundJobWebhookEvent').mockResolvedValue(undefined);
        registry.registerNotificationEmitter(provider.name, {
            emitBackgroundJobComplete: vi.fn(), emitBackgroundJobError: notify,
        });
        try {
            if (mode === 'chat') {
                const stream = new ReadableStream({ start(c) { c.error(new Error(secret)); } });
                await consumeBackgroundStream({
                    jobId: 'job-1', stream, provider, context: streamContext(), shouldNotify: () => true,
                }).catch(() => {});
            } else {
                vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(secret)));
                await toolStream({
                    body: { model: 'test-model', messages: [], tools: [toolDef] },
                    provider, shouldNotify: () => true,
                }).catch(() => {});
            }
            expect(notify).toHaveBeenCalledWith(expect.anything(), expect.anything(),
                expect.anything(), expect.anything(), expect.any(String));
            expect(JSON.stringify(notify.mock.calls)).not.toContain(secret);
            const failure = webhook.mock.calls.at(-1)?.[0].error;
            expect(failure).not.toContain(secret);
            expect(JSON.parse(String(failure))).toHaveProperty('error.code');
        } finally {
            registry.resetNotificationEmitters();
            webhook.mockRestore();
        }
    });

    it.each([false, true])('searches the job catalog with workspace restriction %s', async restricted => {
        registerServerTool({ ...modelSearchDefinition, runtime: 'server' }, () => {
            throw new Error('No host catalog service');
        }, { runtime: 'server', override: true });
        const { provider, completeJob } = createProvider();
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse('search_models', '{"query":"test"}'))
            .mockResolvedValueOnce(makeTextResponse('found it'));
        vi.stubGlobal('fetch', fetchMock);
        await toolStream({
            body: { model: 'test-model', messages: [], tools: [modelSearchDefinition] },
            apiKey: 'fixture-key',
            provider,
            toolRuntime: { search_models: 'server' },
            context: streamContext({ apiKey: 'fixture-key', workspaceModels: restricted
                ? { hidden: ['test-model'], pinned: [], defaultModel: null } : undefined }),
        });
        expect(completeJob).toHaveBeenCalledWith('job-1', 'found it');
        expect(contextCatalog.apiKey).toBe('fixture-key');
        const request = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        const result = request.messages.find((message: { role: string }) => message.role === 'tool');
        expect(JSON.parse(result.content[0].text)).toMatchObject({ models: restricted ? [] : [{ id: 'test-model', name: 'Test' }], truncated: false });
    });

    it('reports an unavailable server catalog without exposing provider errors', async () => {
        registerServerTool({ ...modelSearchDefinition, runtime: 'server' }, () => 'unexpected',
            { runtime: 'server', override: true });
        contextCatalog.unavailable = true;
        const { provider } = createProvider();
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse('search_models', '{"query":"test"}'))
            .mockResolvedValueOnce(makeTextResponse('try later'));
        vi.stubGlobal('fetch', fetchMock);
        await toolStream({
            body: { model: 'test-model', messages: [], tools: [modelSearchDefinition] },
            apiKey: 'fixture-key',
            provider,
            toolRuntime: { search_models: 'server' },
            context: streamContext({ apiKey: 'fixture-key' }),
        });
        const request = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        const result = request.messages.find((message: { role: string }) => message.role === 'tool');
        expect(result.content[0].text).toContain('Model catalog is unavailable');
        expect(result.content[0].text).not.toContain('fixture credential');
    });

    it.each([['plain', consumeBackgroundStream], ['tools', consumeBackgroundStreamWithTools]] as const)(
        'persists and emits first reasoning and text before the %s batching timer', async (_kind, consume) => {
            const { provider, updateJob } = createProvider();
            let controller!: ReadableStreamDefaultController<Uint8Array>;
            const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
            vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)));
            vi.useFakeTimers();
            try {
                const running = consume({ jobId: 'job-1', stream, body: { model: 'test-model', messages: [], tools: [] },
                    apiKey: 'key', referer: 'http://localhost:3000', provider, context: streamContext() });
                for (const field of ['reasoning', 'content'] as const) {
                    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { [field]: 'first' } }] })}\n\n`));
                    await vi.waitFor(() => expect(getJobLiveState('job-1')?.[field]).toBe('first'), { interval: 5, timeout: 150 });
                    expect(updateJob).toHaveBeenCalledWith('job-1', expect.objectContaining({ [field + 'Chunk']: 'first' }));
                }
                controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                controller.close();
                await running;
            } finally { vi.useRealTimers(); }
        },
    );

    it.each([['plain', consumeBackgroundStream], ['tools', consumeBackgroundStreamWithTools]] as const)('coalesces 500 tiny %s updates without losing terminal content', async (_kind, consume) => {
        const { provider, updateJob, completeJob } = createProvider();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(makeManyTextResponse(500)));

        await consume({
            jobId: 'job-1', stream: makeManyTextResponse(500).body!,
            body: { model: 'test-model', messages: [], tools: [] },
            apiKey: 'key', referer: 'http://localhost:3000', provider,
            context: streamContext(),
        });

        expect(updateJob.mock.calls.length).toBeLessThanOrEqual(3);
        expect(completeJob).toHaveBeenCalledWith('job-1', 'x'.repeat(500));
        const persisted = updateJob.mock.calls
            .map((call) => (call[1] as { contentChunk?: string }).contentChunk ?? '')
            .join('');
        expect(persisted).toBe('x'.repeat(500));
    });

    it('continues from the saved chunk count and removes the echoed continuation prefix', async () => {
        const { provider, updateJob, completeJob } = createProvider();
        const body = { model: 'test-model', messages: [], tools: [toolDef] };
        const initialJob = (await provider.getJob('job-1', 'user-1'))!;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeTextResponse('>>hello world')));
        await toolStream({ body, provider, initialJob: { ...initialJob, chunksReceived: 12, content: 'hello' },
            context: streamContext({ body, execution: {
                version: 1, body, workspaceId: 'ws-1', referer: 'http://localhost', apiKeyCiphertext: 'fixture',
                contentBase: 'hello', continuation: { prefix: '>>' },
            } }),
        });
        expect(updateJob).toHaveBeenCalledWith('job-1', expect.objectContaining({ chunksReceived: 13, contentChunk: ' world' }));
        expect(completeJob).toHaveBeenCalledWith('job-1', 'hello world');
    });

    it('does not reopen a completed checkpoint for another model request', async () => {
        const { provider, completeJob } = createProvider();
        const body = { model: 'test-model', messages: [], tools: [toolDef] };
        const fetch = vi.fn();
        vi.stubGlobal('fetch', fetch);
        await toolStream({ body, provider, context: streamContext({ body, execution: {
            version: 1, body, workspaceId: 'ws-1', referer: 'http://localhost', apiKeyCiphertext: 'fixture',
            contentBase: 'done', normalizedToolState: { ...createNormalizedStreamState(), iteration: 2, terminal: 'complete' },
        } }) });
        expect(fetch).not.toHaveBeenCalled();
        expect(completeJob).toHaveBeenCalledWith('job-1', 'done');
    });

    it('checks cancellation at boundaries instead of every token', async () => {
        const { provider, updateJob } = createProvider();
        const checkJobAborted = vi.fn(async () => false);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeManyTextResponse(500)));
        await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] },
            provider: { ...provider, checkJobAborted, progressWritesCheckAbort: true } });
        expect(checkJobAborted).toHaveBeenCalledTimes(2);
        for (const [, update] of updateJob.mock.calls) expect(update).not.toHaveProperty('tool_calls');
    });

    it('retries the unsaved suffix after a transient checkpoint failure', async () => {
        const { provider, updateJob, failJob } = createProvider();
        updateJob.mockRejectedValueOnce(new Error('transient write failure'));
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeTextResponse('partial')));
        await expect(toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider }))
            .rejects.toThrow('transient write failure');
        expect(updateJob.mock.calls.map(([, update]) => update.contentChunk)).toEqual(['partial', 'partial']);
        expect(failJob).toHaveBeenCalledOnce();
    });

    it.each(['plain', 'tools'])('streams %s deltas while the first checkpoint is blocked', async kind => {
        const { provider, updateJob, completeJob } = createProvider();
        let release!: () => void;
        updateJob.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)));
        const running = kind === 'tools'
            ? toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider })
            : consumeBackgroundStream({ jobId: 'job-1', stream, provider, context: streamContext() });
        const push = (content: string) => controller.enqueue(new TextEncoder().encode(
            'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'));
        try {
            push('a');
            await vi.waitFor(() => expect(updateJob).toHaveBeenCalledOnce());
            expect(getJobLiveState('job-1')?.content).toBe('a');
            push('b');
            push('c');
            await vi.waitFor(() => expect(getJobLiveState('job-1')?.content).toBe('abc'), { timeout: 350 });
            expect(updateJob).toHaveBeenCalledOnce();
            expect(completeJob).not.toHaveBeenCalled();
        } finally {
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
            controller.close();
            release?.();
            await running;
        }
        expect(completeJob).toHaveBeenCalledWith('job-1', 'abc');
    });

    it('continues with an omission notice when a tool returns over 256 KiB', async () => {
        const registry = await import('../../chat/tool-registry');
        const execute = vi.spyOn(registry, 'executeServerTool').mockResolvedValueOnce({
            result: 'x'.repeat(256 * 1024 + 1), timedOut: false, runtime: 'server', toolName: 'server_echo',
        });
        const { provider, completeJob } = createProvider();
        const fetch = vi.fn().mockResolvedValueOnce(makeToolCallResponse()).mockResolvedValueOnce(makeTextResponse('done'));
        vi.stubGlobal('fetch', fetch);
        try {
            await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider });
            expect(fetch.mock.calls[1]?.[1].body).toContain('tool result omitted');
            expect(completeJob).toHaveBeenCalledWith('job-1', 'done');
        } finally { execute.mockRestore(); }
    });

    it('keeps web search enabled while executing registered tools across iterations', async () => {
        const { provider, updateJob, completeJob } = createProvider();
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(makeToolCallResponse())
            .mockResolvedValueOnce(makeTextResponse('final answer'));
        vi.stubGlobal('fetch', fetchMock);

        await toolStream({
            body: {
                model: 'test-model:online',
                messages: [],
                tools: [toolDef],
            },
            provider,
        });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const call of fetchMock.mock.calls) {
            expect(JSON.parse(String(call[1]!.body))).toMatchObject({
                model: 'test-model', tools: [toolDef, { type: 'openrouter:web_search' }],
            });
        }
        expect(completeJob).toHaveBeenCalledWith('job-1', 'final answer');
        const hasToolCallUpdate = (
            updateJob.mock.calls as Array<unknown[]>
        ).some((call) => {
            const update = call[1] as { tool_calls?: unknown[] } | undefined;
            return Array.isArray(update?.tool_calls);
        });
        expect(hasToolCallUpdate).toBe(true);

        const completedCall = updateJob.mock.calls
            .flatMap((call) => (call[1] as JobUpdate).tool_calls ?? [])
            .find((call) => call.id === 'call-1' && call.status === 'complete');
        expect(completedCall?.transcript).toBeDefined();
        expect(canonicalToolResultData(completedCall!.transcript!)).toEqual(
            toolResultTranscriptData({
                turnId: 'msg-1',
                parentAssistantId: 'msg-1',
                callId: 'call-1',
                toolName: 'server_echo',
                fingerprint: toolCallFingerprint(
                    'server_echo',
                    '{"value":"ok"}'
                ),
                status: 'complete',
                result: 'ok',
            })
        );
    });

    it.each(['empty-error', 'large-error', 'object-result', 'undefined-result'] as const)(
        'continues with a bounded tool error after %s', async failure => {
            registerServerTool(toolDef, () => {
                if (failure === 'empty-error') throw new Error('');
                if (failure === 'large-error') throw new Error('token=private-fixture-secret ' + 'detail '.repeat(50_000));
                return (failure === 'object-result' ? { value: 'invalid' } : undefined) as unknown as string;
            }, { override: true });
            const { provider, updateJob, completeJob, failJob } = createProvider({ status: 'streaming' });
            const fetchMock = vi.fn()
                .mockResolvedValueOnce(makeToolCallResponse())
                .mockResolvedValueOnce(makeTextResponse('Recovered after tool failure'));
            vi.stubGlobal('fetch', fetchMock);
            await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider });
            expect(failJob).not.toHaveBeenCalled();
            expect(completeJob).toHaveBeenCalledWith('job-1', 'Recovered after tool failure');
            expect(fetchMock).toHaveBeenCalledTimes(2);
            const body = JSON.parse(fetchMock.mock.calls[1]![1].body);
            const result = body.messages.find((message: { role: string }) => message.role === 'tool');
            expect(result).toMatchObject({ tool_call_id: 'call-1', content: [{ type: 'text', text: expect.stringContaining('Error executing tool') }] });
            expect(result.content[0].text.length).toBeLessThan(1024);
            expect(result.content[0].text).not.toContain('private-fixture-secret');
            const failed = updateJob.mock.calls.flatMap(call => call[1].tool_calls ?? [])
                .find(call => call.id === 'call-1' && call.status === 'error');
            expect(failed?.error).toBeTruthy();
            expect(failed?.transcript?.status).toBe('error');
        }
    );

    it('runs an admitted durable handler without handing its client tool to a browser', async () => {
        const { provider, updateJob, updateJobExecution, completeJob } = createProvider();
        const body = { model: 'test-model', messages: [], tools: [clientToolDef] };
        const execution: BackgroundJobExecution = {
            version: 1, body, workspaceId: 'ws-1', referer: 'http://localhost:3000', apiKeyCiphertext: 'ciphertext',
            history: { workspaceId: 'ws-1' } as ChatGenerationAdmissionEnvelope,
        };
        await provider.updateJobExecution('job-1', execution, 'worker-1');
        const execute = vi.fn(async () => ({ result: 'saved' }));
        const registry = vi.spyOn(await import('../tool-plugins'), 'createDurableTools').mockResolvedValue(
            new Map([['client_echo', { definition: clientToolDef, execute }]]));
        const fetch = vi.fn().mockResolvedValueOnce(makeToolCallResponse('client_echo')).mockResolvedValueOnce(makeTextResponse('done'));
        vi.stubGlobal('fetch', fetch);
        try {
            await toolStream({ body, provider, toolRuntime: { client_echo: 'client' },
                context: streamContext({ body, execution, leaseOwner: 'worker-1' }) });
            expect(execute).toHaveBeenCalledTimes(1);
            const published = updateJob.mock.calls.flatMap(([, patch]) => (patch as JobUpdate).tool_calls ?? [])
                .filter(call => call.id === 'call-1' && call.status === 'complete');
            expect(published).toHaveLength(1);
            expect(published[0]?.transcript).toMatchObject({ callId: 'call-1', status: 'complete' });
            expect(updateJobExecution.mock.calls.some(([, state]) => state.clientToolCall)).toBe(false);
            expect(updateJobExecution.mock.calls.some(([, state]) => state.toolReceipts?.[0]?.outcome?.result === 'saved')).toBe(true);
            expect(fetch.mock.calls[1]?.[1].body).toContain('saved');
            expect(fetch.mock.calls[1]?.[1].body).not.toContain('toolReceipts');
            expect(completeJob).toHaveBeenCalledOnce();
        } finally { registry.mockRestore(); }
    });

    it('parks a client tool call with a restart-safe continuation', async () => {
        const { provider, updateJob, updateJobExecution, completeJob } =
            createProvider();
        const execution = {
            version: 1 as const,
            body: {
                model: 'test-model',
                messages: [],
                tools: [clientToolDef],
            },
            workspaceId: 'ws-1',
            referer: 'http://localhost:3000',
            apiKeyCiphertext: 'ciphertext',
            checkpointedToolCallIds: [],
        };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(makeToolCallResponse('client_echo'));
        vi.stubGlobal('fetch', fetchMock);

        await toolStream({
            body: execution.body,
            referer: execution.referer,
            provider,
            toolRuntime: { client_echo: 'client' },
            context: streamContext({ body: execution.body, referer: execution.referer, execution, leaseOwner: 'worker-1' }),
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(completeJob).not.toHaveBeenCalled();
        expect(updateJobExecution).toHaveBeenCalledWith(
            'job-1',
            expect.objectContaining({
                clientToolCall: expect.objectContaining({
                    callId: 'call-1',
                    name: 'client_echo',
                }),
                pendingToolCalls: [
                    expect.objectContaining({ id: 'call-1' }),
                ],
                body: expect.objectContaining({
                    messages: [
                        expect.objectContaining({ role: 'assistant' }),
                    ],
                }),
            }),
            'worker-1'
        );
        expect(
            updateJob.mock.calls
                .flatMap((call) => (call[1] as JobUpdate).tool_calls ?? [])
                .find(
                    (call) =>
                        call.id === 'call-1' && call.runtime === 'client'
                )
        ).toMatchObject({ status: 'pending', runtime: 'client' });
    });

    it('does not launch another delegated chat after an unknown child outcome', async () => {
        const { provider, updateJob, updateJobExecution, completeJob } = createProvider({ status: 'streaming' });
        const definition = { ...clientToolDef, function: { ...clientToolDef.function, name: 'delegate_chat' } };
        const execution = { version: 1 as const, body: { model: 'test-model', messages: [], tools: [definition] },
            workspaceId: 'ws-1', referer: 'http://localhost:3000', apiKeyCiphertext: 'ciphertext',
            checkpointedToolCallIds: [], delegationBlocked: true };
        const fetchMock = vi.fn().mockResolvedValueOnce(makeToolCallResponse('delegate_chat'))
            .mockResolvedValueOnce(makeTextResponse('Summary of known results'));
        vi.stubGlobal('fetch', fetchMock);
        await toolStream({
            body: execution.body,
            referer: execution.referer,
            provider,
            toolRuntime: { delegate_chat: 'client' },
            context: streamContext({ body: execution.body, referer: execution.referer, execution, leaseOwner: 'worker-1' }),
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(completeJob).toHaveBeenCalledWith('job-1', 'Summary of known results', 'worker-1');
        expect(updateJobExecution.mock.calls.every((call) => !call[1].clientToolCall)).toBe(true);
        const recorded = updateJob.mock.calls.flatMap(call => call[1].tool_calls ?? [])
            .find(call => call.id === 'call-1' && call.status === 'error');
        expect(recorded?.error).toContain('unknown outcome');
        const request = JSON.parse(String(fetchMock.mock.calls[1]![1].body));
        expect(request.messages.find((message: { role: string }) => message.role === 'tool').content[0].text)
            .toContain('unknown outcome');
    });

    it('drains the remaining batch before resuming the model', async () => {
        const serverArgs = '{"value":"after-client"}';
        const { provider, completeJob } = createProvider(undefined, [
            {
                id: 'client-call',
                name: 'client_echo',
                status: 'complete',
                result: 'client-result',
                argument_fingerprint: 'client-fingerprint',
            },
            {
                id: 'server-call',
                name: 'server_echo',
                status: 'pending',
                args: serverArgs,
                argument_fingerprint: toolCallFingerprint(
                    'server_echo',
                    serverArgs
                ),
            },
        ]);
        const execution = {
            version: 1 as const,
            body: {
                model: 'test-model',
                messages: [
                    {
                        role: 'assistant',
                        tool_calls: [
                            {
                                id: 'client-call',
                                type: 'function',
                                function: {
                                    name: 'client_echo',
                                    arguments: '{}',
                                },
                            },
                            {
                                id: 'server-call',
                                type: 'function',
                                function: {
                                    name: 'server_echo',
                                    arguments: serverArgs,
                                },
                            },
                        ],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'client-call',
                        name: 'client_echo',
                        content: [{ type: 'text', text: 'client-result' }],
                    },
                ],
                tools: [toolDef, clientToolDef],
            },
            workspaceId: 'ws-1',
            referer: 'http://localhost:3000',
            apiKeyCiphertext: 'ciphertext',
            pendingToolCalls: [
                {
                    id: 'server-call',
                    type: 'function' as const,
                    function: { name: 'server_echo', arguments: serverArgs },
                },
            ],
            checkpointedToolCallIds: ['client-call'],
        };
        const fetchMock = vi.fn().mockResolvedValueOnce(makeTextResponse('done'));
        vi.stubGlobal('fetch', fetchMock);

        await toolStream({
            body: execution.body,
            referer: execution.referer,
            provider,
            toolRuntime: { client_echo: 'client', server_echo: 'server' },
            context: streamContext({ body: execution.body, referer: execution.referer, execution, leaseOwner: 'worker-2' }),
        });

        expect(completeJob).toHaveBeenCalledWith(
            'job-1',
            'done',
            'worker-2'
        );
        const requestBody = JSON.parse(
            String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)
        );
        expect(requestBody.messages).toContainEqual(
            expect.objectContaining({
                role: 'tool',
                tool_call_id: 'server-call',
            })
        );
    });

    it('checkpoints a relaxed tool choice before the follow-up request', async () => {
        const { provider, updateJobExecution } = createProvider();
        vi.stubGlobal(
            'fetch',
            vi.fn()
                .mockResolvedValueOnce(makeToolCallResponse())
                .mockResolvedValueOnce(makeTextResponse('done'))
        );
        const forcedChoice = {
            type: 'function' as const,
            function: { name: 'server_echo' },
        };
        const execution = {
            version: 1 as const,
            body: {
                model: 'test-model',
                messages: [],
                tools: [toolDef],
                tool_choice: forcedChoice,
            },
            workspaceId: 'ws-1',
            referer: 'http://localhost:3000',
            apiKeyCiphertext: 'ciphertext',
            contentBase: '',
            checkpointedToolCallIds: [],
        };

        await toolStream({
            body: execution.body,
            referer: execution.referer,
            provider,
            context: streamContext({ body: execution.body, referer: execution.referer, execution, leaseOwner: 'worker-1' }),
        });

        expect(updateJobExecution).toHaveBeenCalledWith(
            'job-1',
            expect.objectContaining({
                body: expect.objectContaining({ tool_choice: 'auto' }),
            }),
            'worker-1'
        );
    });

    it('treats a fenced progress write as a handoff without an error event', async () => {
        const { provider, updateJob, completeJob, failJob } =
            createProvider();
        const leaseError = new Error('Background job lease was superseded');
        leaseError.name = 'BackgroundJobLeaseLostError';
        updateJob.mockRejectedValueOnce(leaseError);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeTextResponse('done')));
        const events: unknown[] = [];
        const dispose = registerJobStream('job-1', (event) => events.push(event));

        await expect(
            toolStream({
                body: { model: 'test-model', messages: [], tools: [toolDef] },
                provider,
                context: streamContext({ leaseOwner: 'worker-old' }),
            })
        ).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });

        expect(completeJob).not.toHaveBeenCalled();
        expect(failJob).not.toHaveBeenCalled();
        expect(events).toEqual([expect.objectContaining({ type: 'delta' })]);
        expect(events).not.toContainEqual(
            expect.objectContaining({ type: 'status', status: 'error' })
        );
        dispose();
    });

    it('hands off a fenced plain-text stream without publishing failure', async () => {
        const { provider, updateJob, completeJob, failJob } =
            createProvider();
        const leaseError = new Error('Background job lease was superseded');
        leaseError.name = 'BackgroundJobLeaseLostError';
        updateJob.mockRejectedValueOnce(leaseError);
        const events: unknown[] = [];
        const dispose = registerJobStream('job-1', (event) => events.push(event));

        await expect(
            consumeBackgroundStream({
                jobId: 'job-1',
                stream: makeSseStream([{
                    choices: [{ delta: { content: 'partial' } }],
                }]),
                provider,
                context: streamContext({ leaseOwner: 'worker-old' }),
            })
        ).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });

        expect(completeJob).not.toHaveBeenCalled();
        expect(failJob).not.toHaveBeenCalled();
        expect(events).toEqual([expect.objectContaining({ type: 'delta' })]);
        expect(events).not.toContainEqual(
            expect.objectContaining({ type: 'status', status: 'error' })
        );
        dispose();
    });

    it.each(['text', 'reasoning', 'terminal'] as const)(
        'finishes generation and updates healthy viewers when a %s viewer throws',
        async failure => {
            const status = { status: 'streaming' as BackgroundJob['status'] };
            const { provider, completeJob, failJob } = createProvider(status);
            const broken = registerJobStream('job-1', event => {
                if (failure === 'terminal' ? event.type === 'status' && event.status === 'complete'
                    : event.type === 'delta' && (failure === 'reasoning' ? event.reasoning_delta : event.content_delta)) {
                    throw new Error('Viewer disconnected');
                }
            });
            const events: unknown[] = [];
            const healthy = registerJobStream('job-1', event => events.push(event));
            try {
                await consumeBackgroundStream({
                    jobId: 'job-1',
                    stream: makeSseStream([
                        { choices: [{ delta: { reasoning: 'Working it out' } }] },
                        { choices: [{ delta: { content: 'Complete answer' } }] },
                    ]),
                    provider,
                    context: streamContext(),
                });

                expect(completeJob).toHaveBeenCalledWith('job-1', 'Complete answer');
                expect(failJob).not.toHaveBeenCalled();
                expect(events).toContainEqual(expect.objectContaining({
                    type: 'status', status: 'complete', content: 'Complete answer', reasoning: 'Working it out',
                }));
            } finally { broken(); healthy(); }
        }
    );

    it('completes a plain-text background stream after flushing its final content', async () => {
        const { provider, updateJob, completeJob, failJob } = createProvider();

        await consumeBackgroundStream({
            jobId: 'job-1',
            stream: makeSseStream([{
                choices: [{ delta: { content: 'complete answer' } }],
            }]),
            provider,
            context: streamContext(),
        });

        expect(updateJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
            contentChunk: 'complete answer',
        }));
        expect(completeJob).toHaveBeenCalledWith('job-1', 'complete answer');
        expect(failJob).not.toHaveBeenCalled();
    });

    it('never invokes a registered server tool that was not advertised', async () => {
        const privileged = vi.fn(() => 'secret');
        const privilegedDef: ToolDefinition = {
            ...toolDef,
            function: { ...toolDef.function, name: 'privileged_tool' },
            runtime: 'server',
        };
        registerServerTool(privilegedDef, privileged, { override: true });
        const { provider, completeJob } = createProvider();
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse('privileged_tool'))
            .mockResolvedValueOnce(makeTextResponse('safe')));

        await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider });

        expect(privileged).not.toHaveBeenCalled();
        expect(completeJob).toHaveBeenCalledWith('job-1', 'safe');
        unregisterServerTool('privileged_tool');
    });

    it('passes the exact authenticated job context into the admitted handler', async () => {
        let received: unknown;
        registerServerTool(toolDef, (_args, context) => {
            received = context;
            return 'ok';
        }, { override: true });
        const { provider } = createProvider();
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse())
            .mockResolvedValueOnce(makeTextResponse('done')));
        const abortController = new AbortController();

        await toolStream({
            body: { model: 'test-model', messages: [], tools: [toolDef] },
            provider,
            abortSignal: abortController.signal,
        });

        expect(received).toMatchObject({
            subject: 'user-1', workspaceId: 'ws-1', threadId: 'thread-1',
            messageId: 'msg-1', callId: 'call-1', requestId: 'job-1',
            abortSignal: expect.any(AbortSignal),
        });
        expect((received as { abortSignal: AbortSignal }).abortSignal).not.toBe(abortController.signal);
    });

    it('logs only metadata for sensitive tool arguments and results', async () => {
        const secretArgs = '{"value":"hunter2","email":"person@example.com","apiKey":"sk-test-secret"}';
        const secretResult = 'person@example.com sk-result-secret';
        registerServerTool(toolDef, () => secretResult, { override: true });
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const { provider } = createProvider();
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse('server_echo', secretArgs))
            .mockResolvedValueOnce(makeTextResponse('done')));

        await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider });

        const logs = info.mock.calls.flat().join('\n');
        expect(logs).not.toContain('hunter2');
        expect(logs).not.toContain('person@example.com');
        expect(logs).not.toContain('sk-test-secret');
        expect(logs).not.toContain('sk-result-secret');
        expect(logs).toContain('argumentMetadata');
        expect(logs).toContain('resultMetadata');

        info.mockClear();
        const oversizedMarker = 'OVERSIZED_SECRET_MARKER';
        const oversizedArgs = JSON.stringify({ value: `${oversizedMarker}${'x'.repeat(1_000_000)}` });
        const malformedMarker = 'MALFORMED_SECRET_MARKER';
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(makeToolCallResponse('server_echo', oversizedArgs))
            .mockResolvedValueOnce(makeTextResponse('done'))
            .mockResolvedValueOnce(makeToolCallResponse('server_echo', `{"value":"${malformedMarker}`))
            .mockResolvedValueOnce(makeTextResponse('done')));
        for (let index = 0; index < 2; index += 1) {
            const nextStatus = { status: 'streaming' as const };
            await toolStream({
                body: { model: 'test-model', messages: [], tools: [toolDef] },
                provider: createProvider(nextStatus).provider,
            });
        }
        const adversarialLogs = info.mock.calls.flat().join('\n');
        expect(adversarialLogs).not.toContain(oversizedMarker);
        expect(adversarialLogs).not.toContain(malformedMarker);
    });

    it('reuses a persisted completed call and refuses a persisted running call', async () => {
        const handler = vi.fn(() => 'must-not-run');
        registerServerTool(toolDef, handler, { override: true });
        const fingerprint = toolCallFingerprint('server_echo', '{"value":"ok"}');

        for (const persisted of [
            { status: 'complete' as const, result: 'persisted-result' },
            { status: 'loading' as const, result: undefined },
        ]) {
            const { provider } = createProvider(undefined, [{
                id: 'call-1', name: 'server_echo', status: persisted.status,
                args: '{"value":"ok"}', result: persisted.result,
                argument_fingerprint: fingerprint,
            }]);
            vi.stubGlobal('fetch', vi.fn()
                .mockResolvedValueOnce(makeToolCallResponse())
                .mockResolvedValueOnce(makeTextResponse('done')));
            await toolStream({ body: { model: 'test-model', messages: [], tools: [toolDef] }, provider });
        }
        expect(handler).not.toHaveBeenCalled();
    });

    it('does not complete when job status is already aborted', async () => {
        const statusRef = { status: 'aborted' as const };
        const { provider, completeJob } = createProvider(statusRef);
        const fetchMock = vi.fn().mockResolvedValue(makeTextResponse('partial'));
        vi.stubGlobal('fetch', fetchMock);

        await toolStream({
            body: {
                model: 'test-model',
                messages: [],
                tools: [toolDef],
            },
            provider,
        });

        expect(completeJob).not.toHaveBeenCalled();
    });

    it('throws when tool loop exceeds max iterations', async () => {
        const { provider, completeJob } = createProvider();
        const fetchMock = vi.fn()
            .mockImplementationOnce(() => makeToolCallResponse())
            .mockImplementationOnce(() => makeToolCallResponse())
            .mockImplementation(() => { throw new Error('Unexpected extra model round'); });
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            toolStream({
                body: {
                    model: 'test-model',
                    messages: [],
                    tools: [toolDef],
                },
                provider,
                context: streamContext({
                    execution: {
                        version: 1, body: {}, workspaceId: 'ws-1', referer: 'http://localhost:3000',
                        apiKeyCiphertext: 'ciphertext', checkpointedToolCallIds: [],
                        chatLimits: { toolIterations: 2, generatedImages: 6 },
                    },
                }),
            })
        ).rejects.toThrow('max iterations');

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(completeJob).not.toHaveBeenCalled();
    });
});

/**
 * Failure owners: real job storage and real terminal-history reconciliation.
 * The canonical adapter is the observed external boundary, not a substitute
 * for provider-source serialization/sync conformance (qualified separately).
 * Risks: dropped usage, summed prompts, mutated prefix, missing final counters,
 * duplicate usage, error/abort after a measured iteration, and stale lease writes.
 */
describe('background usage through terminal history', () => {
    const artifacts = new Map<string, { value: string }>();
    const delivered: CanonicalGenerationSnapshot[] = [];
    const finalize = vi.fn(async (_actor: unknown, input: { snapshot: CanonicalGenerationSnapshot }) => {
        delivered.push(structuredClone(input.snapshot));
        return { status: 'committed' as const, replayed: false, serverVersion: 2 };
    });
    beforeEach(() => {
        clearAllJobs();
        clearOpenRouterModelCache();
        contextCatalog.capacity = 1_000_000; contextCatalog.calls = 0; contextCatalog.reasoning = false;
        delivered.length = 0; artifacts.clear();
        finalize.mockClear();
        vi.stubGlobal('useRuntimeConfig', () => ({ backgroundJobs: {}, public: { sync: { provider: 'usage-boundary' } } }));
        vi.mocked(useRuntimeConfig).mockImplementation(() => (globalThis as any).useRuntimeConfig());
        registerAuthWorkspaceStore({ id: 'usage-boundary', create: () => ({ listUserWorkspaces: async (subject: string) => subject === 'owner' ? [{ id: 'workspace', name: 'Fixture', role: 'owner' }] : [] }) as AuthWorkspaceStore });
        registerSyncGatewayAdapter({
            id: 'usage-boundary',
            create: () => ({
                capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1' },
                readChatHistory: async (_actor: CanonicalHistoryActor, query: import('~~/shared/chat/history-reader').CanonicalChatQuery) => ({ status: 'ok', project_ownership: 'resolved', thread: query.kind === 'thread' ? { id: query.thread_id, clock: 1, project_id: null } : undefined }),
                admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
                finalizeChatGeneration: finalize,
                retainChatToolResult: async (_actor: CanonicalHistoryActor, { rows }: Parameters<NonNullable<SyncGatewayAdapter['retainChatToolResult']>>[1]) => { for (const row of rows) artifacts.set(row.id, { value: row.value }); },
                readChatToolResult: (_actor: CanonicalHistoryActor, { reference }: Parameters<NonNullable<SyncGatewayAdapter['readChatToolResult']>>[1]) =>
                    readToolResultStorage(reference, async id => artifacts.get(id)),
            }) as unknown as SyncGatewayAdapter,
        });
        registerServerTool(toolDef, ({ value }: { value: string }) => value, { override: true });
    });
    afterEach(() => {
        clearAllJobs();
        vi.restoreAllMocks();
        unregisterServerTool('server_echo');
        resetJobViewersForTests();
        vi.unstubAllGlobals();
    });

    it('fences project refusal and finalizes the admitted first turn before rejecting', async () => {
        const policy = await import('../../chat/project-policy');
        const save = vi.spyOn(memoryJobProvider, 'saveTerminalSnapshot');
        vi.stubGlobal('useRuntimeConfig', () => ({ backgroundJobs: { encryptionKey: 'fixture' },
            public: { sync: { provider: 'usage-boundary' } } }));
        const refusal = new Error('Project execution refused');
        vi.spyOn(policy, 'assertServerProjectExecutionSupported').mockImplementationOnce(async () => {
            const now = Date.now();
            expect(await memoryJobProvider.claimNextJob!('competitor', now, now + 30000)).toBeNull();
            throw refusal;
        });
        const threadId = 'thread', messageId = 'assistant';
        const history = {
            version: 1, kind: 'new-turn', admissionId: messageId, generationId: 'generation',
            workspaceId: 'workspace', threadId, messageId,
            thread: { id: threadId, clock: 1, status: 'ready', pinned: false, deleted: false, created_at: 1, updated_at: 1 },
            userMessage: { id: 'user', clock: 1, thread_id: threadId, role: 'user', index: 0, order_key: 'fixture-0', deleted: false, created_at: 1, updated_at: 1 },
            assistantMessage: { id: messageId, clock: 1, thread_id: threadId, role: 'assistant', index: 1, order_key: 'fixture-1', deleted: false, created_at: 1, updated_at: 1, data: { content: '' } },
        };
        await expect(startBackgroundStream(streamContext({ userId: 'owner', workspaceId: 'workspace', threadId, messageId,
            body: { model: 'test-model', messages: [{ role: 'user', content: 'hello' }], _history: history },
        }))).rejects.toBe(refusal);
        expect(save).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: 'error' }), expect.any(String));
        expect(finalize).toHaveBeenCalledOnce();
        expect(await memoryJobProvider.getJob(save.mock.calls[0]![0], 'owner')).toMatchObject({ historyPhase: 'committed', status: 'error' });
    });

    async function pendingAdmission(withTools = true, contextEnvelope?: ContextRequestEnvelope, routedSchema?: typeof toolDef, workspaceId = 'workspace') {
        const history: ChatGenerationAdmissionEnvelope = {
            version: 1, kind: 'new-turn', admissionId: 'admission', generationId: 'generation',
            workspaceId, threadId: 'thread', messageId: 'assistant',
            thread: { id: 'thread', clock: 1 },
            userMessage: { id: 'user', clock: 1, thread_id: 'thread', role: 'user' },
            assistantMessage: { id: 'assistant', clock: 1, thread_id: 'thread', role: 'assistant' },
        };
        const body = {
            model: 'test-model', messages: [{ role: 'user', content: 'immutable original' }],
            ...(withTools ? { tools: [routedSchema ?? toolDef] } : {}),
            ...(routedSchema ? { _toolRouting: { known: [], categories: { server_echo: 'Tools' } } } : {}),
            _background: true, _threadId: 'thread', _messageId: 'assistant', _history: history,
            ...(contextEnvelope ? { _context: structuredClone(contextEnvelope) } : {}),
        };
        const execution = {
            version: 1 as const, body, workspaceId,
            referer: 'http://localhost', apiKeyCiphertext: 'unused-by-direct-executor', history,
        };
        const jobId = await memoryJobProvider.createJob({
            userId: 'owner', threadId: 'thread', messageId: 'assistant', model: 'test-model',
            generationId: 'generation', syncProviderId: 'usage-boundary',
            historyPhase: 'admission_pending', execution,
        });
        return { jobId, body, execution };
    }

    it.each([true, false])('finalizes cancellation during admission (atomic provider %s)', async atomic => {
        const { jobId } = await pendingAdmission(false);
        const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1' },
            admitChatGeneration: async () => {
                await memoryJobProvider.abortJob(jobId, 'owner');
                return { status: 'admitted', replayed: false, serverVersion: 1 };
            },
            finalizeChatGeneration: finalize,
        }) as unknown as SyncGatewayAdapter });
        const provider = atomic ? memoryJobProvider : { ...memoryJobProvider, completeAdmissionHistoryPhase: undefined };
        expect(await reconcileBackgroundJobHistory(provider, job)).toBe('committed');
        expect(delivered).toMatchObject([{ status: 'aborted' }]);
        expect(await memoryJobProvider.getJob(jobId, 'owner')).toMatchObject({ historyPhase: 'committed' });
    });

    it('rechecks a legacy provider after cancellation inside the phase update', async () => {
        const { jobId } = await pendingAdmission(false);
        const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        const provider = {
            ...memoryJobProvider,
            completeAdmissionHistoryPhase: undefined,
            async setHistoryPhase(...args: Parameters<typeof memoryJobProvider.setHistoryPhase>) {
                if (args[1] === 'ready') await memoryJobProvider.abortJob(jobId, 'owner');
                return memoryJobProvider.setHistoryPhase(...args);
            },
        };
        expect(await reconcileBackgroundJobHistory(provider, job)).toBe('committed');
        expect(delivered).toMatchObject([{ status: 'aborted' }]);
    });

    it('cycles failed history jobs behind fresh work on five-second scans', async () => {
        const now = Date.now();
        const time = vi.spyOn(Date, 'now').mockReturnValue(now);
        try {
            const oldest = await pendingAdmission(false);
            const next = async () => (await memoryJobProvider.getPendingHistoryJobs!(1))[0]?.id;
            await memoryJobProvider.deferHistoryRetry!(oldest.jobId, 'owner');
            time.mockReturnValue(now + 5_000);
            expect(await next()).toBeUndefined();
            const other = await pendingAdmission(false, undefined, undefined, 'other-workspace');
            time.mockReturnValue(now + 10_000);
            expect(await next()).toBe(other.jobId);
            await memoryJobProvider.deferHistoryRetry!(other.jobId, 'owner');
            time.mockReturnValue(now + 15_000);
            expect(await next()).toBe(oldest.jobId);
            await memoryJobProvider.deferHistoryRetry!(oldest.jobId, 'owner');
            for (const tick of [20_000, 25_000, 30_000]) {
                time.mockReturnValue(now + tick);
                expect(await next()).toBe(other.jobId);
            }
            await memoryJobProvider.setHistoryPhase(other.jobId, 'committed');
            expect(await next()).toBeUndefined();
            time.mockReturnValue(now + 35_000);
            expect(await next()).toBe(oldest.jobId);
            // Sustained fresh arrivals after a retry becomes due cannot starve it.
            time.mockReturnValue(now + 36_000);
            const lateFresh = await pendingAdmission(false, undefined, undefined, 'third-workspace');
            expect((await memoryJobProvider.getPendingHistoryJobs!(2)).map(job => job.id)).toEqual([oldest.jobId, lateFresh.jobId]);
        } finally { time.mockRestore(); }
    });

    it('reloads transitioned delegation phases before deferring and blocks unroutable canonical history', async () => {
        const makeDelegationExecution = (workspaceId = 'workspace') => {
            const history: ChatGenerationAdmissionEnvelope = {
                version: 1, kind: 'new-turn', admissionId: 'admission', generationId: 'generation',
                workspaceId, threadId: 'thread', messageId: 'assistant',
                thread: { id: 'thread', clock: 1 },
                userMessage: { id: 'user', clock: 1, thread_id: 'thread', role: 'user' },
                assistantMessage: { id: 'assistant', clock: 1, thread_id: 'thread', role: 'assistant' },
            };
            return {
                version: 1 as const,
                body: { model: 'test-model', messages: [{ role: 'user', content: 'delegated' }], _background: true, _threadId: 'thread', _messageId: 'assistant', _history: history },
                workspaceId,
                referer: 'http://localhost',
                apiKeyCiphertext: 'unused-by-direct-executor',
                delegationRecoveryPolicy: 'v1' as const,
                history,
            };
        };

        // 1. Stranded ready delegation job promoted to finalization_pending uses 30s delegation deferral.
        const readyDelegationId = await memoryJobProvider.createJob({
            userId: 'owner', threadId: 'thread', messageId: 'assistant-ready-delegation', model: 'test-model',
            generationId: 'generation', syncProviderId: 'usage-boundary',
            historyPhase: 'ready', execution: makeDelegationExecution(),
        });
        await memoryJobProvider.abortJob(readyDelegationId, 'owner');
        await memoryJobProvider.setHistoryPhase!(readyDelegationId, 'ready');

        // 2. Cancelled delegation admission whose phase advances during a failed admission retry uses finalization_pending deferral.
        const cancelledAdmissionId = await memoryJobProvider.createJob({
            userId: 'owner', threadId: 'thread', messageId: 'assistant-cancelled-delegation', model: 'test-model',
            generationId: 'generation', syncProviderId: 'usage-boundary',
            historyPhase: 'admission_pending', execution: makeDelegationExecution(),
        });
        await memoryJobProvider.abortJob(cancelledAdmissionId, 'owner');

        const deferDelegationHistory = vi.fn(async () => true);
        const deferHistoryRetry = vi.fn(async () => {});
        registerSyncGatewayAdapter({
            id: 'usage-boundary',
            create: () => ({
                capabilities: { backgroundGenerationHistory: 'v1', delegationTerminalHistory: 'v1' },
                admitChatGeneration: async () => {
                    await memoryJobProvider.setHistoryPhase!(cancelledAdmissionId, 'finalization_pending', { from: ['admission_pending'] });
                    throw new Error('temporary admission timeout');
                },
                readChatHistory: async () => ({ status: 'unavailable' }),
                finalizeChatGeneration: finalize,
            }) as unknown as SyncGatewayAdapter,
        });
        const provider = {
            ...memoryJobProvider,
            deferDelegationHistory,
            deferHistoryRetry,
        };
        await expect(reconcilePendingBackgroundHistory(provider, 10)).rejects.toThrow('temporary admission timeout');
        expect(deferHistoryRetry).not.toHaveBeenCalled();
        expect(deferDelegationHistory).toHaveBeenCalledWith(expect.objectContaining({
            jobId: readyDelegationId,
            phase: 'finalization_pending',
        }));
        expect(deferDelegationHistory).toHaveBeenCalledWith(expect.objectContaining({
            jobId: cancelledAdmissionId,
            phase: 'finalization_pending',
        }));

        // 3. Memory provider enforces a 30s minimum retry delay for delegationRecoveryPolicy=v1 even without deferDelegationHistory.
        const memoryDelegatedId = await memoryJobProvider.createJob({
            userId: 'owner', threadId: 'thread', messageId: 'assistant-memory-delegation', model: 'test-model',
            generationId: undefined, syncProviderId: 'usage-boundary',
            historyPhase: 'finalization_pending', execution: makeDelegationExecution(),
        });
        await memoryJobProvider.abortJob(memoryDelegatedId, 'owner');
        const retryStart = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(retryStart);
        try {
            await memoryJobProvider.deferHistoryRetry!(memoryDelegatedId, 'owner');
            clock.mockReturnValue(retryStart + 20_000);
            expect((await memoryJobProvider.getPendingHistoryJobs!(10)).map(job => job.id)).not.toContain(memoryDelegatedId);
            clock.mockReturnValue(retryStart + 30_000);
            expect((await memoryJobProvider.getPendingHistoryJobs!(10)).map(job => job.id)).toContain(memoryDelegatedId);
        } finally {
            clock.mockRestore();
        }

        // 4. Unroutable canonical history missing syncProviderId transitions to retained blocked state.
        const unroutableId = await memoryJobProvider.createJob({
            userId: 'owner',
            threadId: 'thread',
            messageId: 'assistant-unroutable',
            model: 'test-model',
            generationId: 'generation-unroutable',
            historyPhase: 'ready',
            execution: makeDelegationExecution(),
        });
        await memoryJobProvider.abortJob(unroutableId, 'owner');
        await memoryJobProvider.setHistoryPhase!(unroutableId, 'ready');
        const scanned = (await memoryJobProvider.getJob(unroutableId, 'owner'))!;
        expect(await reconcileBackgroundJobHistory(memoryJobProvider, scanned)).toBe('blocked');
        expect((await memoryJobProvider.getJob(unroutableId, 'owner'))?.historyPhase).toBe('blocked');
    });

    it('repairs terminal ready rows and defers failures past the oldest page', async () => {
        const start = Date.now();
        const time = vi.spyOn(Date, 'now').mockReturnValue(start);
        try {
            const first = await pendingAdmission(false);
            time.mockReturnValue(start + 1);
            const second = await pendingAdmission(false);
            for (const { jobId } of [first, second]) {
                await memoryJobProvider.abortJob(jobId, 'owner');
                await memoryJobProvider.setHistoryPhase!(jobId, 'ready');
            }
            finalize.mockRejectedValueOnce(new Error('temporary outage'));
            await expect(reconcilePendingBackgroundHistory(memoryJobProvider, 2)).rejects.toThrow('temporary outage');
            expect(await memoryJobProvider.getJob(second.jobId, 'owner')).toMatchObject({ historyPhase: 'committed' });
            time.mockReturnValue(start + 2);
            const third = await pendingAdmission(false);
            expect((await memoryJobProvider.getPendingHistoryJobs!(1))[0]?.id).toBe(third.jobId);
            time.mockReturnValue(start + 10_002);
            expect((await memoryJobProvider.getPendingHistoryJobs!(1))[0]?.id).toBe(third.jobId);
            await memoryJobProvider.setHistoryPhase(third.jobId, 'committed');
            expect(await reconcilePendingBackgroundHistory(memoryJobProvider, 1)).toBe(1);
            expect(await memoryJobProvider.getJob(first.jobId, 'owner')).toMatchObject({ historyPhase: 'committed' });
        } finally { time.mockRestore(); }
    });

    async function admitted(withTools = true, contextEnvelope?: ContextRequestEnvelope, routedSchema?: typeof toolDef) {
        const { jobId, body, execution } = await pendingAdmission(withTools, contextEnvelope, routedSchema);
        expect(await reconcileBackgroundJobHistory(memoryJobProvider, (await memoryJobProvider.getJob(jobId, 'owner'))!)).toBe('ready');
        const now = Date.now();
        await memoryJobProvider.claimJob!(jobId, 'worker', now, now + 60000);
        const context = {
            body, apiKey: 'fixture-key', userId: 'owner', workspaceId: 'workspace',
            threadId: 'thread', messageId: 'assistant', referer: 'http://localhost',
            execution, leaseOwner: 'worker',
        };
        return { jobId, context, body };
    }
    async function saveGuardedMarker(jobId: string, owner: string, sequence: number) {
        const job = await memoryJobProvider.getJob(jobId, 'owner');
        const execution = job?.execution as BackgroundJobExecution;
        const marker = { version: 1 as const, sequence, state: 'started' as const };
        expect(await memoryJobProvider.updateJobExecution!(jobId, { ...execution, delegationRecoveryPolicy: 'v1',
            delegationDispatchSequence: sequence, delegationDispatch: marker }, owner)).toBe(true);
        return marker;
    }
    function response(prompt: number | undefined, tool = false) {
        const usage = prompt === undefined ? [] : [
            { id: tool ? 'request-1' : 'request-2', model: 'test-model', choices: [], usage: { prompt_tokens: prompt, completion_tokens: 12 } },
            { id: tool ? 'request-1' : 'request-2', model: 'test-model', choices: [], usage: { prompt_tokens: prompt, completion_tokens: 12 } },
            { choices: [], usage: { prompt_tokens: -1, completion_tokens: 12 } },
        ];
        return new Response(makeSseStream([
            { choices: [{ delta: tool ? {
                tool_calls: [{ index: 0, id: 'call-1', function: { name: 'server_echo', arguments: '{"value":"ok"}' } }],
            } : { content: 'answer' }, finish_reason: tool ? 'tool_calls' : 'stop' }] },
            ...usage,
        ]));
    }
    async function terminal(jobId: string) {
        const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        expect(job.historyPhase).toBe('finalization_pending');
        expect(await reconcileBackgroundJobHistory(memoryJobProvider, job)).toBe('committed');
        const reloaded = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        expect(await reconcileBackgroundJobHistory(memoryJobProvider, reloaded)).toBe('unchanged');
        expect(finalize).toHaveBeenCalledOnce();
        expect(delivered[0]?.status).toBe(job.status);
        return { job: reloaded, snapshot: delivered[0]! };
    }

    it.each([false, true])('keeps OpenAI state on the tool round and commits measured usage (tools %s)', async tools => {
        const { jobId, context, body } = await admitted(tools);
        body.model = '@openai/gpt-5.4';
        const state = { type: 'reasoning', encrypted_content: 'synthetic' };
        const call = { type: 'function_call', call_id: 'c1', name: 'server_echo', arguments: '{"value":" ok "}' };
        const upstream = vi.fn(async (_url: string, init: RequestInit) => {
            const input = JSON.parse(String(init.body)).input;
            const firstRound = tools && input.length === 1;
            if (tools && !firstRound) expect(input.slice(1)).toEqual([
                state, { role: 'assistant', content: [{ type: 'output_text', text: '' }] }, call,
                { type: 'function_call_output', call_id: 'c1', output: ' ok ' },
            ]);
            return new Response(makeSseStream([
                { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
                ...(firstRound ? [] : [{ type: 'response.output_text.delta', delta: 'answer' }]),
                { type: 'response.completed', response: {
                    id: firstRound ? 'r1' : 'r2', model: 'gpt-5.4-snapshot', output: firstRound ? [state, call] : [],
                    usage: { input_tokens: firstRound ? 11 : 13, output_tokens: 2, output_tokens_details: { reasoning_tokens: 1 } },
                } },
            ]));
        });
        vi.stubGlobal('fetch', upstream);
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        expect(upstream).toHaveBeenCalledTimes(tools ? 2 : 1);
        const { job, snapshot } = await terminal(jobId);
        expect(snapshot).toMatchObject({ status: 'complete', content: 'answer', reasoning: tools ? 'thinkingthinking' : 'thinking',
            usage: { model: body.model, request_id: 'r2', prompt_tokens: 13, iteration: tools ? 2 : 1,
                totals: { requests: tools ? 2 : 1, prompt_tokens: tools ? 24 : 13, reasoning_tokens: tools ? 2 : 1 } } });
        expect(job.chunksReceived).toBe(1);
    });

    it.each([false, true])('strips host fields and preserves partial output on unverified EOF (tools %s)', async tools => {
        const { jobId, context, body } = await admitted(tools);
        Object.assign(body, { _backgroundMode: 'chat', _backgroundAdmissionId: 'fixture', _toolRuntime: {},
            _clientDeviceId: 'fixture', _streamedFieldMode: 'delta', _delegationDefaults: {}, _mediaDefaults: {}, _durableDelegation: false });
        const upstream = vi.fn(async (_url: string, init: RequestInit) => {
            expect(Object.keys(JSON.parse(String(init.body))).filter(key => key.startsWith('_'))).toEqual([]);
            return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        });
        vi.stubGlobal('fetch', upstream);
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ kind: 'protocol' });
        expect(upstream).toHaveBeenCalledOnce();
        expect((await terminal(jobId)).snapshot).toMatchObject({ status: 'error', content: 'partial' });
    });

    it.each([false, true])('keeps repeated digits in saved continuations (tools %s)', async (tools) => {
        const { jobId, context } = await admitted(tools);
        Object.assign(context.execution, { contentBase: 'Total: 100', continuation: { prefix: '>>' } });
        context.execution.history.kind = 'continuation';
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeTextResponse('>>00 items.')));
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        const { snapshot } = await terminal(jobId);
        expect(snapshot.content).toBe('Total: 10000 items.');
    });

    it.each([
        [false, 'disconnect'], [true, 'disconnect'],
        [false, 'partial marker'], [true, 'partial marker'],
        [false, 'lease loss'], [true, 'lease loss'],
        [false, 'budget'], [true, 'budget'],
    ] as const)('fences interrupted continuation text (tools %s, %s)', async (tools, scenario) => {
        const { jobId, context } = await admitted(tools);
        const contentBase = 'She opened the door and he';
        Object.assign(context.execution, {
            contentBase, continuation: { prefix: '>>' },
            reasoningBase: scenario === 'budget' ? 'x'.repeat(MAX_CANONICAL_MESSAGE_OUTPUT_BYTES) : '',
        });
        context.execution.history.kind = 'continuation';
        const parts = scenario === 'partial marker' ? ['>'] : ['>', '> opened', ' the door'];
        vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
            async pull(controller) {
                if (!parts.length) {
                    if (scenario === 'lease loss') {
                        const now = Date.now();
                        await memoryJobProvider.claimJob!(jobId, 'successor', now + 60001, now + 120000);
                    }
                    return controller.error(new Error('Provider disconnected'));
                }
                const event = { choices: [{ delta: { content: parts.shift() } }] };
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            },
        }))));
        const run = executeBackgroundJob(jobId, context, memoryJobProvider);
        if (scenario === 'lease loss') {
            await expect(run).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
            expect(getJobLiveState(jobId)?.content).toBe(contentBase);
            expect(finalize).not.toHaveBeenCalled();
            return;
        }
        await expect(run).rejects.toThrow();
        const { job, snapshot } = await terminal(jobId);
        expect(job.status).toBe('error');
        expect(snapshot.content).toBe(scenario === 'disconnect' ? contentBase + ' opened the door' : contentBase);
    });

    describe.each([false, true])('Stop during a continuation (tools %s)', (tools) => {
        const contentBase = 'She opened the door and he';

        /** Runs until every part has been read and is still held, then hands control to the test. */
        async function holdContinuation(parts: string[], options: { base?: string; overLimit?: boolean } = {}) {
            const { jobId, context } = await admitted(tools);
            const base = options.base ?? contentBase;
            Object.assign(context.execution, {
                contentBase: base, continuation: { prefix: '>>' },
                reasoningBase: options.overLimit ? 'x'.repeat(MAX_CANONICAL_MESSAGE_OUTPUT_BYTES) : '',
            });
            context.execution.history.kind = 'continuation';
            let consumed!: () => void;
            const held = new Promise<void>(resolve => { consumed = resolve; });
            let upstream!: ReadableStreamDefaultController<Uint8Array>;
            vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
                start(controller) { upstream = controller; },
                pull(controller) {
                    const content = parts.shift();
                    // Pulled again only after the previous part was read.
                    if (content === undefined) { setTimeout(consumed, 10); return; }
                    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
                },
            }, { highWaterMark: 0 }))));
            const worker = new AbortController();
            const run = executeBackgroundJob(jobId, context, memoryJobProvider, worker.signal);
            const outcome = run.then(() => 'returned', (error: Error) => error.name);
            await held;
            expect(getJobLiveState(jobId)?.content).toBe(base);
            const published: unknown[] = [];
            registerJobStream(jobId, event => { published.push(event); });
            return { jobId, outcome, published, upstream,
                abort: () => worker.abort(new DOMException('Job stopped by user', 'AbortError')) };
        }

        it.each([
            ['a held phrase', contentBase, ['>', '> opened', ' the door'], contentBase + ' opened the door'],
            ['a held character', 'Hello', ['!'], 'Hello!'],
            ['a finished replay', contentBase, ['>>and he'], contentBase],
            ['half a marker', contentBase, ['>'], contentBase],
            ['a long unfinished replay', 'The quick brown fox jumps over the lazy dog', ['>>The quick brown fox jumps over'], 'The quick brown fox jumps over the lazy dog'],
        ])('settles %s', async (_name, base, parts, expected) => {
            const { jobId, outcome, published, abort } = await holdContinuation([...parts], { base });
            await memoryJobProvider.abortJob(jobId, 'owner');
            abort();
            expect(await outcome).toBe('returned');
            const { job, snapshot } = await terminal(jobId);
            expect(job).toMatchObject({ status: 'aborted', content: expected });
            expect(snapshot.content).toBe(expected);
            expect(published).toMatchObject([{ type: 'status', status: 'aborted', content: expected }]);
        });

        it('keeps held text when the worker first sees Stop in the stored job', async () => {
            const { jobId, outcome, upstream } = await holdContinuation(['>> opened the door']);
            await memoryJobProvider.abortJob(jobId, 'owner');
            upstream.error(new Error('Provider disconnected'));
            expect(await outcome).toBe('returned');
            expect((await terminal(jobId)).snapshot.content).toBe(contentBase + ' opened the door');
        });

        it('saves the accepted text when held text exceeds the output limit', async () => {
            const { jobId, outcome, abort } = await holdContinuation(['>> opened the door'], { overLimit: true });
            await memoryJobProvider.abortJob(jobId, 'owner');
            abort();
            expect(await outcome).toBe('returned');
            const { job, snapshot } = await terminal(jobId);
            expect(job.status).toBe('aborted');
            expect(snapshot.content).toBe(contentBase);
        });

        it.each(['lease taken over', 'lease lost at the final write', 'row already aborted'])('publishes nothing with the %s', async (scenario) => {
            const { jobId, outcome, published, abort } = await holdContinuation(['>> opened the door']);
            const now = Date.now();
            const takeOver = () => memoryJobProvider.claimJob!(jobId, 'successor', now + 60001, now + 120000);
            if (scenario === 'lease taken over') await takeOver();
            if (scenario === 'row already aborted') {
                // Stop settles the row itself once the worker lease has expired.
                const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60001);
                await memoryJobProvider.abortJob(jobId, 'owner');
                clock.mockRestore();
            } else {
                await memoryJobProvider.abortJob(jobId, 'owner');
            }
            if (scenario === 'lease lost at the final write') {
                const save = memoryJobProvider.saveTerminalSnapshot.bind(memoryJobProvider);
                vi.spyOn(memoryJobProvider, 'saveTerminalSnapshot').mockImplementation(async (...args) => {
                    await takeOver();
                    return save(...args);
                });
            }
            const before = (await memoryJobProvider.getJob(jobId, 'owner'))!.content;
            abort();
            expect(await outcome).toBe('BackgroundJobLeaseLostError');
            const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
            expect(job.content).toBe(before);
            expect(job.status).toBe(scenario === 'row already aborted' ? 'aborted' : 'streaming');
            expect(published).toEqual([]);
            expect(getJobLiveState(jobId)?.content).toBe(contentBase);
        });
    });

    it('classifies history failures from structured metadata, not their wording', async () => {
        const { jobId } = await admitted(false);
        await memoryJobProvider.setHistoryPhase!(jobId, 'finalization_pending', { from: ['ready'] });
        const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        job.status = 'complete';
        job.completedAt = Date.now();
        finalize.mockRejectedValueOnce(new Error('invalid response from temporary upstream outage'));
        await expect(reconcileBackgroundJobHistory(memoryJobProvider, job)).rejects.toThrow('temporary upstream');
        finalize.mockImplementationOnce(() => { throw Object.assign(new Error('rejected synchronously'), { code: 'FORBIDDEN' }); });
        await expect(reconcileBackgroundJobHistory(memoryJobProvider, job)).resolves.toBe('blocked');
        await memoryJobProvider.setHistoryPhase!(jobId, 'finalization_pending', { from: ['blocked'] });
        finalize.mockRejectedValueOnce(Object.assign(new Error('request rejected'), { code: 'OVERSIZED' }));
        await expect(reconcileBackgroundJobHistory(memoryJobProvider, job)).resolves.toBe('blocked');
        await memoryJobProvider.setHistoryPhase!(jobId, 'finalization_pending', { from: ['blocked'] });
        finalize.mockRejectedValueOnce(Object.assign(new Error('request rejected'), { status: 403 }));
        await expect(reconcileBackgroundJobHistory(memoryJobProvider, job)).resolves.toBe('blocked');
        await memoryJobProvider.setHistoryPhase!(jobId, 'finalization_pending', { from: ['blocked'] });
        finalize.mockRejectedValueOnce({ data: { code: 'ERR_VALIDATION' } });
        await expect(reconcileBackgroundJobHistory(memoryJobProvider, job)).resolves.toBe('blocked');
    });

    it('retains nine ordinary source reads without consuming the answer budget', async () => {
        const output = 'source 🌱 "'.repeat(900);
        const answer = 'A useful final answer. '.repeat(1200);
        const execute = vi.fn(() => output);
        registerServerTool(toolDef, execute, { override: true });
        const { jobId, context } = await admitted(true);
        const calls = Array.from({ length: 9 }, (_, index) => ({ index, id: `read-${index}`,
            function: { name: 'server_echo', arguments: JSON.stringify({ value: String(index) }) } }));
        const fetchMock = vi.fn().mockResolvedValueOnce(new Response(makeSseStream([
            { choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] },
        ]))).mockResolvedValueOnce(new Response(makeSseStream([
            { choices: [{ delta: { content: answer }, finish_reason: 'stop' }] },
        ])));
        vi.stubGlobal('fetch', fetchMock);
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        const { snapshot } = await terminal(jobId);
        expect(snapshot.status).toBe('complete');
        expect(snapshot.content).toBe(answer);
        expect(execute).toHaveBeenCalledTimes(9);
        expect(snapshot.toolCalls).toHaveLength(9);
        for (const call of snapshot.toolCalls! as { result: string }[]) {
            expect(call.result).toMatch(/^or3-tool-result:v1\//);
            expect(await readToolResultStorage(call.result, async id => artifacts.get(id))).toBe(output);
        }
        const resumedBody = JSON.parse(fetchMock.mock.calls[1]![1].body);
        expect(resumedBody.messages.filter((message: { role: string }) => message.role === 'tool'))
            .toHaveLength(9);
        for (const message of resumedBody.messages.filter((message: { role: string }) => message.role === 'tool'))
            expect(message.content[0].text).toBe(output);
    });

    it('keeps large background tool results inline when the provider cannot retain chunks', async () => {
        const output = 'x'.repeat(20 * 1024);
        const { jobId, context } = await admitted(true);
        registerServerTool(toolDef, () => output, { override: true });
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1' },
            readChatHistory: async () => ({ status: 'ok', project_ownership: 'resolved', thread: { id: 'thread', clock: 1, project_id: null } }),
            admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
            finalizeChatGeneration: finalize,
        }) as unknown as SyncGatewayAdapter });
        let requests = 0;
        vi.stubGlobal('fetch', vi.fn(async () => ++requests === 1 ? response(100, true) : response(100)));
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        const { snapshot } = await terminal(jobId);
        expect((snapshot.toolCalls![0] as { result: string }).result).toBe(output);
        expect(artifacts.size).toBe(0);
    });

    // OpenRouter reserves credit for max_tokens; a small balance refuses the
    // default allowance with the size it can afford.
    const creditRefusal = (affordable: number) => new Response(JSON.stringify({ error: { code: 402,
        message: `This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford ${affordable}.` } }),
        { status: 402, headers: { 'Content-Type': 'application/json' } });
    it.each([
        [false, 'length', 'output_limit'], [true, 'length', 'output_limit'],
        [false, 'content_filter', 'provider_refused'],
    ] as const)('commits the provider cutoff or refusal to canonical history (tools %s, finish %s)', async (withTools, finishReason, notice) => {
        const { jobId, context } = await admitted(withTools);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(makeSseStream([
            { choices: [{ delta: { content: 'Partial reply' }, finish_reason: finishReason }] },
        ]))));
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        const { snapshot } = await terminal(jobId);
        expect(snapshot).toMatchObject({ status: 'complete', content: 'Partial reply', error: notice });
    });
    it.each([false, true])('retries a default reply allowance once at the affordable size (tools: %s)', async (withTools) => {
        const { jobId, context } = await admitted(withTools, { version: 1, user_max_context_tokens: null, requested_completion_tokens: null });
        const sent: Record<string, unknown>[] = [];
        const replies = [creditRefusal(2_048), response(100)];
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => { sent.push(JSON.parse(init.body)); return replies.shift()!; }));
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        expect(sent.map((body) => body.max_tokens)).toEqual([4_096, 2_048]);
        const { snapshot } = await terminal(jobId);
        expect(snapshot.status).toBe('complete'); expect(snapshot.content).toBe('answer');
    });
    it.each([false, true])('does not retry a credit refusal after losing the lease (tools: %s)', async (withTools) => {
        const { jobId, context } = await admitted(withTools, { version: 1, user_max_context_tokens: null, requested_completion_tokens: null });
        const fetchUpstream = vi.fn(async () => response(100)).mockImplementationOnce(async () => {
            const expiredAt = Date.now() + 60_001;
            const newClaim = await memoryJobProvider.claimJob!(jobId, 'survivor', expiredAt, expiredAt + 60_000);
            expect(newClaim?.leaseOwner).toBe('survivor');
            return creditRefusal(2_048);
        });
        vi.stubGlobal('fetch', fetchUpstream);
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect(fetchUpstream).toHaveBeenCalledOnce();
    });
    it.each([false, true])('does not replay a credit-refused guarded request (tools: %s)', async (withTools) => {
        const { jobId, context } = await admitted(withTools, { version: 1, user_max_context_tokens: null, requested_completion_tokens: null });
        Object.assign(context.execution, { delegationRecoveryPolicy: 'v1' });
        const provider = { ...memoryJobProvider, beginDelegationDispatch: vi.fn((id: string, owner: string) => saveGuardedMarker(id, owner, 1)) };
        vi.stubGlobal('fetch', vi.fn(async () => creditRefusal(2_048)));
        await expect(executeBackgroundJob(jobId, context, provider)).rejects.toMatchObject({ code: 'ERR_CREDITS', status: 402 });
        expect(fetch).toHaveBeenCalledOnce();
        expect(provider.beginDelegationDispatch).toHaveBeenCalledOnce();
    });

    it('checkpoints a guarded tool-call iteration before executing the tool and requesting again', async () => {
        const { jobId, context } = await admitted(true);
        Object.assign(context.execution, { delegationRecoveryPolicy: 'v1' });
        const order: string[] = [];
        let sequence = 0;
        const provider = { ...memoryJobProvider,
            beginDelegationDispatch: vi.fn(async (id: string, owner: string) => { order.push('marker'); return saveGuardedMarker(id, owner, ++sequence); }),
            commitDelegationDispatch: vi.fn(async (_jobId: string, _owner: string, _sequence: number, checkpoint: BackgroundJobExecution) => {
                order.push('checkpoint');
                expect(checkpoint.pendingToolCalls?.map(call => call.id)).toEqual(['call-1']);
                expect(checkpoint.delegationDispatch).toBeUndefined();
                return true;
            }),
        };
        registerServerTool(toolDef, () => { order.push('tool'); return 'ok'; }, { override: true });
        let requests = 0;
        vi.stubGlobal('fetch', vi.fn(async () => { order.push('request'); return ++requests === 1 ? response(100, true) : response(100); }));
        await executeBackgroundJob(jobId, context, provider);
        expect(order).toEqual(['marker', 'request', 'checkpoint', 'tool', 'marker', 'request']);
    });

    it.each(['park', 'stop', 'provider-error', 'child-error', 'child-context', 'existing-chat'] as const)('handles a guarded delegation during %s without running later tools', async scenario => {
        contextCatalog.reasoning = true;
        const { jobId, context, body } = await admitted(false, { version: 1, user_max_context_tokens: 50_000, requested_completion_tokens: null });
        const delegate: ToolDefinition = { type: 'function', function: { name: 'delegate_chat', description: 'Delegate',
            parameters: { type: 'object', properties: {} } }, runtime: 'client' };
        const instruction = { role: 'system', content: 'Selected instruction' };
        Object.assign(body, { messages: [instruction, { role: 'user', content: 'Private parent history' }],
            tools: [delegate, toolDef], _toolRuntime: { delegate_chat: 'client', server_echo: 'server' } });
        Object.assign(context.execution, { delegationRecoveryPolicy: 'v1', delegationDefaults: { version: 1, instructions: [instruction] } });
        await memoryJobProvider.updateJobExecution!(jobId, context.execution, 'worker');
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1', delegationTerminalHistory: 'v1' },
            readChatHistory: async (_actor: unknown, query: { thread_id: string }) => ({ status: 'ok', project_ownership: 'resolved',
                thread: { id: query.thread_id, clock: 1, project_id: null } }),
            admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
            finalizeChatGeneration: finalize, retainChatToolResult: async () => {}, readChatToolResult: async () => null,
        }) as unknown as SyncGatewayAdapter });
        const later = vi.fn(() => 'unexpected');
        registerServerTool(toolDef, later, { override: true });
        let parked: BackgroundJobExecution | undefined;
        let abortChecks = 0;
        let dispatchSequence = 0;
        const provider = { ...memoryJobProvider, delegationCoordinatorVersion: 1,
            checkJobAborted: async () => { abortChecks++; return scenario === 'stop' && contextCatalog.calls >= 2; },
            getShutdownBlockerCount: async () => 0,
            parkDelegationWait: async (_job: string, _owner: string, checkpoint: BackgroundJobExecution) => {
                if (scenario === 'provider-error') throw new Error('private-provider-secret');
                parked = checkpoint; return true;
            },
            claimNextDelegationWait: async () => null, admitDelegationChild: async () => ({ status: 'not-owned' }),
            commitDelegationWait: async () => false, cleanupDelegationWait: async () => 'not-owned',
            stopInvalidDelegationWait: async () => 'valid',
            deferDelegationHistory: async () => false,
            expireDelegationWait: async () => 'not-owned', resumeDelegationWait: async () => ({ status: 'not-owned' }),
            beginDelegationDispatch: (id: string, owner: string) => saveGuardedMarker(id, owner, ++dispatchSequence),
            commitDelegationDispatch: async (id: string, owner: string, _sequence: number, checkpoint: BackgroundJobExecution) =>
                memoryJobProvider.updateJobExecution!(id, checkpoint, owner),
        } as unknown as DurableBackgroundJobProvider;
        const args = JSON.stringify(scenario === 'existing-chat' ? { task: 'Continue research', threadId: 'existing-chat' } :
            { tasks: [{ task: 'Research the topic', model: 'Test', variant: 'nitro', reasoningEffort: 'high' },
                { task: 'Compare another model', model: 'missing-model' }, { task: '' }] });
        if (scenario === 'child-error' || scenario === 'child-context') {
            const admission = await import('../../chat/context-admission');
            const { ChatContextAdmissionError } = await import('~~/shared/chat/context-budget');
            const original = admission.admitServerProviderBody;
            vi.spyOn(admission, 'admitServerProviderBody').mockImplementation(async (request, policy, signal) => {
                if (JSON.stringify(request.messages).includes('Research the topic')) {
                    if (scenario === 'child-context') throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
                    throw new Error('private-child-secret');
                }
                return original(request, policy, signal);
            });
        }
        const requests: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            requests.push(String(init.body));
            return requests.length === 1 ? new Response(makeSseStream([{ choices: [{ delta: { tool_calls: [
                { index: 0, id: 'call-1', function: { name: 'delegate_chat', arguments: args } },
                ...(scenario === 'provider-error' || scenario === 'existing-chat' ? [] : [{ index: 1, id: 'later', function: { name: 'server_echo', arguments: '{"value":"later"}' } }]),
            ] }, finish_reason: 'tool_calls' }] }])) : response(100);
        }));
        if (scenario === 'stop') {
            await expect(executeBackgroundJob(jobId, context, provider)).rejects.toMatchObject({ name: 'AbortError' });
            expect(abortChecks).toBeGreaterThan(0);
            expect(contextCatalog.calls).toBe(2);
            const job = await memoryJobProvider.getJob(jobId, 'owner');
            expect((job?.execution as BackgroundJobExecution).checkpointedToolCallIds ?? []).not.toContain('call-1');
            expect(job?.tool_calls?.find(call => call.id === 'call-1')?.status).toBe('pending');
        } else if (scenario === 'provider-error') {
            await expect(executeBackgroundJob(jobId, context, provider)).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
            expect(fetch).toHaveBeenCalledOnce();
            expect(parked).toBeUndefined();
            const job = await memoryJobProvider.getJob(jobId, 'owner');
            expect(job?.tool_calls?.find(call => call.id === 'call-1')?.status).toBe('pending');
            expect(JSON.stringify(job?.tool_calls)).not.toContain('private-provider-secret');
            return;
        } else await executeBackgroundJob(jobId, context, provider);
        if (scenario === 'existing-chat') {
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(parked).toBeUndefined();
            expect(requests[1]).toContain('Continuing an existing chat is unavailable for durable delegation.');
            expect(requests[1]).not.toContain('private-provider-secret');
            const job = await memoryJobProvider.getJob(jobId, 'owner');
            expect(JSON.stringify(job?.tool_calls)).not.toContain('private-provider-secret');
            return;
        }
        expect(fetch).toHaveBeenCalledOnce();
        expect(later).not.toHaveBeenCalled();
        if (scenario === 'stop') { expect(parked).toBeUndefined(); return; }
        if (scenario === 'child-error' || scenario === 'child-context') {
            expect(parked?.delegationWait?.children[0]).toMatchObject({ kind: 'rejected',
                settlement: { kind: 'unavailable', code: scenario === 'child-error' ? 'Delegated chat is unavailable.' :
                    'Model capacity is unavailable. Refresh models or choose a model with known capacity.' } });
            expect(JSON.stringify(parked)).not.toContain('private-child-secret');
            const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
            const resumed = buildDelegationResume({ ...job, execution: parked }, {});
            expect(resumed.execution.body.messages).toEqual([
                ...(parked!.body.messages as unknown[]),
                { role: 'tool', tool_call_id: 'call-1', name: 'delegate_chat', content: [{ type: 'text', text: resumed.rawResult }] },
            ]);
            expect(resumed.execution.pendingToolCalls?.map(call => call.id)).toEqual(['later']);
            expect(resumed.execution.checkpointedToolCallIds).toContain('call-1');
            return;
        }
        expect(parked?.pendingToolCalls?.map(call => call.id)).toEqual(['call-1', 'later']);
        expect(parked?.delegationWait?.children).toMatchObject([
            { kind: 'prepared', index: 0, request: { task: 'Research the topic', model: 'test-model:nitro' },
                admission: { body: { model: 'test-model:nitro', reasoning: { effort: 'high' },
                    messages: [instruction, { role: 'user', content: 'Research the topic' }],
                    _context: { user_max_context_tokens: 50_000 } } } },
            { kind: 'rejected', index: 1, settlement: { kind: 'unavailable', code: expect.stringContaining('Model not found') } },
            { kind: 'rejected', index: 2, settlement: { kind: 'unavailable', code: 'Invalid delegated task.' } },
        ]);
    });

    it('records an interrupted guarded stream as unknown and does not dispatch twice', async () => {
        const { jobId, context } = await admitted(true);
        Object.assign(context.execution, { delegationRecoveryPolicy: 'v1' });
        const provider = { ...memoryJobProvider, beginDelegationDispatch: vi.fn((id: string, owner: string) => saveGuardedMarker(id, owner, 1)) };
        const interrupted = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('connection lost')); } });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(interrupted)));
        await expect(executeBackgroundJob(jobId, context, provider)).rejects.toThrow();
        expect(fetch).toHaveBeenCalledOnce();
        const job = await memoryJobProvider.getJob(jobId, 'owner');
        expect(job?.status).toBe('error');
        expect(normalizeError(job?.error)).toMatchObject({ code: 'ERR_MODEL_OUTCOME_UNKNOWN', retryable: false });
    });

    it('does not contact the model if the guarded dispatch fence is lost', async () => {
        const { jobId, context } = await admitted(false);
        Object.assign(context.execution, { delegationRecoveryPolicy: 'v1' });
        const provider = { ...memoryJobProvider, beginDelegationDispatch: vi.fn(async () => null) };
        vi.stubGlobal('fetch', vi.fn());
        await expect(executeBackgroundJob(jobId, context, provider)).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect(fetch).not.toHaveBeenCalled();
    });
    it.each([
        ['an explicit reply allowance', 4_096, 2_048],
        ['an affordable size too small for a useful reply', null, 512],
    ])('keeps the credit error for %s', async (_label, requested, affordable) => {
        const { jobId, context } = await admitted(false, { version: 1, user_max_context_tokens: null, requested_completion_tokens: requested });
        vi.stubGlobal('fetch', vi.fn(async () => creditRefusal(affordable)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ code: 'ERR_CREDITS', status: 402 });
        expect(fetch).toHaveBeenCalledOnce();
    });

    // A job retries unattended, so a refusal that never ends must stay bounded here too.
    it.each([[402, false], [402, true], [500, false], [500, true]])(
        'bounds an endless %i refusal without resending (tools: %s)', async (status, withTools) => {
            const { jobId, context } = await admitted(withTools, { version: 1, user_max_context_tokens: null, requested_completion_tokens: null });
            const head = new TextEncoder().encode('fewer max_tokens, can only afford 2048. ');
            const filler = new Uint8Array(16 * 1024).fill(32);
            let pulled = 0; let cancelled = false;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    // Stops only to end an unbounded read.
                    if (pulled >= 8 * 1024 * 1024) return controller.close();
                    const chunk = pulled ? filler : head;
                    pulled += chunk.byteLength;
                    controller.enqueue(chunk);
                },
                cancel() { cancelled = true; },
            }, { highWaterMark: 0 });
            vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(body, { status }))
                .mockImplementation(async () => response(100)));
            await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ status,
                ...(status === 402 ? { code: 'ERR_CREDITS' } : {}) });
            expect(fetch).toHaveBeenCalledOnce();
            expect(cancelled).toBe(true);
            expect(pulled).toBeLessThanOrEqual(128 * 1024);
        });

    it('retains separate tool rounds even when their results share a text offset', async () => {
        const { jobId, context } = await admitted(true);
        const replies = [
            new Response(makeSseStream([
                { choices: [{ delta: { content: 'Searching.' } }] },
                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'server_echo', arguments: '{"value":"ok"}' } }] },
                    finish_reason: 'tool_calls' }] },
            ])),
            new Response(makeSseStream([
                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-2', function: { name: 'server_echo', arguments: '{"value":"more"}' } }] },
                    finish_reason: 'tool_calls' }] },
            ])),
            response(undefined),
        ];
        vi.stubGlobal('fetch', vi.fn(async () => replies.shift()!));
        const events: unknown[] = [];
        const dispose = registerJobStream(jobId, event => events.push(event));
        try {
            await executeBackgroundJob(jobId, context, memoryJobProvider);
        } finally {
            dispose();
        }
        expect(events).toContainEqual(expect.objectContaining({
            type: 'status', status: 'streaming', tool_calls: expect.arrayContaining([
                expect.objectContaining({ id: 'call-1', status: 'pending', text_offset: 10 }),
            ]),
        }));
        const { snapshot } = await terminal(jobId);
        expect(snapshot.content).toBe('Searching.answer');
        expect(snapshot.toolCalls).toEqual([
            expect.objectContaining({ id: 'call-1', status: 'complete', text_offset: 10, tool_round: 0, tool_round_position: 0 }),
            expect.objectContaining({ id: 'call-2', status: 'complete', text_offset: 10, tool_round: 1, tool_round_position: 0 }),
        ]);
    });

    it.each([false, true])('refuses resumed inference after ownership changes (tools: %s)', async withTools => {
        const { jobId, context } = await admitted(withTools);
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1' },
            readChatHistory: async () => ({ status: 'ok', project_ownership: 'resolved', thread: { id: 'thread', clock: 2, project_id: 'project' } }),
            admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
            finalizeChatGeneration: finalize,
            retainChatToolResult: async () => {},
        }) as unknown as SyncGatewayAdapter });
        vi.stubGlobal('fetch', vi.fn(async () => response(100)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow(/project/i);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('rechecks ownership between tool-loop model requests', async () => {
        let projectId: string | null = null;
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1' },
            readChatHistory: async () => ({ status: 'ok', project_ownership: 'resolved', thread: { id: 'thread', clock: 1, project_id: projectId } }),
            admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
            finalizeChatGeneration: finalize,
            retainChatToolResult: async () => {},
        }) as unknown as SyncGatewayAdapter });
        const { jobId, context } = await admitted(true);
        registerServerTool(toolDef, () => { projectId = 'project'; return 'accepted result'; }, { override: true });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(100, true)).mockResolvedValueOnce(response(200)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow(/project/i);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it.each(['viewer', null] as const)('blocks a recovered plain-text job after membership becomes %s', async (role) => {
        const { jobId, context } = await admitted(false);
        registerAuthWorkspaceStore({ id: 'usage-boundary', create: () => ({
            listUserWorkspaces: async () => role ? [{ id: 'workspace', name: 'Fixture', role }] : [],
        }) as unknown as AuthWorkspaceStore });
        vi.stubGlobal('fetch', vi.fn(async () => response(100)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each(['viewer', null, 'owner'] as const)('uses current membership %s when a held canonical ownership read resumes', async (nextRole) => {
        const { jobId, context } = await admitted(false);
        let role: 'owner' | 'viewer' | null = 'owner';
        registerAuthWorkspaceStore({ id: 'usage-boundary', create: () => ({
            listUserWorkspaces: async () => role ? [{ id: 'workspace', name: 'Fixture', role }] : [],
        }) as unknown as AuthWorkspaceStore });
        let resume!: () => void;
        const held = new Promise<void>(resolve => { resume = resolve; });
        const read = vi.fn(async () => {
            await held;
            return { status: 'ok', project_ownership: 'resolved', thread: { id: 'thread', clock: 1, project_id: null } };
        });
        registerSyncGatewayAdapter({ id: 'usage-boundary', create: () => ({
            capabilities: { backgroundGenerationHistory: 'v1', canonicalChatHistory: 'v1' },
            readChatHistory: read,
            admitChatGeneration: async () => ({ status: 'admitted', replayed: false, serverVersion: 1 }),
            finalizeChatGeneration: finalize,
            retainChatToolResult: async () => {},
        }) as unknown as SyncGatewayAdapter });
        const fetch = vi.fn(async () => response(100));
        vi.stubGlobal('fetch', fetch);
        const execution = executeBackgroundJob(jobId, context, memoryJobProvider);
        // Attach the rejection assertion before releasing the suspended task.
        const outcome = nextRole === 'owner'
            ? execution : expect(execution).rejects.toThrow(nextRole === null ? 'Workspace access is unavailable' : 'Forbidden');
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        role = nextRole;
        resume();
        await outcome;
        expect(fetch).toHaveBeenCalledTimes(nextRole === 'owner' ? 1 : 0);
    });

    it.each(['viewer', null] as const)('blocks another model request after membership becomes %s during a tool', async (role) => {
        const { jobId, context } = await admitted(true);
        registerServerTool(toolDef, () => {
            registerAuthWorkspaceStore({ id: 'usage-boundary', create: () => ({
                listUserWorkspaces: async () => role ? [{ id: 'workspace', name: 'Fixture', role }] : [],
            }) as unknown as AuthWorkspaceStore });
            return 'accepted result';
        }, { override: true });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(100, true)).mockResolvedValueOnce(response(200)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow();
        expect(fetch).toHaveBeenCalledOnce();
    });

    it('rejects a restored oversized captured maximum before reopening the provider', async () => {
        const { jobId, context } = await admitted(false, { version: 1, user_max_context_tokens: 20, requested_completion_tokens: null });
        vi.stubGlobal('fetch', vi.fn(async () => response(100)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ code: 'context_full' });
        expect(fetch).not.toHaveBeenCalled(); expect(contextCatalog.calls).toBe(1);
    });

    // Failure inventory: a fresh schema description can exceed the next request's budget.
    // A replay can exceed it by appending a second copy of a previously admitted schema.
    it.each([false, true])('budgets background discoveries before continuing (replayed: %s)', async replay => {
        const largeTool = { ...toolDef, function: { ...toolDef.function,
            description: 'Echo a value. Detailed schema instructions. '.repeat(replay ? 65 : 450) } };
        const { jobId, context } = await admitted(true, { version: 1, user_max_context_tokens: replay ? 1400 : 700,
            requested_completion_tokens: 100 }, largeTool);
        const describe = () => makeToolCallResponse('or3_find_or_use', JSON.stringify({ action: 'describe', name: largeTool.function.name }));
        const upstream = vi.fn().mockResolvedValueOnce(describe());
        if (replay) upstream.mockResolvedValueOnce(describe());
        upstream.mockResolvedValueOnce(makeTextResponse('Done'));
        vi.stubGlobal('fetch', upstream);
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).resolves.toBeUndefined();
        expect(upstream).toHaveBeenCalledTimes(replay ? 3 : 2);
        const notice = 'Action details exceed the remaining context';
        const body = JSON.parse(upstream.mock.calls.at(-1)?.[1]?.body as string) as { messages: { role: string; content: unknown }[] };
        const lastResult = JSON.stringify(body.messages.findLast(message => message.role === 'tool')?.content);
        expect(lastResult).toContain(notice);
        expect(lastResult).not.toContain('Detailed schema instructions');
        const job = await memoryJobProvider.getJob(jobId, 'owner');
        const result = job?.tool_calls?.[0]?.result as string;
        const durableResult = await readToolResultStorage(result, async id => artifacts.get(id));
        expect(durableResult).toContain(replay ? 'Detailed schema instructions' : notice);
        if (replay) expect(upstream.mock.calls[1]?.[1]?.body).toContain('Detailed schema instructions');
    });

    it('retains one accepted oversized tool result and stops before the next request or replay', async () => {
        const { jobId, context } = await admitted(true, { version: 1, user_max_context_tokens: 500, requested_completion_tokens: null });
        const result = 'durable result '.repeat(500);
        const tool = vi.fn(() => {
            context.body._context!.user_max_context_tokens = 1_000_000;
            return result;
        });
        registerServerTool(toolDef, tool, { override: true });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(150, true)).mockResolvedValueOnce(response(250)));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toMatchObject({ code: 'context_full' });
        expect(fetch).toHaveBeenCalledOnce(); expect(tool).toHaveBeenCalledOnce();
        const job = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        if (!job.execution || !('body' in job.execution)) throw new Error('Expected native chat checkpoint');
        const reference = job.tool_calls?.[0]?.result as string;
        expect(job.tool_calls?.[0]).toMatchObject({ id: 'call-1', status: 'complete', result: expect.stringMatching(/^or3-tool-result:v1\//) });
        expect(await readToolResultStorage(reference, async id => artifacts.get(id))).toBe(result);
        expect(job.execution?.body._context).toEqual({ version: 1, user_max_context_tokens: 500, requested_completion_tokens: null });
        const restored = { ...context, body: job.execution!.body, execution: job.execution! };
        await expect(executeBackgroundJob(jobId, restored, memoryJobProvider)).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect(fetch).toHaveBeenCalledOnce(); expect(tool).toHaveBeenCalledOnce();
        expect(job.error).toContain('ERR_CONTEXT_FULL');
        const finalized = await terminal(jobId);
        expect(finalized.snapshot.toolCalls?.[0]).toMatchObject({ id: 'call-1', status: 'complete', result: reference });
        expect(finalized.snapshot.error).toContain('ERR_CONTEXT_FULL');
    });

    it('rechecks the persisted maximum after a failed terminal write and worker lease recovery without replaying the accepted tool', async () => {
        const { jobId, context } = await admitted(true, { version: 1, user_max_context_tokens: 500, requested_completion_tokens: null });
        const tool = vi.fn(() => 'accepted result '.repeat(500));
        registerServerTool(toolDef, tool, { override: true });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(150, true)).mockResolvedValueOnce(response(250)));
        vi.spyOn(memoryJobProvider, 'saveTerminalSnapshot').mockRejectedValueOnce(new Error('fixture terminal write interrupted'));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow('fixture terminal write interrupted');
        const checkpointed = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        expect(checkpointed.status).toBe('streaming');
        expect(checkpointed.tool_calls?.[0]?.status).toBe('complete');
        const recoveredAt = Date.now() + 60_001;
        expect(await memoryJobProvider.claimJob!(jobId, 'recovered-worker', recoveredAt, recoveredAt + 60_000)).toBeTruthy();
        const recovered = (await memoryJobProvider.getJob(jobId, 'owner'))!;
        if (!recovered.execution || !('body' in recovered.execution)) throw new Error('Expected native chat checkpoint');
        await expect(executeBackgroundJob(jobId, { ...context, body: recovered.execution!.body,
            execution: recovered.execution!, leaseOwner: 'recovered-worker' }, memoryJobProvider))
            .rejects.toMatchObject({ code: 'context_full' });
        expect(fetch).toHaveBeenCalledOnce(); expect(tool).toHaveBeenCalledOnce();
        expect((await memoryJobProvider.getJob(jobId, 'owner'))!.error).toContain('ERR_CONTEXT_FULL');
    });
    it.each([400, undefined])('retains the last measured tool request (%s), with immutable submitted provenance', async (lastPrompt) => {
        const { jobId, context, body } = await admitted();
        const sent: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            sent.push(JSON.parse(init.body));
            return sent.length === 1 ? response(150, true) : response(lastPrompt);
        }));
        const running = executeBackgroundJob(jobId, context, memoryJobProvider);
        body.messages[0]!.content = 'mutated after start';
        await running;
        expect(sent).toHaveLength(2);
        expect(sent[0]!.messages).toEqual([{ role: 'user', content: 'immutable original' }]);
        const { job, snapshot } = await terminal(jobId);
        const usage = readRequestUsage((job as unknown as Record<string, unknown>).usage);
        expect(usage).toMatchObject({
            prompt_tokens: lastPrompt ?? 150, completion_tokens: 12,
            request_id: lastPrompt === undefined ? 'request-1' : 'request-2',
            iteration: lastPrompt === undefined ? 1 : 2, model: 'test-model',
        });
        const measuredBody = sent[lastPrompt === undefined ? 0 : 1]!;
        const { messages, ...configuration } = measuredBody;
        const prefix = await captureUsagePrefix({
            model: 'test-model', messages: messages as [], tools: measuredBody.tools as [],
            configuration, countText: countTokensApprox,
        });
        expect(usage).toMatchObject(prefix);
        expect((snapshot as unknown as Record<string, unknown>).usage).toEqual(usage);
        expect(snapshot.toolCalls).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'call-1', status: 'complete', result: expect.stringMatching(/^or3-tool-result:v1\//) })]));
        expect(await readToolResultStorage((snapshot.toolCalls![0] as { result: string }).result, async id => artifacts.get(id))).toBe('ok');
    });
    it.each(['x'.repeat(256 * 1024), '"'.repeat(140_000)])('retains complete background tool overflow before settling a bounded history receipt (%#)', async (output) => {
        const { jobId, context } = await admitted();
        registerServerTool(toolDef, () => output, { override: true });
        let requests = 0;
        vi.stubGlobal('fetch', vi.fn(async () => ++requests === 1 ? response(150, true) : response(150)));
        await executeBackgroundJob(jobId, context, memoryJobProvider);
        const { snapshot } = await terminal(jobId);
        const saved = snapshot.toolCalls![0] as { result: string; transcript: { result: string } };
        expect(saved.result).toMatch(/^or3-tool-result:v1\//);
        expect(saved.transcript.result).toBe(saved.result);
        expect(await readToolResultStorage(saved.result, async id => artifacts.get(id))).toBe(output);
        expect(new TextEncoder().encode(JSON.stringify(snapshot)).length).toBeLessThan(256 * 1024);
    });
    it.each([false, true].flatMap(tools => ['content', 'reasoning'].map(field => ({ tools, field }))))(
        'saves accepted $field through Stop before a checkpoint (tools=$tools)', async ({ tools, field }) => {
            const { jobId, context } = await admitted(tools);
            let controller!: ReadableStreamDefaultController<Uint8Array>;
            const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
            vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)));
            const running = executeBackgroundJob(jobId, context, memoryJobProvider);
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { [field]: 'accepted before Stop' } }] })}\n\n`));
            await vi.waitFor(() => expect(getJobLiveState(jobId)?.[field === 'content' ? 'content' : 'reasoning']).toBe('accepted before Stop'));
            await memoryJobProvider.abortJob(jobId, 'owner');
            await running;
            const { snapshot } = await terminal(jobId);
            expect(snapshot.status).toBe('aborted');
            expect(snapshot[field as 'content' | 'reasoning']).toBe('accepted before Stop');
        },
    );
    it.each(['error', 'aborted'] as const)('preserves a completed measured iteration when a later request is %s', async (status) => {
        const { jobId, context } = await admitted();
        let calls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            if (++calls === 1) return response(150, true);
            if (status === 'aborted') {
                await memoryJobProvider.abortJob(jobId, 'owner');
                throw Object.assign(new Error('stopped'), { name: 'AbortError' });
            }
            throw new Error('fixture transport failed');
        }));
        const running = executeBackgroundJob(jobId, context, memoryJobProvider);
        if (status === 'error') await expect(running).rejects.toThrow('fixture transport failed');
        else await running;
        const { job, snapshot } = await terminal(jobId);
        expect(job.status).toBe(status);
        expect((job as unknown as Record<string, unknown>).usage).toMatchObject({ prompt_tokens: 150, request_id: 'request-1', iteration: 1 });
        expect((snapshot as unknown as Record<string, unknown>).usage).toEqual((job as unknown as Record<string, unknown>).usage);
    });
    it.each([150, undefined])('persists text-only final usage (%s) without fabricating an absent measurement', async (prompt) => {
        const { jobId, context, body } = await admitted(false);
        const sent: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => { sent.push(JSON.parse(init.body)); return response(prompt); }));
        const running = executeBackgroundJob(jobId, context, memoryJobProvider);
        body.messages[0]!.content = 'mutated after start';
        await running;
        const { job, snapshot } = await terminal(jobId);
        expect(sent[0]!.messages).toEqual([{ role: 'user', content: 'immutable original' }]);
        expect(snapshot.content).toBe('answer');
        if (prompt === undefined) {
            expect((job as unknown as Record<string, unknown>).usage).toBeUndefined();
            expect((snapshot as unknown as Record<string, unknown>).usage).toBeUndefined();
        } else {
            expect((job as unknown as Record<string, unknown>).usage).toMatchObject({ prompt_tokens: 150, iteration: 1, prefix_message_count: 1 });
            expect((snapshot as unknown as Record<string, unknown>).usage).toEqual((job as unknown as Record<string, unknown>).usage);
        }
    });
    it('cannot publish terminal usage after losing the actual memory-provider lease at the snapshot boundary', async () => {
        const { jobId, context } = await admitted(false);
        const statuses: string[] = [];
        registerJobStream(jobId, (event) => { if (event.type === 'status') statuses.push(event.status); });
        vi.stubGlobal('fetch', vi.fn(async () => response(150)));
        const save = memoryJobProvider.saveTerminalSnapshot!.bind(memoryJobProvider);
        vi.spyOn(memoryJobProvider, 'saveTerminalSnapshot').mockImplementation(async (...args) => {
            const now = Date.now();
            await memoryJobProvider.claimJob!(jobId, 'new-worker', now + 60001, now + 120000);
            return save(...args);
        });
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider))
            .rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect(await memoryJobProvider.getJob(jobId, 'owner')).toMatchObject({ status: 'streaming', attempts: 2, leaseOwner: 'new-worker' });
        expect(getJobLiveState(jobId)?.producing).toBe(false);
        expect((await memoryJobProvider.getJob(jobId, 'owner'))?.usage).toMatchObject({ prompt_tokens: 150 });
        expect(statuses).not.toContain('complete');
        expect(finalize).not.toHaveBeenCalled();
    });
    it('does not publish completion when its terminal snapshot was never saved', async () => {
        const { jobId, context } = await admitted(false);
        const statuses: string[] = [];
        registerJobStream(jobId, (event) => { if (event.type === 'status') statuses.push(event.status); });
        vi.stubGlobal('fetch', vi.fn(async () => response(150)));
        vi.spyOn(memoryJobProvider, 'saveTerminalSnapshot').mockRejectedValue(new Error('fixture storage unavailable'));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider)).rejects.toThrow('fixture storage unavailable');
        expect((await memoryJobProvider.getJob(jobId, 'owner'))?.status).toBe('streaming');
        expect(statuses).not.toContain('complete');
        expect(finalize).not.toHaveBeenCalled();
    });
    it('fences an old worker live projection after a new attempt has restored its checkpoint', async () => {
        const { jobId, context } = await admitted();
        let calls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            if (++calls === 1) return response(150, true);
            const now = Date.now();
            const current = await memoryJobProvider.claimJob!(jobId, 'new-worker', now + 60001, now + 120000);
            emitJobStatus(jobId, 'streaming', {
                content: 'new worker checkpoint', contentLength: 21, chunksReceived: 0,
                usage: current?.usage, attempt: current?.attempts, content_reset: true,
            });
            return response(400);
        }));
        await expect(executeBackgroundJob(jobId, context, memoryJobProvider))
            .rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect(getJobLiveState(jobId)).toMatchObject({
            content: 'new worker checkpoint', attempt: 2, usage: { prompt_tokens: 150 },
        });
    });
});
