import { isShallow, watch } from 'vue';
import { createStreamAccumulator } from '~/composables/chat/useStreamAccumulator';
import { createChatViewProjection } from '../viewProjection';
import { describe, expect, it, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { TOOL_ROUTING_TOOL, toolRoutingDefinition } from '~~/shared/chat/tool-routing';
import type { AssistantPersister } from '../types';

type ForegroundRun = ReturnType<typeof import('../foregroundStream').runForegroundStreamLoop>;

const openRouterStreamMock = vi.fn();
const appendToolResultMock = vi.hoisted(() =>
    vi.fn(async (..._args: unknown[]) => ({ id: 'tool-msg' }))
);

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((nextResolve) => {
        resolve = nextResolve;
    });
    return { promise, resolve };
}

vi.mock('~/utils/chat/openrouterStream', () => ({
    openRouterStream: (...args: unknown[]) => openRouterStreamMock(...args),
    openRouterStreamWithRetry: async function* (...args: unknown[]) {
        yield* openRouterStreamMock(...args);
    },
}));

vi.mock('~/db/files', () => ({
    createOrRefFile: vi.fn(),
}));

vi.mock('~/utils/chat/transcript-repository', () => ({
    appendForegroundToolResult: (...args: unknown[]) =>
        appendToolResultMock(...args),
}));

vi.mock('~/utils/chat/files', () => ({
    dataUrlToBlob: vi.fn(),
}));

vi.mock('~/utils/chat/uiMessages', () => ({
    ensureUiMessage: (message: any) => ({
        ...message,
        text: typeof message.content === 'string' ? message.content : '',
        pending: Boolean(message.pending),
    }),
    recordRawMessage: vi.fn(),
}));

describe('runForegroundStreamLoop', () => {
    it('keeps token writes silent and publishes local edits through the shallow tail', () => {
        const accumulator = createStreamAccumulator();
        const view = createChatViewProjection([], () => accumulator);
        expect(isShallow(view.tailAssistant)).toBe(true);
        view.tailAssistant.value = { id: 'a', role: 'assistant', text: '' };
        const changed = vi.fn();
        const stop = watch(() => view.tailAssistant.value?.text, changed, { flush: 'sync' });
        view.tailAssistant.value.text += 'a';
        view.tailAssistant.value.text += 'b';
        expect(changed).not.toHaveBeenCalled();
        view.applyLocalEdit('a', 'edited');
        expect(changed).toHaveBeenCalledOnce();
        expect(accumulator.getText()).toBe('edited');
        stop();
    });

    it('publishes a completed tool only after its durable result is available', async () => {
        const { prepareToolResultStorage } = await import('~~/shared/chat/tool-result-artifact');
        const output = JSON.stringify({ version: 1, workspaceId: 'local', results: [] });
        const storage = await prepareToolResultStorage(output, {
            threadId: 'thread-1', parentAssistantId: 'assistant-result', callId: 'source-call',
        });
        const entered = deferred<void>();
        const release = deferred<void>();
        const assistantEntered = deferred<void>();
        const assistantRelease = deferred<void>();
        appendToolResultMock.mockImplementationOnce(async () => {
            entered.resolve();
            await release.promise;
            return { id: 'tool-msg', data: { content: storage.result } };
        });
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            if (++iteration === 1) yield { type: 'tool_call', tool_call: {
                id: 'source-call', type: 'function', function: { name: 'workspace_search', arguments: '{}' },
            } };
            else yield { type: 'text', text: 'Finished' };
        });
        const { runForegroundStreamLoop } = await import('../foregroundStream');
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            tools: [{ type: 'function' as const, function: { name: 'workspace_search', description: 'search', parameters: { type: 'object' as const } } }],
            modalities: ['text'], abortSignal: new AbortController().signal,
            assistantId: 'assistant-result', streamId: 'stream-result', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn(async () => ({ result: output, toolName: 'workspace_search', timedOut: false })) },
            persistAssistant: vi.fn(async (patch: Parameters<AssistantPersister>[0]) => {
                if (patch.toolCalls?.some(call => call.status === 'complete')) {
                    assistantEntered.resolve();
                    await assistantRelease.promise;
                }
                return null;
            }), assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };
        const run = runForegroundStreamLoop(ctx);
        await entered.promise;
        // A browser paint during IndexedDB persistence must not see an inline
        // result that disappears when the retained reference replaces it.
        const whileSaving = structuredClone(ctx.tailAssistant.value.toolCalls);
        release.resolve();
        await assistantEntered.promise;
        const whileSavingAssistant = structuredClone(ctx.tailAssistant.value.toolCalls);
        assistantRelease.resolve();
        await run;
        expect(whileSaving).toEqual([expect.objectContaining({ status: 'loading' })]);
        expect(whileSaving[0].result).toBeUndefined();
        expect(whileSavingAssistant).toEqual(whileSaving);
        expect(ctx.tailAssistant.value.toolCalls[0]).toMatchObject({ status: 'complete', result: storage.result });
    });

    it.each(['stored', 'url'] as const)('retains stored image deltas and refuses unsaved image URLs (%s)', async (mode) => {
        const { createStreamAccumulator } = await import('~/composables/chat/useStreamAccumulator');
        const { createOrRefFile } = await import('~/db/files');
        const { dataUrlToBlob } = await import('~/utils/chat/files');
        const { TRANSPARENT_PIXEL_GIF_DATA_URI } = await import('~/utils/chat/imagePlaceholders');
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const accumulator = createStreamAccumulator();
        vi.mocked(dataUrlToBlob).mockReturnValue(mode === 'stored' ? new Blob(['image']) : null);
        vi.mocked(createOrRefFile).mockReset();
        vi.mocked(createOrRefFile).mockResolvedValueOnce({ hash: 'first' } as any)
            .mockResolvedValueOnce({ hash: 'second' } as any);
        const first = mode === 'stored'
            ? `![file-hash:first](${TRANSPARENT_PIXEL_GIF_DATA_URI})`
            : '![generated image](data:image/png;base64,AQ==)';
        const second = mode === 'stored'
            ? `![file-hash:second](${TRANSPARENT_PIXEL_GIF_DATA_URI})`
            : '![generated image](data:image/png;base64,Ag==)';
        openRouterStreamMock.mockImplementation(async function* () {
            yield { type: 'image', url: 'data:image/png;base64,AQ==' };
            yield { type: 'text', text: '\n\nBetween images.' };
            await vi.waitFor(() => expect(accumulator.state.text).toBe(first + '\n\nBetween images.'));
            expect(accumulator.state.finalized).toBe(false);
            yield { type: 'image', url: 'data:image/png;base64,Ag==' };
            yield { type: 'text', text: '\n\nAfter images.' };
            yield { type: 'image', url: 'data:image/png;base64,Aw==' };
        });
        const persistAssistant = vi.fn(async (_patch: Record<string, unknown>) => null);
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text', 'image'], abortSignal: new AbortController().signal,
            chatLimits: { generatedImages: 2, toolIterations: null },
            assistantId: 'assistant-images', streamId: 'stream-images', threadId: 'thread-1',
            streamAcc: accumulator, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn() }, persistAssistant,
            assistantFileHashes: [] as string[], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };
        try {
            const run = runForegroundStreamLoop(ctx);
            if (mode === 'url') {
                await expect(run).rejects.toThrow('The generated image could not be saved.');
                expect(accumulator.state.text).toBe('');
                expect(persistAssistant).not.toHaveBeenCalled();
                expect(createOrRefFile).not.toHaveBeenCalled();
                return;
            }
            await run;
            const expected = first + '\n\nBetween images.\n\n' + second + '\n\nAfter images.\n\n1 generated image was not saved. This workspace allows 2 per reply.';
            expect(createOrRefFile).toHaveBeenCalledTimes(2);
            await vi.waitFor(() => expect(accumulator.state.text).toBe(expected));
            expect(ctx.tailAssistant.value.text).toBe(expected);
            expect(persistAssistant).toHaveBeenLastCalledWith(expect.objectContaining({ content: expected }));
        } finally {
            accumulator.finalize();
        }
    });

    it.each([
        { acknowledged: false, routed: false, readOnly: false },
        { acknowledged: true, routed: false, readOnly: true },
        { acknowledged: true, routed: true, readOnly: true },
        { acknowledged: true, routed: true, readOnly: false },
    ])('journals policy before dispatch (acknowledged=$acknowledged, routed=$routed, read-only=$readOnly)', async ({ acknowledged, routed, readOnly }) => {
        const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }];
        const definition = { type: 'function' as const, function: { name: 'echo', description: 'echo', parameters: { type: 'object' as const } },
            ui: { label: 'Echo', readOnly } };
        const args = routed ? JSON.stringify({ action: 'call', name: 'echo', arguments: {} }) : '{}';
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            if (++iteration === 1) yield { type: 'tool_call', tool_call: { id: 'receipt-call', type: 'function',
                function: { name: routed ? TOOL_ROUTING_TOOL : 'echo', arguments: args } } };
            else yield { type: 'text', text: 'Finished' };
            yield { type: 'done' };
        });
        appendToolResultMock.mockResolvedValue({ id: 'tool-msg' });
        let durableReceipt: unknown;
        const persistAssistant = vi.fn(async (patch: Parameters<AssistantPersister>[0]) => {
            if (patch.toolCalls?.some(call => call.executionReceipt?.state === 'running')) {
                expect(patch.requireCurrent).toBe(true);
                if (!acknowledged) throw new Error('Tool receipt not acknowledged');
                durableReceipt = structuredClone(patch.toolCalls);
            }
            return null;
        });
        const executeTool = vi.fn(async () => {
            expect(durableReceipt).toEqual([expect.objectContaining({ executionReceipt: expect.objectContaining({ state: 'running', readOnly }) })]);
            return { result: 'saved', toolName: 'echo', timedOut: false };
        });
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const { prepareToolRouting } = await import('~/utils/chat/tool-routing');
        const { getDb, getWorkspaceGeneration } = await import('~/db/client');
        const db = getDb();
        const abortSignal = new AbortController().signal;
        const registry = { ...useToolRegistry(), executeTool, getEnabledDefinitions: () => [definition] };
        const toolRouting = routed ? await prepareToolRouting({
            db, threadId: 'thread-1', user: { id: 'u1', index: 1, data: {
                tool_routing: { hint: '', known: ['echo'], noTool: false },
            } } as Parameters<typeof prepareToolRouting>[0]['user'],
            admit: async () => undefined, messages, tools: [definition], apiKey: null, signal: abortSignal, background: false,
            preference: { db, workspaceGeneration: getWorkspaceGeneration(), maxContextTokens: null, maxToolRounds: null,
                experimentalToolRouting: true, experimentalPromptSelection: false, decisionModel: 'model', fastModel: 'model' },
            registry,
        }) : undefined;
        const ctx = { apiKey: 'key', modelId: 'model', orMessages: messages,
            tools: [routed ? toolRoutingDefinition : definition], toolRouting,
            modalities: ['text'], abortSignal,
            assistantId: 'assistant-receipt', streamId: 'stream-receipt', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: registry, persistAssistant, assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] } };
        if (routed) setHookEngine(createTypedHookEngine(createHookEngine()));
        try {
            if (acknowledged) await runForegroundStreamLoop(ctx);
            else await expect(runForegroundStreamLoop(ctx)).rejects.toThrow('not acknowledged');
        } finally {
            if (routed) setHookEngine(null);
        }
        expect(executeTool).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
    });
    it('checks the routed handler per call and waits for dependencies', async () => {
        const { runForegroundStreamLoop } = await import('../foregroundStream');
        const { prepareToolRouting } = await import('~/utils/chat/tool-routing');
        const { getDb, getWorkspaceGeneration } = await import('~/db/client');
        const db = getDb();
        const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }];
        const definition = { type: 'function' as const, function: { name: 'draw', description: 'draw',
            parameters: { type: 'object' as const, properties: { source: { type: 'string' } } } } };
        let round = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            if (++round === 1) {
                for (const source of ['first', 'second', 'latest']) {
                    const args = JSON.stringify({ action: 'call', name: 'draw', arguments: { source } });
                    yield { type: 'tool_call', tool_call: { id: source, type: 'function',
                        function: { name: TOOL_ROUTING_TOOL, arguments: args } } };
                }
            } else yield { type: 'text', text: 'Finished' };
        });
        const signal = new AbortController().signal;
        const started = deferred<void>();
        const trace: string[] = [];
        const registry = { ...useToolRegistry(), getEnabledDefinitions: () => [definition],
            executeTool: async (name: string, json: string) => {
                const { source } = JSON.parse(json);
                trace.push('start ' + source);
                if (source === 'first') await started.promise;
                if (source === 'second') started.resolve();
                trace.push('end ' + source);
                return { result: source, toolName: name, timedOut: false };
            } };
        setHookEngine(createTypedHookEngine(createHookEngine()));
        const registration = registry.registerTool(definition, () => '', {
            supportsParallel: args => args.source !== 'latest',
        });
        try {
            const toolRouting = await prepareToolRouting({
                db, threadId: 'thread-1', user: { id: 'u1', index: 1, data: {
                    tool_routing: { hint: '', known: ['draw'], noTool: false },
                } } as Parameters<typeof prepareToolRouting>[0]['user'],
                admit: async () => undefined, messages, tools: [definition], apiKey: null, signal, background: false,
                preference: { db, workspaceGeneration: getWorkspaceGeneration(), maxContextTokens: null, maxToolRounds: null,
                    experimentalToolRouting: true, experimentalPromptSelection: false, decisionModel: 'model', fastModel: 'model' },
                registry,
            });
            await runForegroundStreamLoop({ apiKey: 'key', modelId: 'model', orMessages: messages,
                tools: [toolRoutingDefinition], toolRouting, modalities: ['text'], abortSignal: signal,
                assistantId: 'assistant-routed', streamId: 'stream-routed', threadId: 'thread-1',
                streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
                toolRegistry: registry, persistAssistant: async () => null, assistantFileHashes: [], activeToolCalls: new Map(),
                tailAssistant: { value: null }, rawMessages: { value: [] } });
            expect(trace).toEqual(['start first', 'start second', 'end second', 'end first', 'start latest', 'end latest']);
        } finally {
            registration.dispose();
            setHookEngine(null);
        }
    });

    it('rejects buffered late text when Stop occurs during progress persistence', async () => {
        const entered = deferred<void>(); const release = deferred<void>();
        const controller = new AbortController();
        openRouterStreamMock.mockImplementation(async function* () {
            // Fifty events reach the existing progress-flush boundary. The
            // generator deliberately ignores abort, like an already-read buffer.
            for (let i = 0; i < 50; i++) yield { type: 'text', text: 'x' };
            yield { type: 'text', text: 'late' };
        });
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const persistAssistant = vi.fn(async (_patch: Record<string, unknown>) => {
            entered.resolve(); await release.promise; return null;
        });
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'], abortSignal: controller.signal,
            assistantId: 'assistant-buffered', streamId: 'stream-buffered', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn() }, persistAssistant,
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };
        const run = runForegroundStreamLoop(ctx);
        const rejected = expect(run).rejects.toMatchObject({ name: 'AbortError' });
        await entered.promise; controller.abort(); release.resolve(); await rejected;
        expect(ctx.tailAssistant.value?.text).toBe('x'.repeat(50));
        expect(ctx.streamAcc.append).toHaveBeenCalledTimes(50);
        expect(persistAssistant.mock.calls.every(([patch]) => patch.content === 'x'.repeat(50))).toBe(true);
    });
    it.each(['text', 'reasoning'] as const)('durably flushes quiet %s and serializes progress arriving during a slow write', async (type) => {
        vi.useFakeTimers();
        const nextChunk = deferred<void>();
        const finish = deferred<void>();
        const firstWrite = deferred<void>();
        const consumed = deferred<void>();
        let run: ForegroundRun | undefined;
        try {
            openRouterStreamMock.mockImplementation(async function* () {
                yield { type, text: 'early' };
                consumed.resolve();
                await nextChunk.promise;
                yield { type, text: ' later' };
                await finish.promise;
            });
            const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
            let durable: Record<string, unknown> | undefined;
            const persistAssistant = vi.fn(async (patch: Record<string, unknown>) => {
                if (persistAssistant.mock.calls.length === 1) await firstWrite.promise;
                durable = patch;
                return null;
            });
            const ctx = {
                apiKey: 'key', modelId: 'model',
                orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
                modalities: ['text'], abortSignal: new AbortController().signal,
                assistantId: 'assistant-quiet', streamId: 'stream-quiet', threadId: 'thread-1',
                streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
                toolRegistry: { executeTool: vi.fn() }, persistAssistant,
                assistantFileHashes: [], activeToolCalls: new Map(),
                tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
            };
            run = runForegroundStreamLoop(ctx);
            await consumed.promise;
            await vi.advanceTimersByTimeAsync(500);
            expect(persistAssistant).toHaveBeenCalledTimes(1);
            expect(persistAssistant.mock.calls[0]?.[0]).toMatchObject({
                [type === 'text' ? 'content' : 'reasoning']: 'early',
            });

            nextChunk.resolve();
            await vi.waitFor(() => expect(ctx.streamAcc.append).toHaveBeenCalledTimes(2));
            await vi.advanceTimersByTimeAsync(500);
            expect(persistAssistant).toHaveBeenCalledTimes(1);
            firstWrite.resolve();
            await vi.advanceTimersByTimeAsync(500);
            expect(durable).toMatchObject({
                [type === 'text' ? 'content' : 'reasoning']: 'early later',
            });
            finish.resolve();
            await run;
            const writes = persistAssistant.mock.calls.length;
            await vi.advanceTimersByTimeAsync(5_000);
            expect(persistAssistant).toHaveBeenCalledTimes(writes);
        } finally {
            nextChunk.resolve();
            finish.resolve();
            firstWrite.resolve();
            await run;
            vi.useRealTimers();
        }
    });

    it.each([false, true])('bounds the suffix accepted during a slow progress write (failure=%s)', async (fails) => {
        const firstWrite = deferred<void>();
        const entered = deferred<void>();
        let run: ForegroundRun | undefined;
        let activeWrites = 0;
        let maximumWrites = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            for (let index = 0; index < 1000; index++) yield { type: 'text', text: 'x' };
        });
        const { runForegroundStreamLoop } = await import('../foregroundStream');
        const persistAssistant = vi.fn(async (_patch: Record<string, unknown>) => {
            maximumWrites = Math.max(maximumWrites, ++activeWrites);
            try {
                if (persistAssistant.mock.calls.length === 1) {
                    entered.resolve();
                    await firstWrite.promise;
                    if (fails) throw new Error('Progress write failed');
                }
                return null;
            } finally { activeWrites--; }
        });
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'], abortSignal: new AbortController().signal,
            assistantId: 'assistant-slow-progress', streamId: 'stream-slow-progress', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn() }, persistAssistant,
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };
        try {
            run = runForegroundStreamLoop(ctx);
            const outcome = run.then(() => null, (error: unknown) => error);
            await entered.promise;
            await vi.waitFor(() => expect(ctx.streamAcc.append.mock.calls.length).toBeGreaterThan(50));
            await new Promise(resolve => setTimeout(resolve, 0));
            const buffered = ctx.streamAcc.append.mock.calls.length;
            expect(buffered).toBeLessThan(1000);
            expect(persistAssistant).toHaveBeenCalledTimes(1);
            firstWrite.resolve();
            if (fails) {
                expect(await outcome).toEqual(new Error('Progress write failed'));
                expect(ctx.streamAcc.append).toHaveBeenCalledTimes(buffered);
                expect(persistAssistant).toHaveBeenCalledTimes(1);
                return;
            }
            expect(await outcome).toBeNull();
            expect(maximumWrites).toBe(1);
            expect(persistAssistant.mock.lastCall?.[0]).toMatchObject({ content: 'x'.repeat(1000) });
        } finally {
            firstWrite.resolve();
            await run?.catch(() => {});
        }
    });

    it.each(['in-flight', 'settled', 'persistent'] as const)('retries the latest reply once after a %s progress failure at completion', async (failureMode) => {
        vi.useFakeTimers();
        const consumed = deferred<void>();
        const nextChunk = deferred<void>();
        const finish = deferred<void>();
        const firstWrite = deferred<void>();
        const providerClosed = deferred<void>();
        let run: ForegroundRun | undefined;
        try {
            openRouterStreamMock.mockImplementation(async function* () {
                yield { type: 'text', text: 'early' };
                consumed.resolve();
                await nextChunk.promise;
                yield { type: 'text', text: ' later' };
                await finish.promise;
                yield { type: 'done' };
                providerClosed.resolve();
            });
            const { runForegroundStreamLoop } = await import('../foregroundStream');
            const progressError = new Error('Temporary progress write failure');
            const terminalError = new Error('Latest progress still could not be saved');
            let durable = '';
            const persistAssistant = vi.fn<AssistantPersister>(async ({ content }) => {
                if (persistAssistant.mock.calls.length === 1) {
                    await firstWrite.promise;
                    throw progressError;
                }
                if (failureMode === 'persistent') throw terminalError;
                durable = content ?? '';
                return null;
            });
            run = runForegroundStreamLoop({
                apiKey: 'key', modelId: 'model', orMessages: [], modalities: ['text'],
                abortSignal: new AbortController().signal, assistantId: 'assistant-save',
                streamId: 'stream-save', threadId: 'thread-1', streamAcc: { append: vi.fn() },
                hooks: { doAction: vi.fn(async () => {}) }, toolRegistry: { executeTool: vi.fn() },
                persistAssistant, assistantFileHashes: [], activeToolCalls: new Map(),
                tailAssistant: { value: null }, rawMessages: { value: [] },
            });
            const outcome = run.then(() => null, (error: unknown) => error);
            await consumed.promise;
            await vi.advanceTimersByTimeAsync(500);
            expect(persistAssistant.mock.calls[0]?.[0].content).toBe('early');
            nextChunk.resolve();
            await vi.advanceTimersByTimeAsync(0);

            if (failureMode === 'settled') {
                firstWrite.resolve();
                await vi.advanceTimersByTimeAsync(0);
            }
            finish.resolve();
            // Let the explicit flush reach the still-running progress write.
            await vi.advanceTimersByTimeAsync(0);
            firstWrite.resolve();
            expect(await outcome).toBe(failureMode === 'persistent' ? terminalError : null);
            await providerClosed.promise;
            expect(persistAssistant).toHaveBeenCalledTimes(2);
            expect(persistAssistant.mock.lastCall?.[0].content).toBe('early later');
            expect(durable).toBe(failureMode === 'persistent' ? '' : 'early later');
        } finally {
            nextChunk.resolve();
            finish.resolve();
            firstWrite.resolve();
            await run?.catch(() => {});
            vi.useRealTimers();
        }
    });

    it('coalesces 500 text events and terminally persists all content', async () => {
        openRouterStreamMock.mockImplementation(async function* () {
            for (let index = 0; index < 500; index += 1) yield { type: 'text', text: 'x' };
        });
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const persistAssistant = vi.fn(async (_patch: Record<string, unknown>) => null);
        const { tailAssistant } = createChatViewProjection([], createStreamAccumulator);
        const changes = vi.fn();
        const stop = watch(tailAssistant, changes, { flush: 'sync' });
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'], abortSignal: new AbortController().signal,
            assistantId: 'assistant-batch-text', streamId: 'stream-batch-text', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn() }, persistAssistant,
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant, rawMessages: { value: [] as any[] },
        };

        await runForegroundStreamLoop(ctx);
        stop();
        // Initial assignment and the first pending -> false transition.
        expect(changes).toHaveBeenCalledTimes(2);
        expect(tailAssistant.value?.text).toBe('x'.repeat(500));

        expect(persistAssistant.mock.calls.length).toBeLessThanOrEqual(10);
        expect(persistAssistant.mock.lastCall?.[0]).toMatchObject({ content: 'x'.repeat(500) });
    });

    it('coalesces reasoning-only events and terminally persists reasoning', async () => {
        openRouterStreamMock.mockImplementation(async function* () {
            for (let index = 0; index < 200; index += 1) yield { type: 'reasoning', text: 'r' };
        });
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const persistAssistant = vi.fn(async (_patch: Record<string, unknown>) => null);
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'], abortSignal: new AbortController().signal,
            assistantId: 'assistant-batch-reasoning', streamId: 'stream-batch-reasoning', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn() }, persistAssistant,
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };

        await runForegroundStreamLoop(ctx);

        expect(persistAssistant.mock.calls.length).toBeLessThanOrEqual(4);
        expect(persistAssistant.mock.lastCall?.[0]).toMatchObject({ reasoning: 'r'.repeat(200) });
    });

    it('queues chunk hooks without blocking token ingestion', async () => {
        openRouterStreamMock.mockImplementation(async function* () {
            yield { type: 'reasoning', text: 'plan' };
            yield { type: 'text', text: 'Hello' };
            yield { type: 'text', text: ' world' };
        });
        const hookSteps = [
            deferred<void>(),
            deferred<void>(),
            deferred<void>(),
        ];
        const pendingSteps = [...hookSteps];

        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );

        const ctx = {
            apiKey: 'test-key',
            modelId: 'test-model',
            orMessages: [
                {
                    role: 'user' as const,
                    content: [{ type: 'text' as const, text: 'hi' }],
                },
            ],
            modalities: ['text'],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-1',
            streamId: 'stream-1',
            threadId: 'thread-1',
            streamAcc: {
                append: vi.fn(),
            },
            hooks: {
                doAction: vi.fn((_name: string) => {
                    const next = pendingSteps.shift();
                    if (!next) return Promise.resolve();
                    return next.promise;
                }),
            },
            toolRegistry: {
                executeTool: vi.fn(),
            },
            persistAssistant: vi.fn(async () => null),
            assistantFileHashes: [],
            activeToolCalls: new Map(),
            tailAssistant: { value: null as any },
            rawMessages: { value: [] as any[] },
        };

        const runPromise = runForegroundStreamLoop(ctx);
        let settled = false;
        void runPromise.then(() => {
            settled = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(ctx.streamAcc.append).toHaveBeenCalledTimes(3);
        expect(ctx.hooks.doAction).toHaveBeenCalledTimes(1);
        expect(settled).toBe(false);

        hookSteps[0]?.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ctx.hooks.doAction).toHaveBeenCalledTimes(2);
        expect(settled).toBe(false);

        hookSteps[1]?.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ctx.hooks.doAction).toHaveBeenCalledTimes(3);
        expect(settled).toBe(false);

        hookSteps[2]?.resolve();
        await runPromise;

        expect(ctx.persistAssistant).toHaveBeenCalled();
    });

    it('bounds a stuck stream-hook backlog and does not block terminal completion', async () => {
        vi.useFakeTimers();
        try {
            openRouterStreamMock.mockImplementation(async function* () {
                for (let index = 0; index < 100; index += 1) {
                    yield { type: 'text', text: 'x' };
                }
            });
            const never = new Promise<void>(() => {});
            const { runForegroundStreamLoop, STREAM_HOOK_FLUSH_TIMEOUT_MS } =
                await import('~/utils/chat/useAi-internal/foregroundStream');
            const ctx = {
                apiKey: 'test-key', modelId: 'test-model',
                orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
                modalities: ['text'], abortSignal: new AbortController().signal,
                assistantId: 'assistant-hooks', streamId: 'stream-hooks', threadId: 'thread-1',
                streamAcc: { append: vi.fn() },
                hooks: { doAction: vi.fn(() => never) },
                toolRegistry: { executeTool: vi.fn() },
                persistAssistant: vi.fn(async () => null), assistantFileHashes: [],
                activeToolCalls: new Map(), tailAssistant: { value: null as any },
                rawMessages: { value: [] as any[] },
            };

            const run = runForegroundStreamLoop(ctx);
            await vi.advanceTimersByTimeAsync(STREAM_HOOK_FLUSH_TIMEOUT_MS);
            await run;

            expect(ctx.streamAcc.append).toHaveBeenCalledTimes(100);
            expect(ctx.hooks.doAction).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not execute a model-returned tool outside the request snapshot', async () => {
        appendToolResultMock.mockClear();
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            iteration += 1;
            if (iteration === 1) {
                yield {
                    type: 'tool_call',
                    tool_call: {
                        id: 'call-unauthorized',
                        type: 'function',
                        function: { name: 'registered_but_hidden', arguments: '{}' },
                    },
                };
            } else {
                yield { type: 'text', text: 'safe response' };
            }
        });
        const executeTool = vi.fn();
        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );
        const ctx = {
            apiKey: 'test-key', modelId: 'test-model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
            modalities: ['text'],
            tools: [{
                type: 'function' as const,
                function: { name: 'advertised', description: 'safe', parameters: { type: 'object' as const, properties: {} } },
            }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-2', streamId: 'stream-2', threadId: 'thread-1',
            streamAcc: { append: vi.fn() },
            hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool },
            persistAssistant: vi.fn(async () => null),
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };

        await runForegroundStreamLoop(ctx);

        expect(executeTool).not.toHaveBeenCalled();
        expect(ctx.activeToolCalls.get('call-unauthorized')).toMatchObject({ status: 'error' });
        expect(appendToolResultMock).toHaveBeenCalledWith(expect.objectContaining({
            threadId: 'thread-1',
            parentAssistantId: 'assistant-2',
            call: expect.objectContaining({ id: 'call-unauthorized' }),
            status: 'error',
        }));
        expect(ctx.persistAssistant).toHaveBeenCalledWith(expect.objectContaining({
            toolCalls: [expect.objectContaining({
                id: 'call-unauthorized', status: 'error',
            })],
        }));
    });

    it('executes an exact duplicate foreground call ID only once and reuses its result', async () => {
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            iteration += 1;
            if (iteration === 1) {
                const event = {
                    type: 'tool_call',
                    tool_call: {
                        id: 'call-duplicate', type: 'function',
                        function: { name: 'echo', arguments: '{"value":"ok"}' },
                    },
                };
                yield event;
                yield structuredClone(event);
            } else yield { type: 'text', text: 'done' };
        });
        const executeTool = vi.fn(async () => ({
            result: 'side-effect-result', toolName: 'echo', timedOut: false,
        }));
        const { runForegroundStreamLoop } = await import('~/utils/chat/useAi-internal/foregroundStream');
        const ctx = {
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'],
            tools: [{ type: 'function' as const, function: {
                name: 'echo', description: 'echo',
                parameters: { type: 'object' as const, properties: { value: { type: 'string' } } },
            } }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-3', streamId: 'stream-3', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool }, persistAssistant: vi.fn(async () => null),
            assistantFileHashes: [], activeToolCalls: new Map(),
            tailAssistant: { value: null as any }, rawMessages: { value: [] as any[] },
        };
        await runForegroundStreamLoop(ctx);
        expect(executeTool).toHaveBeenCalledTimes(1);
    });

    it('keeps cumulative UI text but sends only the current iteration preamble', async () => {
        let iteration = 0;
        const liveOffsets: unknown[] = [];
        openRouterStreamMock.mockImplementation(async function* () {
            iteration += 1;
            if (iteration <= 2) {
                if (iteration === 1) yield { type: 'provider_state', items: [{ type: 'reasoning', encrypted_content: 'synthetic' }] };
                yield { type: 'text', text: iteration === 1 ? 'first' : 'second' };
                yield {
                    type: 'tool_call',
                    tool_call: {
                        id: `call-${iteration}`,
                        type: 'function',
                        function: { name: 'echo', arguments: '{}' },
                    },
                };
                liveOffsets.push(ctx.activeToolCalls.get(`call-${iteration}`)?.text_offset);
            } else {
                yield { type: 'text', text: 'final' };
            }
        });
        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );
        const orMessages: any[] = [
            { role: 'user', content: [{ type: 'text', text: 'go' }] },
        ];
        const ctx = {
            apiKey: 'key', modelId: 'model', orMessages, modalities: ['text'],
            tools: [{ type: 'function' as const, function: {
                name: 'echo', description: 'echo',
                parameters: { type: 'object' as const, properties: {} },
            } }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-iterations', streamId: 'stream-iterations',
            threadId: 'thread-1', streamAcc: { append: vi.fn() },
            hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn(async () => ({
                result: 'ok', toolName: 'echo', timedOut: false,
            })) },
            persistAssistant: vi.fn(async () => null), assistantFileHashes: [],
            activeToolCalls: new Map(), tailAssistant: { value: null as any },
            rawMessages: { value: [] as any[] },
        };

        await runForegroundStreamLoop(ctx);

        expect(liveOffsets).toEqual([5, 11]);
        expect(orMessages[1]).toEqual({
            role: 'assistant', content: [{ type: 'text', text: 'first' }],
            _openai_reasoning: [{ type: 'reasoning', encrypted_content: 'synthetic' }],
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
        });
        expect(orMessages[2]).toEqual({ role: 'tool', tool_call_id: 'call-1', name: 'echo', content: [{ type: 'text', text: 'ok' }] });
        expect(orMessages[3]).not.toHaveProperty('_openai_reasoning');
        expect(ctx.tailAssistant.value.text).toBe('firstsecondfinal');
        expect(
            orMessages
                .filter((message) => message.role === 'assistant')
                .map((message) => message.content[0].text)
        ).toEqual(['first', 'second']);
        // The durable row keeps where each call's results arrived, so a later
        // replay can send "final" after the results instead of before them.
        const persisted = (ctx.persistAssistant.mock.calls as unknown as Array<[{ toolCalls?: Array<{ id: string; text_offset?: number }> }]>)
            .at(-1)![0].toolCalls;
        expect(persisted?.map(({ id, text_offset }) => [id, text_offset])).toEqual([['call-1', 5], ['call-2', 11]]);
    });

    it.each(['ok', 'oversized'])('routes %s tool results to the captured origin database', async size => {
        appendToolResultMock.mockClear();
        let originIteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            originIteration += 1;
            if (originIteration === 1) {
                yield {
                    type: 'tool_call',
                    tool_call: {
                        id: 'call-origin', type: 'function',
                        function: { name: 'echo', arguments: '{}' },
                    },
                };
            } else {
                yield { type: 'text', text: 'done' };
            }
        });
        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );
        const originDb = { name: 'or3-db-workspace-a' } as any;
        await runForegroundStreamLoop({
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'],
            tools: [{ type: 'function' as const, function: {
                name: 'echo', description: 'echo',
                parameters: { type: 'object' as const, properties: {} },
            } }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-origin', streamId: 'stream-origin',
            threadId: 'thread-a', originDb,
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn(async () => ({
                result: size === 'ok' ? 'ok' : 'x'.repeat(256 * 1024 + 1), toolName: 'echo', timedOut: false,
            })) },
            persistAssistant: vi.fn(async () => null), assistantFileHashes: [],
            activeToolCalls: new Map(), tailAssistant: { value: null as any },
            rawMessages: { value: [] as any[] },
        });

        expect(originIteration).toBe(2);
        expect(appendToolResultMock).toHaveBeenCalledWith(
            expect.objectContaining({ db: originDb, threadId: 'thread-a',
                durableResult: size === 'ok' ? 'ok' : expect.stringContaining('tool result omitted') })
        );
    });

    it('fails with a typed terminal error when the final iteration requests another tool', async () => {
        const toolIterations = 2;
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            iteration += 1;
            if (iteration > toolIterations) {
                yield { type: 'text', text: 'Unexpected extra model round' };
                return;
            }
            yield {
                type: 'tool_call',
                tool_call: {
                    id: `limit-${iteration}`,
                    type: 'function',
                    function: { name: 'echo', arguments: '{}' },
                },
            };
        });
        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );
        const { ToolIterationLimitError } = await import(
            '~~/shared/chat/stream-errors'
        );
        const ctx = {
            apiKey: 'key', modelId: 'model',
            chatLimits: { toolIterations, generatedImages: 6 },
            orMessages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }],
            modalities: ['text'],
            tools: [{ type: 'function' as const, function: {
                name: 'echo', description: 'echo',
                parameters: { type: 'object' as const, properties: {} },
            } }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-limit', streamId: 'stream-limit', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn(async () => ({
                result: 'ok', toolName: 'echo', timedOut: false,
            })) },
            persistAssistant: vi.fn(async () => null), assistantFileHashes: [],
            activeToolCalls: new Map(), tailAssistant: { value: null as any },
            rawMessages: { value: [] as any[] },
        };

        await expect(runForegroundStreamLoop(ctx)).rejects.toBeInstanceOf(
            ToolIterationLimitError
        );
        expect(iteration).toBe(toolIterations);
    });

    it.each(['result', 'assistant'])('does not continue after a failed %s tool persistence write', async failedWrite => {
        appendToolResultMock.mockClear();
        if (failedWrite === 'result') appendToolResultMock.mockRejectedValueOnce(new Error('simulated persistence crash'));
        let iteration = 0;
        openRouterStreamMock.mockImplementation(async function* () {
            iteration += 1;
            if (iteration === 1) {
                yield {
                    type: 'tool_call',
                    tool_call: {
                        id: 'crash-call',
                        type: 'function',
                        function: { name: 'echo', arguments: '{}' },
                    },
                };
            } else {
                yield { type: 'text', text: 'must not run' };
            }
        });
        const { runForegroundStreamLoop } = await import(
            '~/utils/chat/useAi-internal/foregroundStream'
        );
        const persistAssistant = vi.fn(async (patch: { toolCalls?: Array<{ status: string }> | null }) => {
            if (failedWrite === 'assistant' && patch.toolCalls?.some((call) => call.status === 'complete')) {
                throw new Error('simulated persistence crash');
            }
            return null;
        });

        const activeToolCalls = new Map();
        const toolLedger = new Map();
        await expect(runForegroundStreamLoop({
            apiKey: 'key', modelId: 'model',
            orMessages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
            modalities: ['text'], tools: [{ type: 'function', function: {
                name: 'echo', description: 'echo',
                parameters: { type: 'object', properties: {} },
            } }],
            abortSignal: new AbortController().signal,
            assistantId: 'assistant-crash', parentTurnId: 'user-crash',
            streamId: 'stream-crash', threadId: 'thread-1',
            streamAcc: { append: vi.fn() }, hooks: { doAction: vi.fn(async () => {}) },
            toolRegistry: { executeTool: vi.fn(async () => ({
                result: 'durable result', toolName: 'echo', timedOut: false,
            })) },
            persistAssistant: persistAssistant as any,
            assistantFileHashes: [], activeToolCalls, toolLedger,
            tailAssistant: { value: null }, rawMessages: { value: [] },
        })).rejects.toThrow('simulated persistence crash');

        expect(appendToolResultMock).toHaveBeenCalledWith(expect.objectContaining({
            threadId: 'thread-1',
            parentAssistantId: 'assistant-crash',
            call: expect.objectContaining({ id: 'crash-call' }),
            status: 'complete',
            durableResult: 'durable result',
        }));
        expect(iteration).toBe(1);
        expect(activeToolCalls.get('crash-call')).toMatchObject({ status: 'error', outcome: 'unresolved', error: expect.stringContaining('result could not be saved') });
        expect(toolLedger.get('crash-call')).toMatchObject({ state: 'running' });
    });
});
