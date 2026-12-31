import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, watch } from 'vue';
import type { SendMessageParams } from '~/utils/chat/types';

// Request/generation IDs remain distinct across requests and module resets.
// A retained terminal-save retry must not mistake a later fixture for its row.
let syntheticIdSequence = 0;

function messageOptions(): SendMessageParams {
    return { files: [], model: 'test-model', file_hashes: [], online: false, context_hashes: [] };
}

let projectionGate: Promise<void> | undefined;
const startBackgroundStreamMock = vi.fn();
const ensureBackgroundJobTrackerMock = vi.fn();
const subscribeBackgroundJobMock = vi.fn();
const stopBackgroundJobTrackingMock = vi.fn();
const runForegroundStreamLoopMock = vi.fn();
const buildOpenRouterMessagesForSendMock = vi.fn(async () => [
    { role: 'user', content: 'hello' },
]);
const buildSystemPromptMessageMock = vi.fn(async (): Promise<any> => null);
const defaultsCaptureAvailableMock = vi.fn(async () => false);
const hookHasFilterMock = vi.fn((_name: string) => false);
const hookHasActionMock = vi.fn((_name: string) => false);
const addToast = vi.fn();
const chooseDefault = vi.fn();
const catalogModelsRef = ref<any[]>([{ id: 'test-model' }]);
const resolveContextModelMock = vi.fn(async (selectedModelId: string) => ({ ok: true as const,
    modelId: selectedModelId, selectedModelId, source: 'openrouter-live' as const,
    metadata: { context_length: 1_048_576 } }));
const appendMessageMock = vi.fn();
const upsertMessageMock = vi.fn();
const hookOnMock = vi.fn();
const hookDisposeMock = vi.fn();
const hookDoActionMock = vi.fn(async (_name: string, ..._args: unknown[]) => {});
const hookApplyFiltersMock = vi.fn(
    async (_name: string, value: unknown) => value
);
const messagesByThreadMock = vi.fn<(threadId: string, db?: unknown) => Promise<any[]>>(async () => []);
const loadHistoryMock = vi.fn(async (..._args: any[]) => undefined as any);
const backgroundJobTrackers = new Map<string, any>();
const sessionDataRef = ref<any>({ session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'ws-1' } } });
const messageStore = new Map<string, any>();
let consumeWorkflowSend = false;
const enabledToolDefsRef = { value: [] as any[] };
const runtimeConfigRef = {
    value: {
        public: {
            ssrAuthEnabled: true,
            sync: {
                enabled: true,
                provider: 'memory',
                convexUrl: null,
            },
            backgroundStreaming: {
                enabled: true,
            },
            openRouter: {
                allowUserOverride: true,
                hasInstanceKey: false,
                requireUserKey: false,
            },
            limits: { enabled: false },
        },
    },
};
const streamAccResetMock = vi.fn();
const streamAccAppendMock = vi.fn();
const abortAdmissionMock = vi.fn(async () => ({
    pending: true,
    aborted: false,
}));
const terminalPersistFailure = { value: false };
let workspaceGeneration = 0;

let resolveBackgroundStart: ((value: { jobId: string }) => void) | null = null;
let latestTracker: any = null;
let holdBackgroundCompletion = false;

const fixtureHooks = () => ({
    on: hookOnMock,
    off: vi.fn(),
    doAction: hookDoActionMock,
    applyFilters: hookApplyFiltersMock,
    captureFilterChain: () => () => true,
    hasFilter: hookHasFilterMock,
    hasAction: hookHasActionMock,
    _diagnostics: { errors: {} as Record<string, number> },
});

vi.mock('#imports', () => ({
    useRuntimeConfig: () => runtimeConfigRef.value,
    useToast: () => ({ add: addToast }),
    useAppConfig: () => ({}),
    useUserApiKey: () => ({ apiKey: ref('test-key'), connected: ref(true), setKey: vi.fn() }),
    useActivePrompt: () => ({ activePromptContent: ref(null) }),
    getDefaultPromptId: vi.fn(async () => null),
    useHooks: fixtureHooks,
}));
vi.mock('~/core/hooks/useHooks', async (original) => ({
    ...await original<typeof import('~/core/hooks/useHooks')>(),
    useHooks: fixtureHooks,
}));

vi.mock('~/db/util', async (original) => ({
    ...await original<typeof import('~/db/util')>(),
    nowSec: () => 1,
    newId: () => `id-test-${++syntheticIdSequence}`,
}));

vi.mock('~/db', () => ({
    create: {
        thread: vi.fn(async () => ({ id: 'thread-1' })),
    },
    tx: {
        appendMessage: appendMessageMock,
    },
    upsert: {
        message: upsertMessageMock,
    },
}));

vi.mock('~/db/client', () => ({
    getDb: () => activeDb,
    getActiveWorkspaceId: () => null,
    getWorkspaceGeneration: () => workspaceGeneration,
    subscribeActiveWorkspaceDb: () => () => {},
}));

const recoveryStore = new Map<string, any>();
const dbKvRows = new Map<string, any>();
const dbMock = {
    name: 'reload-workspace',
    // Match the real workspace DB's open and empty-preferences behavior so the
    // lifecycle cases can reach admission instead of failing during KV lookup.
    isOpen: () => true,
    kv: {
        where: () => ({ equals: (name: string) => ({ first: async () => dbKvRows.get(name) }) }),
        put: async (row: any) => { dbKvRows.set(row.name, row); },
    },
    projects: { where: () => ({ equals: () => ({ toArray: async () => [] }) }) },
    chat_request_recoveries: {
        get: async (id: string) => recoveryStore.get(id),
        put: async (row: any) => { recoveryStore.set(row.thread_id, row); },
        delete: async (id: string) => { recoveryStore.delete(id); },
    },
    threads: {
        get: async (id: string) => ({
            id,
            title: 'Test thread',
            created_at: 1,
            updated_at: 1,
            clock: 1,
        }),
    },
    messages: {
        where: () => ({
            equals: (threadId: string) => ({ toArray: async () =>
                [...messageStore.values()].filter((row) => row.thread_id === threadId) }),
            between: ([threadId]: [string]) => ({ reverse: () => ({ limit: (n: number) => ({
                toArray: async () => [...messageStore.values()].filter(row => row.thread_id === threadId)
                    .sort((a, b) => b.index - a.index).slice(0, n),
            }) }) }),
        }),
        get: async (id: string) => messageStore.get(id),
        delete: vi.fn(async (id: string) => {
            messageStore.delete(id);
        }),
    },
    transaction: async (_mode: string, ...args: unknown[]) =>
        await (args.at(-1) as () => Promise<unknown>)(),
};
let activeDb = dbMock;
let kvStores = new WeakMap<object, Map<string, { value: string | null; clock: number }>>();
function kvStore(db: object) {
    let store = kvStores.get(db);
    if (!store) { store = new Map(); kvStores.set(db, store); }
    return store;
}
// Match the fixture's other storage boundaries while retaining DB ownership
// and the preference write guard used during request admission.
vi.mock('~/db/kv', () => ({
    getKvRecordByName: async (name: string, db = activeDb) => {
        const row = kvStore(db).get(name);
        return { row, revision: row?.clock ?? null };
    },
    setKvByName: async (name: string, value: string | null, db = activeDb,
        options?: Parameters<typeof import('~/db/kv').setKvByName>[3]) => {
        if (options?.signal?.aborted || options?.isValid?.() === false) throw new Error('Stale fixture preference write');
        const store = kvStore(db);
        if (options?.ifClock !== undefined && options.ifClock !== (store.get(name)?.clock ?? null))
            throw new Error('Conflicting fixture preference write');
        store.set(name, { value, clock: (store.get(name)?.clock ?? 0) + 1 });
    },
}));

vi.mock('~/db/files-util', async (importOriginal) => ({
    ...(await importOriginal<typeof import('~/db/files-util')>()),
    serializeFileHashes: (hashes: string[]) => JSON.stringify(hashes),
}));

vi.mock('~/utils/chat/useAi-internal/files', () => ({
    normalizeFileUrl: async (file: unknown) => file,
}));

vi.mock('~/utils/files/attachments', () => ({
    parseHashes: (raw: unknown) => {
        if (Array.isArray(raw)) return raw;
        if (typeof raw !== 'string') return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return raw ? [raw] : [];
        }
    },
    mergeAssistantFileHashes: (_prev: string[], next: string[]) => next || [],
}));

vi.mock('~/db/messages', async (importOriginal) => ({
    compareMessageOrder: (await importOriginal<typeof import('~/db/messages')>()).compareMessageOrder,
    latestRetryUser: (await importOriginal<typeof import('~/db/messages')>()).latestRetryUser,
    patchMessageInDb: async (_db: unknown, id: string, patch: any) => {
        const existing = messageStore.get(id);
        if (existing)
            messageStore.set(id, {
                ...existing,
                ...patch,
                data: { ...(existing.data ?? {}), ...(patch.data ?? {}) },
            });
    },
    messagesByThread: messagesByThreadMock,
    appendMessageToDb: (_db: unknown, payload: unknown) =>
        appendMessageMock(payload),
    appendTurnMessagesToDb: async (_db: unknown, user: unknown, assistant: unknown,
        options?: { onCommitted?: (user: unknown, assistant: unknown) => void }) => {
        const userRow = await appendMessageMock(user);
        const assistantRow = await appendMessageMock(assistant);
        options?.onCommitted?.(userRow, assistantRow);
        return [userRow, assistantRow];
    },
}));

vi.mock('~/db/threads', () => ({
    createThreadInDb: vi.fn(async () => ({ id: 'thread-1' })),
}));

vi.mock('~/utils/chat/uiMessages', () => ({
    ensureUiMessage: (message: any) => ({
        ...message,
        text: typeof message.content === 'string' ? message.content : '',
        pending: Boolean(message.pending),
        ...(Array.isArray(message.data?.tool_calls) ? { toolCalls: message.data.tool_calls } : {}),
    }),
    recordRawMessage: vi.fn(),
}));

vi.mock('~/utils/chat/messages', async (importOriginal) => ({
    normalizeStreamingMessage: (await importOriginal<typeof import('~/utils/chat/messages')>()).normalizeStreamingMessage,
    buildParts: (text: string) => [{ type: 'text', text }],
    deriveMessageContent: (await importOriginal<typeof import('~/utils/chat/messages')>()).deriveMessageContent,
    shouldKeepAssistantMessage: () => true,
    getChatModalities: (await importOriginal<typeof import('~/utils/chat/messages')>()).getChatModalities,
}));

vi.mock('~/utils/chat/openrouterStream', async (original) => ({
    ...(await original<typeof import('~/utils/chat/openrouterStream')>()),
    startBackgroundStream: startBackgroundStreamMock,
    abortBackgroundJob: vi.fn(),
    abortBackgroundAdmission: abortAdmissionMock,
    isBackgroundStreamingEnabled: () => true,
    isBackgroundClientToolBridgeAvailable: async () => true,
    getBackgroundClientToolCapability: async () => ({ available: true, defaultsCapture: await defaultsCaptureAvailableMock() }),
}));

vi.mock('~/utils/chat/tool-registry', () => ({
    useToolRegistry: () => ({
        getEnabledDefinitions: () => enabledToolDefsRef.value,
    }),
}));

vi.mock('~/utils/chat/files', () => ({
    inferMimeFromUrl: () => 'image/png',
}));

vi.mock('~/composables/chat/useStreamAccumulator', () => ({
    createStreamAccumulator: () => {
        const state = {
            text: '',
            reasoningText: '',
            finalized: false,
            version: 0,
        };
        return {
            state,
            getText: () => state.text,
            getReasoning: () => state.reasoningText,
            replaceReasoning: (text: string) => { state.reasoningText = text; },
            hydrate: (seed: { text?: unknown; reasoningText?: unknown }) => {
                state.text = typeof seed.text === 'string' ? seed.text : '';
                state.reasoningText = typeof seed.reasoningText === 'string' ? seed.reasoningText : '';
            },
            reset: () => {
                streamAccResetMock();
                state.text = '';
                state.reasoningText = '';
                state.finalized = false;
            },
            append: (chunk: string, opts?: { kind?: string }) => {
                streamAccAppendMock(chunk, opts);
                if (opts?.kind === 'reasoning') state.reasoningText += chunk;
                else state.text += chunk;
                state.version += 1;
            },
            finalize: () => {
                state.finalized = true;
            },
        };
    },
}));

vi.mock('~/core/auth/useOpenrouter', () => ({
    useOpenRouterAuth: () => ({
        startLogin: vi.fn(),
    }),
}));

vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({
        settings: ref({
            masterSystemPrompt: '',
            defaultModelMode: 'lastSelected',
            fixedModelId: null,
        }),
        captureContextPreference: async () => ({ db: activeDb, workspaceGeneration: 0, maxContextTokens: null }),
    }),
}));

vi.mock('~/composables/chat/useModelStore', () => ({
    useModelStore: () => ({
        catalog: catalogModelsRef,
        favoriteModels: ref([]),
        resolveContextModel: resolveContextModelMock,
    }),
}));

vi.mock('~/core/auth/models-service', () => ({
    resolveDefaultModel: (...args: unknown[]) => chooseDefault(...args),
}));

vi.mock('~/state/global', () => ({
    state: { value: { openrouterKey: null } },
}));

vi.mock('~/utils/chat/send-interception', () => ({
    consumeChatSendHandled: () => consumeWorkflowSend,
    isChatSendHandled: () => false,
}));

vi.mock('~/core/notifications/notification-user', () => ({
    resolveNotificationUserId: (session: any) => session?.authenticated && session.user?.id || 'local-user',
}));

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({
        data: sessionDataRef,
    }),
    getCachedSessionContext: () => sessionDataRef.value?.session ?? null,
    getCachedSessionPayload: () => sessionDataRef.value ?? null,
}));

vi.mock('~/utils/chat/history', () => ({
    ensureThreadHistoryLoaded: loadHistoryMock,
}));

vi.mock('~/utils/chat/useAi-internal/backgroundJobs', () => ({
    backgroundJobTrackers,
    primeBackgroundJobUpdate: vi.fn(),
    stopBackgroundJobTracking: stopBackgroundJobTrackingMock,
    ensureBackgroundJobTracker: ensureBackgroundJobTrackerMock,
    subscribeBackgroundJob: subscribeBackgroundJobMock,
}));
vi.mock('~/utils/chat/useAi-internal/messageBuild', () => ({
    resolveSystemPromptText: vi.fn(async () => ''),
    buildSystemPromptMessage: buildSystemPromptMessageMock,
    buildOpenRouterMessagesForSend: buildOpenRouterMessagesForSendMock,
}));
vi.mock('~/utils/chat/useAi-internal/persistence', async (importOriginal) => ({
    ...await importOriginal<typeof import('~/utils/chat/useAi-internal/persistence')>(),
    makeAssistantPersister:
        (_db: unknown, message: any) => async (patch: any) => {
            if (patch.finalize && terminalPersistFailure.value) {
                throw new Error('terminal save unavailable');
            }
            const existing = messageStore.get(message.id) ?? message;
            const next = {
                ...existing,
                pending: patch.finalize ? false : existing.pending,
                ...(patch.terminalPatch ? { error: patch.terminalPatch.error } : {}),
                data: {
                    ...(existing.data ?? {}),
                    ...(patch.content !== undefined
                        ? { content: patch.content }
                        : {}),
                    ...(patch.reasoning !== undefined
                        ? { reasoning_text: patch.reasoning }
                        : {}),
                    ...(patch.terminalPatch?.data ?? {}),
                },
            };
            messageStore.set(message.id, next);
            return next.file_hashes ?? null;
        },
    updateMessageRecord: async (_db: unknown, id: string, patch: any) => {
        const existing = messageStore.get(id);
        if (!existing) return;
        messageStore.set(id, {
            ...existing,
            ...patch,
            data: { ...(existing.data ?? {}), ...(patch.data ?? {}) },
        });
    },
}));
vi.mock('~/utils/chat/useAi-internal/backgroundJobPersistence', () => ({
    projectCanonicalBackgroundMessage: async (
        _db: unknown,
        id: string,
        patch: any
    ) => {
        await projectionGate;
        const existing = messageStore.get(id);
        if (!existing) return;
        messageStore.set(id, {
            ...existing,
            ...patch,
            data: { ...(existing.data ?? {}), ...(patch.data ?? {}) },
        });
    },
}));

vi.mock('~/utils/chat/useAi-internal/foregroundStream', () => ({
    runForegroundStreamLoop: runForegroundStreamLoopMock,
}));
vi.mock('~/utils/chat/useAi-internal/continue', () => ({
    continueMessageImpl: vi.fn(),
}));

vi.unmock('~/composables/chat/useAi');

async function waitForCall(mock: {
    mock: { calls: unknown[][] };
}): Promise<void> {
    await vi.waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(0), { interval: 1 });
}

function holdBackgroundHistoryCapture() {
    const historyRead = vi.fn();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const originalGet = dbMock.threads.get;
    const threadRead = vi.spyOn(dbMock.threads, 'get').mockImplementation(async id => {
        if (messageStore.get('assistant-msg-1')?.data?.background_admission_id) {
            historyRead();
            await held;
        }
        return originalGet(id);
    });
    return { historyRead, release, dispose: () => { release(); threadRead.mockRestore(); } };
}

describe('useChat background detach race', () => {
    beforeEach(() => {
        holdBackgroundCompletion = false;
        vi.clearAllMocks();
        startBackgroundStreamMock.mockReset();
        backgroundJobTrackers.clear();
        sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'ws-1' } } };
        messageStore.clear();
        recoveryStore.clear();
        dbKvRows.clear();
        activeDb = dbMock;
        kvStores = new WeakMap();
        workspaceGeneration = 0;
        consumeWorkflowSend = false;
        catalogModelsRef.value = [{ id: 'test-model' }];
        chooseDefault.mockReturnValue({ id: 'test-model', reason: 'recommended' });
        resolveBackgroundStart = null;
        latestTracker = null;
        terminalPersistFailure.value = false;
        enabledToolDefsRef.value = [];
        runtimeConfigRef.value = {
            public: {
                ssrAuthEnabled: true,
                sync: {
                    enabled: true,
                    provider: 'memory',
                    convexUrl: null,
                },
                backgroundStreaming: {
                    enabled: true,
                },
                openRouter: {
                    allowUserOverride: true,
                    hasInstanceKey: false,
                    requireUserKey: false,
                },
                limits: { enabled: false },
            },
        };
        vi.stubGlobal('$fetch', async (url: string) => {
            if (url === '/api/chat/limits') return { toolIterations: 10, generatedImages: 6 };
            throw new Error(`Unexpected fixture request: ${url}`);
        });

        hookOnMock.mockImplementation(() => hookDisposeMock);
        hookDoActionMock.mockResolvedValue(undefined);
        defaultsCaptureAvailableMock.mockReset().mockResolvedValue(false);
        hookHasFilterMock.mockReset().mockReturnValue(false);
        hookHasActionMock.mockReset().mockReturnValue(false);
        hookApplyFiltersMock.mockImplementation(
            async (_name: string, value: unknown) => value
        );
        runForegroundStreamLoopMock.mockResolvedValue(undefined);
        streamAccResetMock.mockReset();
        streamAccAppendMock.mockReset();

        appendMessageMock.mockImplementation(async (payload: any) => {
            const id =
                payload.role === 'user' ? 'user-msg-1' : 'assistant-msg-1';
            const row = {
                id,
                role: payload.role,
                thread_id: payload.thread_id,
                data: payload.data ?? {},
                pending: payload.pending ?? false,
                stream_id: payload.stream_id ?? null,
                file_hashes: payload.file_hashes ?? null,
                content:
                    typeof payload.data?.content === 'string'
                        ? payload.data.content
                        : '',
                created_at: 1,
                updated_at: 1,
                clock: 1,
                index: payload.role === 'user' ? 0 : 1,
            };
            messageStore.set(id, row);
            return row;
        });

        upsertMessageMock.mockImplementation(async (row: any) => {
            if (row?.id) {
                const prev = messageStore.get(row.id) || {};
                messageStore.set(row.id, { ...prev, ...row });
            }
        });

        startBackgroundStreamMock.mockImplementation(
            () =>
                new Promise<{ jobId: string }>((resolve) => {
                    resolveBackgroundStart = resolve;
                })
        );

        ensureBackgroundJobTrackerMock.mockImplementation((params: any) => {
            latestTracker = {
                jobId: params.jobId,
                userId: params.userId,
                threadId: params.threadId,
                messageId: params.messageId,
                status: 'streaming',
                lastWorkflowVersion: -1,
                lastContent: params.initialContent || '',
                lastPersistedLength: (params.initialContent || '').length,
                lastPersistAt: 0,
                polling: false,
                streaming: false,
                active: true,
                subscribers: new Set(),
                completion: Promise.resolve({
                    id: params.jobId,
                    status: 'complete',
                    threadId: params.threadId,
                    messageId: params.messageId,
                    model: 'test-model',
                    chunksReceived: 1,
                    startedAt: Date.now(),
                    completedAt: Date.now(),
                    content: 'done',
                }),
                resolveCompletion: () => {},
            };
            backgroundJobTrackers.set(params.jobId, latestTracker);
            if (holdBackgroundCompletion) {
                latestTracker.completion = new Promise((resolve) => {
                    latestTracker.resolveCompletion = resolve;
                });
            }
            return latestTracker;
        });

        subscribeBackgroundJobMock.mockImplementation(
            (tracker: any, subscriber: any) => {
                tracker.subscribers.add(subscriber);
                return () => {
                    tracker.subscribers.delete(subscriber);
                };
            }
        );

        messagesByThreadMock.mockResolvedValue([]);
        loadHistoryMock.mockReset().mockResolvedValue(undefined);
    });

    it.each([true, false])('uses the selected reasoning effort on send and retry, background=%s', async background => {
        runtimeConfigRef.value.public.backgroundStreaming.enabled = background;
        catalogModelsRef.value = [{ id: 'test-model', name: 'T', supported_parameters: ['reasoning'], reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' } }];
        resolveContextModelMock.mockImplementation(async (selectedModelId: string) => ({ ok: true as const, modelId: selectedModelId, selectedModelId,
            source: 'openrouter-live' as const, metadata: { context_length: 1_048_576 }, model: catalogModelsRef.value[0] }) as never);
        const seen: Record<string, unknown> = {};
        const capture = (key: string) => {
            if (background) startBackgroundStreamMock.mockImplementationOnce(async (a: any) => { seen[key] = a.reasoning ?? null; throw new Error('stop here'); });
            else runForegroundStreamLoopMock.mockImplementationOnce(async (a: any) => { seen[key] = a.reasoning ?? a.input?.reasoning ?? null; });
        };
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        capture('send');
        await chat.sendMessage('hello', { ...messageOptions(), thinking: true, reasoningEffort: 'high' });
        messagesByThreadMock.mockImplementation(async (threadId) => [...messageStore.values()].filter((row) => row.thread_id === threadId));
        capture('retry');
        await chat.retryMessage('user-msg-1', 'test-model', {thinking:true,reasoningEffort:'high'});
        expect(seen).toEqual({send:{effort:"high"}, retry:{effort:"high"}});
        chat.dispose(); scope.stop();
    });

    it.each(['explicit', 'string', 'object'])('resolves defaults only for model-less new sends (%s)', async form => {
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat())!;
        try {
            chooseDefault.mockReturnValue({ id: 'provider/implicit', reason: 'fixed' });
            // Stop at context admission, before creating a thread or starting a stream.
            resolveContextModelMock.mockRejectedValueOnce(new Error('stop at model lookup'));
            if (form === 'explicit') await chat.sendMessage('hello', { model: 'provider/explicit' });
            else if (form === 'string') await chat.sendMessage('hello');
            else await chat.sendMessage({ content: 'hello' });
            expect(chooseDefault).toHaveBeenCalledTimes(form === 'explicit' ? 0 : 1);
            expect(resolveContextModelMock.mock.calls[0]?.[0]).toBe(form === 'explicit' ? 'provider/explicit' : 'provider/implicit');
            expect(addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Your fixed model is unavailable' }));
        } finally { chat.dispose(); scope.stop(); }
    });

    it.each(['dispose', 'workspace', 'workspace-roundtrip', 'account-roundtrip'] as const)(
        'does not attach a stale background history read after %s', async (change) => {
        holdBackgroundCompletion = true;
        let release!: (value: any[]) => void;
        const held = new Promise<any[]>(resolve => { release = resolve; });
        messagesByThreadMock.mockImplementation(async (_threadId, db) => db ? held : []);
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        try {
            await vi.waitFor(() => expect(messagesByThreadMock).toHaveBeenCalledWith('thread-1', dbMock));
            if (change === 'dispose') chat.dispose();
            if (change === 'workspace' || change === 'workspace-roundtrip') {
                activeDb = { ...dbMock };
                workspaceGeneration++;
                if (change === 'workspace-roundtrip') {
                    activeDb = dbMock;
                    workspaceGeneration++;
                }
            }
            if (change === 'account-roundtrip') {
                sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
                sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'ws-1' } } };
            }
            release([{ id: 'old-assistant', role: 'assistant', thread_id: 'thread-1', pending: true,
                data: { background_job_id: 'old-job', background_job_status: 'streaming', generation_id: 'old-generation' } }]);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(ensureBackgroundJobTrackerMock).not.toHaveBeenCalled();
            expect(subscribeBackgroundJobMock).not.toHaveBeenCalled();
            expect(chat.backgroundJobId.value).toBeNull();
        } finally {
            release([]);
            chat.dispose();
            scope.stop();
        }
    });

    it('does not publish history that finishes after an account switch away and back', async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        loadHistoryMock.mockImplementationOnce(async (thread, loaded, rows) => {
            await held;
            rows.value = [{ id: 'private-old-message', role: 'assistant', content: 'old account history' }];
            loaded.value = thread.value;
            return true;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        try {
            const load = chat.ensureHistorySynced();
            await waitForCall(loadHistoryMock);
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'ws-1' } } };
            release();
            await load;
            expect(chat.rawMessages.value).toEqual([]);
            expect(chat.messages.value).toEqual([]);
        } finally {
            release();
            chat.dispose();
            scope.stop();
        }
    });

    it.each([false, true])('waits for destination history when switching threads during an earlier history read (older read rejects=%s)', async (rejectOlder) => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        loadHistoryMock.mockImplementationOnce(async (thread, loaded, rows) => {
            const target = thread.value;
            await held;
            if (rejectOlder) throw new Error('The old history load failed.');
            rows.value = [{ id: 'old-message', role: 'assistant', content: 'old history' }];
            loaded.value = target;
            return true;
        }).mockImplementationOnce(async (thread, loaded, rows) => {
            rows.value = [{ id: 'destination-message', role: 'assistant', content: 'destination history' }];
            loaded.value = thread.value;
            return true;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        let oldLoad: Promise<void> | undefined;
        let switching: Promise<void> | undefined;
        try {
            oldLoad = chat.ensureHistorySynced();
            await waitForCall(loadHistoryMock);
            let settled = false;
            switching = chat.switchThread('thread-2').then(() => { settled = true; });
            await nextTick();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(settled).toBe(false);
            release();
            await switching;
            expect(chat.threadId.value).toBe('thread-2');
            expect(chat.messages.value).toMatchObject([{ id: 'destination-message', text: 'destination history' }]);
        } finally {
            release();
            await Promise.all([oldLoad, switching]);
            chat.dispose();
            scope.stop();
        }
    });

    it('propagates an unqueued history-sync failure and permits an explicit retry', async () => {
        const failure = new Error('History load failed.');
        loadHistoryMock.mockRejectedValueOnce(failure).mockImplementationOnce(async (thread, loaded, rows) => {
            rows.value = [{ id: 'retried-message', role: 'assistant', content: 'retried history' }];
            loaded.value = thread.value;
            return true;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        try {
            await expect(chat.ensureHistorySynced()).rejects.toBe(failure);
            await chat.ensureHistorySynced();
            expect(chat.messages.value).toMatchObject([{ id: 'retried-message', text: 'retried history' }]);
        } finally {
            chat.dispose();
            scope.stop();
        }
    });

    it('publishes staged history when the original account and workspace still own the view', async () => {
        loadHistoryMock.mockImplementationOnce(async (thread, loaded, rows) => {
            rows.value = [{ id: 'saved-message', role: 'assistant', content: 'saved response' }];
            loaded.value = thread.value;
            return true;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        try {
            await chat.ensureHistorySynced();
            expect(chat.rawMessages.value).toMatchObject([{ id: 'saved-message', content: 'saved response' }]);
            expect(chat.messages.value).toMatchObject([{ id: 'saved-message', text: 'saved response' }]);
        } finally {
            chat.dispose();
            scope.stop();
        }
    });

    it('does not reassign existing background trackers when the signed-in account changes', async () => {
        const origin = { userId: 'user-1' }, unknown = { userId: '' };
        backgroundJobTrackers.set('origin-job', origin);
        backgroundJobTrackers.set('unknown-job', unknown);
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            scope.run(() => useChat([], 'thread-1'));
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
            await nextTick();
            expect(origin.userId).toBe('user-1');
            expect(unknown.userId).toBe('');
        } finally { scope.stop(); }
    });

    it.each(['other account', 'returned account'] as const)('keeps a late background admission with its origin after switching to %s', async (account) => {
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(startBackgroundStreamMock);
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
            await nextTick();
            if (account === 'returned account') {
                sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'ws-1' } } };
                await nextTick();
            }
            resolveBackgroundStart!({ jobId: 'origin-job' });
            await send;
            expect(ensureBackgroundJobTrackerMock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }));
            expect(subscribeBackgroundJobMock).not.toHaveBeenCalled();
        } finally { scope.stop(); }
    });

    it('attaches immediately but awaits the canonical projection before finalization', async () => {
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        let release!: () => void;
        projectionGate = new Promise<void>(resolve => { release = resolve; });
        try {
            startBackgroundStreamMock.mockResolvedValueOnce({ jobId: 'fast-job' });
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            let settled = false;
            const send = chat.sendMessage('hello', messageOptions()).finally(() => { settled = true; });
            await waitForCall(subscribeBackgroundJobMock);
            expect(settled).toBe(false);
            release();
            expect(await send).toMatchObject({ status: 'complete' });
        } finally {
            release();
            projectionGate = undefined;
            scope.stop();
        }
    });

    it('does not dispatch a background admission after the account changes during history capture', async () => {
        const capture = holdBackgroundHistoryCapture();
        startBackgroundStreamMock.mockResolvedValueOnce({ jobId: 'must-not-start' });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(capture.historyRead);
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
            await nextTick();
            capture.release();
            await expect(send).resolves.toMatchObject({ status: 'detached' });
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
            expect(recoveryStore.has('thread-1')).toBe(false);
            expect(messageStore.get('assistant-msg-1')).toMatchObject({ pending: true });
            expect(messageStore.get('assistant-msg-1')?.error).toBeFalsy();
        } finally { capture.dispose(); scope.stop(); }
    });

    it('does not mark an unsent request stopped when the account changes during final preparation', async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const checkpointSaved = vi.fn();
        const originalPut = dbMock.chat_request_recoveries.put;
        const put = vi.spyOn(dbMock.chat_request_recoveries, 'put').mockImplementation(async row => {
            await originalPut(row);
            checkpointSaved();
            await held;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(checkpointSaved);
            sessionDataRef.value = { session: { authenticated: true, user: { id: 'user-2' }, workspace: { id: 'ws-1' } } };
            await nextTick();
            release();
            await expect(send).resolves.toMatchObject({ status: 'detached' });
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
            expect(runForegroundStreamLoopMock).not.toHaveBeenCalled();
            expect(messageStore.get('assistant-msg-1')).toMatchObject({ pending: true });
            expect(messageStore.get('assistant-msg-1')?.error).toBeFalsy();
        } finally { release(); put.mockRestore(); scope.stop(); }
    });

    it.each([true, false])('preserves Stop confirmation=%s during background history capture without dispatching', async (confirmed) => {
        const capture = holdBackgroundHistoryCapture();
        abortAdmissionMock.mockResolvedValueOnce({ aborted: confirmed, pending: !confirmed });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(capture.historyRead);
            chat.abort();
            capture.release();
            await expect(send).resolves.toMatchObject({ status: confirmed ? 'aborted' : 'detached', reason: confirmed ? 'aborted' : 'detached' });
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        } finally { capture.dispose(); scope.stop(); }
    });

    it.each(['account', 'conversation', 'workspace'] as const)('does not attach or consume a background tracker with a conflicting %s', async (conflict) => {
        const createTracker = ensureBackgroundJobTrackerMock.getMockImplementation()!;
        ensureBackgroundJobTrackerMock.mockImplementationOnce((params: any) => {
            const tracker = createTracker(params);
            if (conflict === 'account') tracker.userId = 'other-user';
            if (conflict === 'conversation') tracker.threadId = 'other-thread';
            if (conflict === 'workspace') tracker.workspaceId = 'other-workspace';
            tracker.completion = Promise.resolve({ status: 'complete', content: 'private other-account result' });
            return tracker;
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'thread-1'))!;
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(startBackgroundStreamMock);
            resolveBackgroundStart!({ jobId: 'conflicting-job' });
            await expect(send).resolves.toMatchObject({ status: 'detached' });
            expect(subscribeBackgroundJobMock).not.toHaveBeenCalled();
            expect(chat.messages.value.some(message => message.text.includes('private other-account result'))).toBe(false);
            expect(messageStore.get('assistant-msg-1')).toMatchObject({ pending: true });
            expect(messageStore.get('assistant-msg-1')?.error).toBeFalsy();
        } finally { scope.stop(); }
    });

    it.each(['missing', 'wrong-role', 'wrong-source', 'pending', 'deleted', 'future-version', 'wrong-anchor'] as const)('rejects a partial or mismatched compacted summary (%s) before native turn writes', async (failure) => {
        const { Or3DB } = await vi.importActual<typeof import('~/db/client')>('~/db/client');
        const origin = new Or3DB(`native-summary-${crypto.randomUUID()}`); await origin.open();
        await origin.threads.put({ id: 'source', status: 'ready', deleted: true, pinned: false, forked: false,
            clock: 1, created_at: 1, updated_at: 1 });
        await origin.threads.put({ id: 'comp-child', branch_mode: 'compacted', parent_thread_id: 'source', anchor_message_id: 'source-last', summary_message_id: 'summary',
            status: 'ready', deleted: false, pinned: false, forked: true, clock: 1, created_at: 1, updated_at: 1 });
        if (failure !== 'missing') await origin.messages.put({ id: 'summary', thread_id: 'comp-child', role: failure === 'wrong-role' ? 'assistant' : 'system',
            index: 0, data: { kind: 'compaction', content: 'Historical reference', compaction: { version: failure === 'future-version' ? 2 : 1, compaction_id: 'operation',
                source_thread_id: failure === 'wrong-source' ? 'foreign' : 'source', anchor_message_id: failure === 'wrong-anchor' ? 'other' : 'source-last', anchor_index: 0,
                generated_at: 1, model: 'test-model', message_count: 4, prior_message_count: 0, summary_markdown: 'Historical reference', landmarks: [], history_scope: { version: 1, segments: [] } } },
            pending: failure === 'pending', deleted: failure === 'deleted', clock: 1, created_at: 1, updated_at: 1 });
        activeDb = origin as unknown as typeof dbMock;
        runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        try {
            const chat = scope.run(() => useChat([], 'comp-child'))!;
            const originalCount = await origin.messages.count();
            const result = await chat.sendMessage('Draft and attachments must remain', { model: 'test-model', file_hashes: ['draft-file'] });
            expect(appendMessageMock.mock.calls.length, JSON.stringify(result)).toBe(0);
            expect(result).toMatchObject({ status: 'rejected', reason: 'unavailable' });
            expect(appendMessageMock).not.toHaveBeenCalled(); expect(runForegroundStreamLoopMock).not.toHaveBeenCalled(); expect(startBackgroundStreamMock).not.toHaveBeenCalled();
            expect(await origin.messages.count()).toBe(originalCount); expect(await origin.threads.count()).toBe(2);
            expect('userMessageId' in result).toBe(false);
            // Eventual sync of a valid pair enables admission in the same warm
            // view, without a remount or an original source row.
            await origin.messages.put({ id: 'summary', thread_id: 'comp-child', role: 'system', index: 0,
                data: { kind: 'compaction', content: 'Historical reference', compaction: { version: 1, compaction_id: 'operation',
                    source_thread_id: 'source', anchor_message_id: 'source-last', anchor_index: 0, generated_at: 1, model: 'test-model',
                    message_count: 4, prior_message_count: 0, summary_markdown: 'Historical reference', landmarks: [], history_scope: { version: 1, segments: [] } } },
                pending: false, deleted: false, clock: 2, created_at: 1, updated_at: 2 });
            const synced = await chat.sendMessage('Preserved draft', { model: 'test-model', file_hashes: ['draft-file'] });
            expect('reason' in synced ? synced.reason : undefined).not.toBe('unavailable');
            expect(appendMessageMock, JSON.stringify(synced)).toHaveBeenCalledTimes(2);
            expect(appendMessageMock.mock.calls[0]?.[0]).toMatchObject({ data: { content: 'Preserved draft' }, file_hashes: JSON.stringify(['draft-file']) });

        } finally { scope.stop(); activeDb = dbMock; origin.close(); await origin.delete(); }
    });
    it('does not replay a saved recovery into a different conversation after a held row read', async () => {
        runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
        messageStore.set('recovery-user', { id: 'recovery-user', role: 'user', thread_id: 'thread-1', index: 1 });
        recoveryStore.set('thread-1', { version: 1, thread_id: 'thread-1', request_id: 'old-request',
            user_message_id: 'recovery-user', assistant_message_id: 'recovery-assistant',
            input: { content: 'Origin recovery text', model: 'test-model' } });
        let release!: () => void; let entered = false;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const original = dbMock.messages.get;
        const get = vi.spyOn(dbMock.messages, 'get').mockImplementation(async id => {
            if (id === 'recovery-assistant') { entered = true; await gate; return { id, pending: true }; }
            return original(id);
        });
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            const retry = chat.retryMessage('recovery-user');
            await vi.waitFor(() => expect(entered).toBe(true));
            await chat.switchThread('thread-2', { seedMessages: [], historyAlreadyLoaded: true });
            release();
            await expect(retry).resolves.toMatchObject({ status: 'rejected', reason: 'unavailable' });
            expect(appendMessageMock).not.toHaveBeenCalled();
        } finally { release(); get.mockRestore(); chat.dispose(); }
    });

    it('abandons a public retry after switching away and back while its preparation hook waits', async () => {
        runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
        const rows = [
            { id: 'retry-user', role: 'user', thread_id: 'thread-1', index: 0, data: { content: 'old prompt' }, deleted: false },
            { id: 'retry-assistant', role: 'assistant', thread_id: 'thread-1', index: 1, data: { content: 'old reply' }, deleted: false },
        ];
        for (const row of rows) messageStore.set(row.id, row);
        messagesByThreadMock.mockImplementation(async (threadId) =>
            [...messageStore.values()].filter((row) => row.thread_id === threadId)
        );
        let release!: () => void;
        const preparation = new Promise<void>((resolve) => { release = resolve; });
        hookDoActionMock.mockImplementation(async (name) => {
            if (name === 'ai.chat.retry:action:before') {
                await preparation;
            }
        });

        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        let retry: ReturnType<typeof chat.retryMessage> | undefined;
        try {
            retry = chat.retryMessage('retry-user');
            await vi.waitFor(() => expect(hookDoActionMock).toHaveBeenCalledWith(
                'ai.chat.retry:action:before', expect.objectContaining({ originalUserId: 'retry-user' })
            ));
            await chat.switchThread('thread-2', {
                seedMessages: [{ id: 'other-turn', role: 'user', content: 'other chat' }],
                historyAlreadyLoaded: true,
            });
            await chat.switchThread('thread-1', {
                seedMessages: [
                    { id: 'retry-user', role: 'user', content: 'fresh prompt' },
                    { id: 'retry-assistant', role: 'assistant', content: 'fresh reply' },
                ],
                historyAlreadyLoaded: true,
            });
            const saved = [...messageStore.entries()];
            release();
            await retry;

            expect(appendMessageMock).not.toHaveBeenCalled();
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
            expect(runForegroundStreamLoopMock).not.toHaveBeenCalled();
            expect(chat.messages.value.map(({ id, text }) => ({ id, text }))).toEqual([
                { id: 'retry-user', text: 'fresh prompt' },
                { id: 'retry-assistant', text: 'fresh reply' },
            ]);
            expect([...messageStore.entries()]).toEqual(saved);
        } finally {
            release();
            await retry;
            chat.dispose();
            scope.stop();
        }
    });

    it('cancels synchronously admitted work while its outgoing filter is awaiting', async () => {
        startBackgroundStreamMock.mockResolvedValueOnce({
            jobId: 'unexpected-job',
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        hookApplyFiltersMock.mockImplementation(async (name, value) => {
            if (name === 'ui.chat.message:filter:outgoing') await gate;
            return value;
        });
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const sending = chat.sendMessage('hello');
        expect(chat.loading.value).toBe(true);
        chat.abort();
        release();
        await expect(sending).resolves.toMatchObject({ status: 'aborted' });
        expect(appendMessageMock).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        expect(chat.loading.value).toBe(false);
        expect(chat.requestState.value).toMatchObject({ status: 'terminal' });
    });

    it('preserves reasoning-only output on a foreground stop', async () => {
        runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
        runForegroundStreamLoopMock.mockImplementationOnce(
            ({ tailAssistant, abortSignal }: any) => {
                tailAssistant.value = {
                    id: 'assistant-msg-1',
                    role: 'assistant',
                    text: '',
                    reasoning_text: 'partial reasoning',
                    pending: true,
                };
                return new Promise<void>((_resolve, reject) => {
                    abortSignal.addEventListener(
                        'abort',
                        () => reject(new DOMException('Stopped', 'AbortError')),
                        { once: true }
                    );
                });
            }
        );
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const sending = chat.sendMessage('hello');
        await waitForCall(runForegroundStreamLoopMock);
        chat.abort();
        await expect(sending).resolves.toMatchObject({ status: 'aborted' });
        expect(messageStore.get('assistant-msg-1')).toMatchObject({
            pending: false,
            error: 'stopped',
            data: { reasoning_text: 'partial reasoning' },
        });
        expect(chat.loading.value).toBe(false);
    });

    it('settles a failed terminal save without announcing successful completion', async () => {
        runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
        terminalPersistFailure.value = true;
        runForegroundStreamLoopMock.mockImplementationOnce(
            ({ tailAssistant }: any) => {
                tailAssistant.value = {
                    id: 'assistant-msg-1',
                    role: 'assistant',
                    text: 'finished answer',
                    pending: false,
                };
            }
        );
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        await expect(chat.sendMessage('hello')).resolves.toMatchObject({
            status: 'failed',
            error: expect.stringContaining('terminal save unavailable'),
        });
        expect(chat.loading.value).toBe(false);
        expect(chat.requestState.value).toMatchObject({ status: 'terminal' });
        expect(
            hookDoActionMock.mock.calls.some(
                ([name]) => name === 'ai.chat.stream:action:complete'
            )
        ).toBe(false);
        expect(
            chat.messages.value.some(
                (message) => message.text === 'finished answer'
            ) || chat.tailAssistant.value?.text === 'finished answer'
        ).toBe(true);
        // Finish the retained save here. Its one-second retry would otherwise
        // read this shared fixture row in the middle of a later test.
        terminalPersistFailure.value = false;
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(messageStore.get('assistant-msg-1')).toMatchObject({
            pending: false, data: { content: 'finished answer' },
        }));
    });

    it('does not register a late UI subscriber after clear() detaches the chat', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');

        const chat = useChat([], 'thread-1');

        const sendPromise = chat.sendMessage('hello', messageOptions());

        await waitForCall(startBackgroundStreamMock);
        chat.clear();

        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-race-1' });
        await sendPromise;

        expect(ensureBackgroundJobTrackerMock).toHaveBeenCalledTimes(1);
        expect(subscribeBackgroundJobMock).not.toHaveBeenCalled();
        expect(latestTracker?.subscribers.size ?? -1).toBe(0);
    });

    it('hydrates persisted workflow image hashes into the live message', async () => {
        consumeWorkflowSend = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');

        await expect(
            chat.sendMessage('generate an image', messageOptions())
        ).resolves.toMatchObject({
            status: 'detached',
            assistantMessageId: 'assistant-msg-1',
        });

        const workflowHook = hookOnMock.mock.calls.find(
            ([name]) => name === 'workflow.execution:action:state_update'
        )?.[1] as
            | ((payload: {
                  messageId: string;
                  state: { executionState: string; finalOutput: string };
              }) => void)
            | undefined;
        expect(workflowHook).toBeTypeOf('function');

        messageStore.set('assistant-msg-1', {
            ...messageStore.get('assistant-msg-1'),
            file_hashes: JSON.stringify(['generated-image-hash']),
        });
        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'completed', finalOutput: 'done' },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            chat.rawMessages.value.find((m) => m.id === 'assistant-msg-1')
        ).toMatchObject({
            content: 'done',
            file_hashes: JSON.stringify(['generated-image-hash']),
        });
        expect(
            chat.messages.value.find((m) => m.id === 'assistant-msg-1')
        ).toMatchObject({
            text: 'done',
            file_hashes: ['generated-image-hash'],
        });
    });

    it('releases a detached scope when the workflow ends without output', async () => {
        consumeWorkflowSend = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        await expect(
            chat.sendMessage('generate an image', messageOptions())
        ).resolves.toMatchObject({ status: 'detached' });

        const workflowHook = hookOnMock.mock.calls.find(
            ([name]) => name === 'workflow.execution:action:state_update'
        )?.[1] as
            | ((payload: {
                  messageId: string;
                  state: { executionState: string; finalOutput?: string };
              }) => void)
            | undefined;
        expect(workflowHook).toBeTypeOf('function');
        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'error' },
        });

        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'completed', finalOutput: 'done' },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            chat.rawMessages.value.find((m) => m.id === 'assistant-msg-1')
        ).not.toMatchObject({ content: 'done' });
    });

    it('ignores a late workflow event while another request is active', async () => {
        consumeWorkflowSend = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        await expect(
            chat.sendMessage('generate an image', messageOptions())
        ).resolves.toMatchObject({ status: 'detached' });

        const workflowHook = hookOnMock.mock.calls.find(
            ([name]) => name === 'workflow.execution:action:state_update'
        )?.[1] as
            | ((payload: {
                  messageId: string;
                  state: { executionState: string; finalOutput?: string };
              }) => void)
            | undefined;
        expect(workflowHook).toBeTypeOf('function');
        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'error' },
        });

        consumeWorkflowSend = false;
        const secondSend = chat.sendMessage('unrelated request', messageOptions());
        await waitForCall(startBackgroundStreamMock);

        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'completed', finalOutput: 'stale' },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
            chat.rawMessages.value.find((m) => m.id === 'assistant-msg-1')
        ).not.toMatchObject({ content: 'stale' });

        resolveBackgroundStart?.({ jobId: 'job-after-workflow' });
        await secondSend;
    });

    it('releases a workflow scope when request setup fails before routing', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        hookDoActionMock.mockRejectedValueOnce(new Error('setup failed'));
        const chat = useChat([], 'thread-1');
        await expect(
            chat.sendMessage('hello', messageOptions())
        ).resolves.toMatchObject({ status: 'failed' });

        const workflowHook = hookOnMock.mock.calls.find(
            ([name]) => name === 'workflow.execution:action:state_update'
        )?.[1] as
            | ((payload: {
                  messageId: string;
                  state: { executionState: string; finalOutput?: string };
              }) => void)
            | undefined;
        expect(workflowHook).toBeTypeOf('function');
        workflowHook?.({
            messageId: 'assistant-msg-1',
            state: { executionState: 'completed', finalOutput: 'done' },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            chat.rawMessages.value.find((m) => m.id === 'assistant-msg-1')
        ).toBeUndefined();
    });

    it('admits only one send synchronously before the first await', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const params = messageOptions();

        const first = chat.sendMessage('first', params);
        const firstState = chat.requestState.value;
        const firstRequestId = 'requestId' in firstState ? firstState.requestId : undefined;
        expect(firstRequestId).toEqual(expect.any(String));
        const second = await chat.sendMessage('second', params);

        expect(second).toEqual({ status: 'rejected', reason: 'busy' });
        await waitForCall(startBackgroundStreamMock);
        expect(appendMessageMock).toHaveBeenCalledTimes(2);
        resolveBackgroundStart?.({ jobId: 'job-one-winner' });
        await expect(first).resolves.toMatchObject({
            status: 'complete',
            requestId: firstRequestId,
        });
        expect(chat.requestState.value).toMatchObject({ status: 'terminal' });
    });

    it.each(['terminalStatus', 'transportInterrupted', 'idle'])('primes only resumable jobs (%s) and clears job info on navigation', async flag => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const attachment = await import('~/utils/chat/useAi-internal/backgroundAttachment');
        const factory = vi.spyOn(attachment, 'createBackgroundAttachmentCoordinator');
        const { primeBackgroundJobUpdate } = await import('~/utils/chat/useAi-internal/backgroundJobs');
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat())!;
        try {
            const createTracker = ensureBackgroundJobTrackerMock.getMockImplementation()!;
            if (flag !== 'idle') {
                ensureBackgroundJobTrackerMock.mockImplementation(params => Object.assign(createTracker(params), {
                    active: false, [flag]: flag === 'terminalStatus' ? { status: 'complete' } : true,
                }));
            }
            messagesByThreadMock.mockImplementation(async thread => thread === 'thread-1' ? [{
                id: 'assistant', role: 'assistant', pending: true, data: { background_job_id: 'job-idle', content: 'seed' },
            }] : []);
            await chat.switchThread('thread-1', {
                seedMessages: [{ id: 'assistant', role: 'assistant', content: '', pending: true }],
                historyAlreadyLoaded: true,
            });
            const { backgroundJobInfo } = factory.mock.calls[0]![0];
            expect(backgroundJobInfo.value?.jobId).toBe('job-idle');
            expect(subscribeBackgroundJobMock).toHaveBeenCalled();
            expect(primeBackgroundJobUpdate).toHaveBeenCalledTimes(flag === 'idle' ? 1 : 0);
            expect(chat.messages.value[0]?.text).toBe('seed');
            if (flag === 'idle') {
                const subscriber = subscribeBackgroundJobMock.mock.calls[0]![1];
                subscriber.onUpdate({ content: 'seed!', delta: '!', reasoning: 'why', status: { status: 'streaming' } });
                expect(chat.tailAssistant.value).toBeNull();
                expect(chat.messages.value[0]).toMatchObject({ text: 'seed!', reasoning_text: 'why', pending: false });
            }
            await chat.switchThread('thread-2', { seedMessages: [], historyAlreadyLoaded: true });
            expect(backgroundJobInfo.value).toBeNull();
        } finally {
            scope.stop();
            factory.mockRestore();
        }
    });

    it('publishes tail metadata while streaming repeated tool snapshots through the accumulator', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'))!;
        const send = chat.sendMessage('hello', messageOptions());
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart!({ jobId: 'job-tail' });
        await waitForCall(subscribeBackgroundJobMock);
        const subscriber = latestTracker.subscribers.values().next().value;
        const changed = vi.fn();
        const stop = watch(chat.tailAssistant, changed, { flush: 'sync' });
        try {
            subscriber.onReconnecting(true);
            expect(chat.tailAssistant.value?.reconnecting).toBe(true);
            expect(changed).toHaveBeenCalledTimes(1);
            subscriber.onReconnecting(true);
            expect(changed).toHaveBeenCalledTimes(1);
            subscriber.onReconnecting(false);
            const tool = { id: 'tool', name: 'browser_tool', runtime: 'client', status: 'pending', waitingOtherDevice: true };
            subscriber.onUpdate({ content: 'a', delta: 'a', status: { status: 'streaming', tool_calls: [tool] } });
            expect(changed).toHaveBeenCalledTimes(3);
            expect(chat.tailAssistant.value).toMatchObject({ pending: false, toolCalls: [tool] });
            subscriber.onUpdate({ content: 'ab', delta: 'b', reasoning: 'thinking',
                status: { status: 'streaming', tool_calls: [{ ...tool }] } });
            expect(changed).toHaveBeenCalledTimes(3);
            expect(chat.streamState).toMatchObject({ text: 'ab', reasoningText: 'thinking' });
            subscriber.onUpdate({ content: 'ab', delta: '', status: {
                status: 'streaming', tool_calls: [{ ...tool, waitingOtherDevice: false }],
            } });
            expect(changed).toHaveBeenCalledTimes(4);
            expect(chat.tailAssistant.value?.toolCalls?.[0]?.waitingOtherDevice).toBe(false);
            subscriber.onTransportError({ status: { trackingInterruptedKind: 'missing' } });
            expect(changed).toHaveBeenCalledTimes(5);
            expect(chat.tailAssistant.value?.error).toBe('stream_interrupted');
        } finally {
            stop();
            latestTracker.resolveCompletion({ id: 'job-tail', status: 'complete', content: 'ab' });
            await send;
            scope.stop();
        }
    });

    it('retires discarded tool cards when a replacement attempt has no tools', async () => {
        vi.resetModules();
        holdBackgroundCompletion = true;
        const row = { id: 'partial', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: '', background_job_id: 'running', background_job_attempt: 1 } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockResolvedValue([row]);
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: '', pending: true }],
            row.thread_id, undefined, { historyAlreadyLoaded: true });
        try {
            await waitForCall(subscribeBackgroundJobMock);
            const subscriber = subscribeBackgroundJobMock.mock.calls[0]![1];
            const tool = { id: 'old', name: 'lookup', status: 'pending', waitingOtherDevice: true };
            subscriber.onUpdate({ content: '', delta: '', status: { status: 'streaming', attempt: 1, tool_calls: [tool] } });
            subscriber.onUpdate({ content: 'part', delta: 'part', status: { status: 'streaming', attempt: 1 } });
            expect(chat.messages.value[0]?.toolCalls).toMatchObject([tool]);
            subscriber.onUpdate({ content: 'new', delta: '', replace: true,
                status: { status: 'streaming', attempt: 2, content_reset: true } });
            expect(chat.messages.value[0]?.text).toBe('new');
            expect(chat.messages.value[0]?.toolCalls ?? []).toEqual([]);
            subscriber.onUpdate({ content: 'late', delta: '', status: { status: 'streaming', attempt: 1, tool_calls: [tool] } });
            expect(chat.messages.value[0]?.toolCalls ?? []).toEqual([]);
        } finally { chat.dispose(); }
    });

    it('shows validated delegated child metadata in background updates', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const send = chat.sendMessage('hello', { model: 'test-model' } as any);
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart!({ jobId: 'job-delegation' });
        await waitForCall(subscribeBackgroundJobMock);
        const subscriber = latestTracker.subscribers.values().next().value;
        const activity = { version: 2, callId: 'call', children: [
            { index: 0, threadId: 'child', modelName: 'Model', outcome: 'working' },
        ] };
        const call = { id: 'call', name: 'delegate_chat', status: 'complete', args: '{}', delegation: activity, text_offset: 3 };
        subscriber.onUpdate({ content: '', delta: '', status: { status: 'streaming', tool_calls: [call] } });
        expect(chat.tailAssistant.value?.toolCalls?.[0]).toMatchObject({ delegation: activity, text_offset: 3 });
        subscriber.onUpdate({ content: '', delta: '', status: { status: 'streaming', tool_calls: [
            { ...call, delegation: { ...activity, callId: 'other' } },
        ] } });
        expect(chat.tailAssistant.value?.toolCalls?.[0]).not.toHaveProperty('delegation');
        latestTracker.resolveCompletion({ id: 'job-delegation', status: 'complete', threadId: 'thread-1',
            messageId: 'assistant-msg-1', model: 'test-model', chunksReceived: 1, startedAt: Date.now(),
            completedAt: Date.now(), content: 'done' });
        await send;
    });

    it('shows an independently edited canonical message when an older terminal result arrives', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const send = chat.sendMessage('hello', { model: 'test-model' } as any);
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart!({ jobId: 'job-edited' });
        await waitForCall(subscribeBackgroundJobMock);
        const row = messageStore.get('assistant-msg-1');
        expect(row.data.generation_id).toBe(chat.streamId.value);
        messageStore.set(row.id, { ...row, pending: false, error: null,
            data: { ...row.data, content: 'edited answer', generation_state: 'complete', background_job_id: 'job-edited' } });
        const status = { id: 'job-edited', status: 'complete', threadId: 'thread-1', messageId: row.id,
            model: 'test-model', chunksReceived: 1, startedAt: Date.now(), content: 'original answer', canonicalFinalized: true };
        const subscriber = latestTracker.subscribers.values().next().value;
        let releaseRead!: () => void;
        const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
        const originalGet = dbMock.messages.get;
        const reads = vi.spyOn(dbMock.messages, 'get').mockImplementation(async (id) => {
            if (id === row.id) await readGate;
            return originalGet(id);
        });
        try {
            subscriber.onComplete({ status, content: 'original answer', delta: '', canonicalFinalized: true });
            latestTracker.resolveCompletion(status);
            await waitForCall(reads);
            const edited = messageStore.get(row.id);
            messageStore.set(row.id, { ...edited, data: { ...edited.data, content: 'newer edit' } });
            releaseRead();
            await send;
            await vi.waitFor(() => expect(chat.tailAssistant.value?.text).toBe('newer edit'));
            expect(messageStore.get(row.id).data.content).toBe('newer edit');
            expect(chat.requestState.value).toMatchObject({ status: 'terminal', result: { status: 'complete' } });
        } finally {
            releaseRead();
            reads.mockRestore();
        }
    });

    it('restores a completed canonical answer after a transient local read failure', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const send = chat.sendMessage('hello', { model: 'test-model' } as any);
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart!({ jobId: 'job-read-retry' });
        await waitForCall(subscribeBackgroundJobMock);
        const row = messageStore.get('assistant-msg-1');
        messageStore.set(row.id, { ...row, pending: false, error: null,
            data: { ...row.data, content: 'saved canonical answer', generation_state: 'complete', background_job_id: 'job-read-retry' } });
        const originalGet = dbMock.messages.get;
        let failed = false;
        const reads = vi.spyOn(dbMock.messages, 'get').mockImplementation(async (id) => {
            if (id === row.id && !failed) {
                failed = true;
                throw new Error('temporary local database failure');
            }
            return originalGet(id);
        });
        try {
            const status = { id: 'job-read-retry', status: 'complete', threadId: 'thread-1', messageId: row.id,
                model: 'test-model', chunksReceived: 1, startedAt: Date.now(), content: 'older streamed answer', canonicalFinalized: true };
            latestTracker.subscribers.values().next().value.onComplete({ status, content: 'older streamed answer', delta: '', canonicalFinalized: true });
            latestTracker.resolveCompletion(status);
            await send;
            expect(failed).toBe(true);
            await vi.waitFor(() => expect(chat.tailAssistant.value?.text).toBe('saved canonical answer'));
            expect(messageStore.get(row.id).data.content).toBe('saved canonical answer');
        } finally {
            chat.dispose();
            reads.mockRestore();
        }
    });

    it('stops retrying a completed canonical read after the view is disposed', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const send = chat.sendMessage('hello', { model: 'test-model' } as any);
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart!({ jobId: 'job-read-disposed' });
        await waitForCall(subscribeBackgroundJobMock);
        const row = messageStore.get('assistant-msg-1');
        messageStore.set(row.id, { ...row, pending: false,
            data: { ...row.data, content: 'saved answer', generation_state: 'complete', background_job_id: 'job-read-disposed' } });
        let rejectRead!: (error: Error) => void;
        let startedRead!: () => void;
        const started = new Promise<void>((resolve) => { startedRead = resolve; });
        const originalGet = dbMock.messages.get;
        const reads = vi.spyOn(dbMock.messages, 'get').mockImplementation(async (id) => {
            if (id !== row.id) return originalGet(id);
            startedRead();
            return new Promise((_, reject) => { rejectRead = reject; });
        });
        try {
            const status = { id: 'job-read-disposed', status: 'complete', threadId: 'thread-1', messageId: row.id,
                model: 'test-model', chunksReceived: 1, startedAt: Date.now(), content: 'old answer', canonicalFinalized: true };
            latestTracker.subscribers.values().next().value.onComplete({ status, content: 'old answer', delta: '', canonicalFinalized: true });
            latestTracker.resolveCompletion(status);
            await started;
            rejectRead(new Error('temporary local database failure'));
            // Dispose while the bounded retry is waiting, before it can read again.
            await new Promise((resolve) => setTimeout(resolve, 20));
            chat.dispose();
            await send;
            expect(reads).toHaveBeenCalledTimes(1);
            expect(messageStore.get(row.id).data.content).toBe('saved answer');
        } finally {
            chat.dispose();
            reads.mockRestore();
        }
    });

    it.each(['deleted', 'new generation'] as const)(
        'does not project an older terminal result after the canonical row is %s',
        async (change) => {
            holdBackgroundCompletion = true;
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            const chat = useChat([], 'thread-1');
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(startBackgroundStreamMock);
            resolveBackgroundStart!({ jobId: 'job-stale-row' });
            await waitForCall(subscribeBackgroundJobMock);
            const row = messageStore.get('assistant-msg-1');
            messageStore.set(row.id, { ...row, pending: false,
                data: { ...row.data, content: 'saved answer', background_job_id: 'job-stale-row' } });
            let releaseRead!: () => void;
            const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
            const originalGet = dbMock.messages.get;
            const reads = vi.spyOn(dbMock.messages, 'get').mockImplementation(async (id) => {
                if (id === row.id) await gate;
                return originalGet(id);
            });
            try {
                const status = { id: 'job-stale-row', status: 'complete', threadId: 'thread-1', messageId: row.id,
                    model: 'test-model', chunksReceived: 1, startedAt: Date.now(), content: 'old answer', canonicalFinalized: true };
                latestTracker.subscribers.values().next().value.onComplete({ status, content: 'old answer', delta: '', canonicalFinalized: true });
                latestTracker.resolveCompletion(status);
                await waitForCall(reads);
                const saved = messageStore.get(row.id);
                const replacement = change === 'deleted' ? { ...saved, deleted: true } : {
                    ...saved, pending: true, data: { ...saved.data, generation_id: 'new-generation', content: 'new generation' },
                };
                messageStore.set(row.id, replacement);
                releaseRead();
                await send;
                expect(chat.tailAssistant.value?.text).not.toBe('old answer');
                expect(messageStore.get(row.id)).toEqual(replacement);
            } finally {
                releaseRead();
                reads.mockRestore();
            }
        }
    );

    it('keeps the completed result stable when late background callbacks arrive', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');

        const chat = useChat([], 'thread-1');

        const sendPromise = chat.sendMessage('hello', messageOptions());

        await waitForCall(startBackgroundStreamMock);
        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-normal-1' });
        await sendPromise;

        expect(ensureBackgroundJobTrackerMock).toHaveBeenCalledTimes(1);
        expect(subscribeBackgroundJobMock).toHaveBeenCalledTimes(1);
        expect(latestTracker?.subscribers.size ?? 0).toBe(1);
        const subscriber = latestTracker.subscribers.values().next().value;
        subscriber.onUpdate({
            content: 'late text', delta: 'late text',
            status: { status: 'streaming' },
        });
        subscriber.onComplete({
            content: 'duplicate completion', status: { status: 'complete' },
        });
        await Promise.resolve();
        expect(chat.tailAssistant.value?.text).toBe('done');
        expect(chat.loading.value).toBe(false);
        expect(chat.requestState.value).toMatchObject({
            status: 'terminal', result: { status: 'complete' },
        });
    });

    it('reports one background failure when subscriber and completion both deliver it', async () => {
        // The transport has two terminal delivery paths. The controller must
        // report once, settle controls and keep the saved turn recoverable.
        holdBackgroundCompletion = true;
        vi.resetModules();
        const errors = await import('~/utils/errors');
        const report = vi.spyOn(errors, 'reportError');
        try {
            const { useChat } = await import('~/composables/chat/useAi');
            const chat = useChat([], 'thread-1');
            const send = chat.sendMessage('hello', { model: 'test-model', files: [], file_hashes: [], context_hashes: [] });
            await waitForCall(startBackgroundStreamMock);
            resolveBackgroundStart?.({ jobId: 'job-failed-once' });
            await waitForCall(subscribeBackgroundJobMock);
            const status = { id: 'job-failed-once', status: 'error', error: 'Provider failure', content: '', attempt: 1 };
            const subscriber = latestTracker.subscribers.values().next().value;
            subscriber.onError({ status, content: '', delta: '' });
            latestTracker.resolveCompletion(status);
            await expect(send).resolves.toMatchObject({ status: 'failed' });
            expect(report).toHaveBeenCalledTimes(1);
            expect(chat.loading.value).toBe(false);
            expect(chat.tailAssistant.value).toMatchObject({ pending: false, error: expect.any(String) });
            subscriber.onError({ status, content: '', delta: '' });
            await nextTick();
            expect(report).toHaveBeenCalledTimes(1);
        } finally { report.mockRestore(); }
    });

    it('keeps server tools in background streaming', async () => {
        enabledToolDefsRef.value = [
            {
                type: 'function',
                function: {
                    name: 'server_tool',
                    description: 'server tool',
                    parameters: { type: 'object', properties: {} },
                },
                runtime: 'server',
            },
        ];

        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');

        const chat = useChat([], 'thread-1');
        const sendPromise = chat.sendMessage('hello with tools', messageOptions());

        await waitForCall(startBackgroundStreamMock);
        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-tools-1' });
        await sendPromise;

        const lastCall =
            startBackgroundStreamMock.mock.calls[
                startBackgroundStreamMock.mock.calls.length - 1
            ]?.[0];
        expect(lastCall?.tools).toBeDefined();
        expect(Array.isArray(lastCall?.tools)).toBe(true);
        expect(lastCall?.tools).toHaveLength(1);
        expect(lastCall?.toolRuntime).toEqual({
            server_tool: 'server',
        });
    });

    it('admits client and server tools into the same background turn', async () => {
        enabledToolDefsRef.value = [
            {
                type: 'function',
                function: {
                    name: 'server_tool',
                    description: 'server tool',
                    parameters: { type: 'object', properties: {} },
                },
                runtime: 'server',
            },
            {
                type: 'function',
                function: {
                    name: 'client_tool',
                    description: 'client tool',
                    parameters: { type: 'object', properties: {} },
                },
                runtime: 'client',
            },
        ];
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const sendPromise = chat.sendMessage('use a client tool', messageOptions());
        await waitForCall(startBackgroundStreamMock);
        resolveBackgroundStart?.({ jobId: 'job-mixed-tools' });
        await sendPromise;

        expect(runForegroundStreamLoopMock).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).toHaveBeenCalledWith(
            expect.objectContaining({
                tools: enabledToolDefsRef.value,
                toolRuntime: {
                    server_tool: 'server',
                    client_tool: 'client',
                },
            })
        );
    });

    it.each(['selected', 'historical', 'browser-hook', 'old-server', 'completion-listener', 'removed-action'] as const)(
        'captures only identified instructions for background delegation (%s)', async scenario => {
            enabledToolDefsRef.value = [{ type: 'function', function: { name: 'delegate_chat', description: 'Delegate',
                parameters: { type: 'object', properties: {} } }, runtime: 'client' }];
            const instruction = { role: 'system', content: [{ type: 'text', text: 'Selected prompt' }] };
            const historical = { role: 'system', content: [{ type: 'text', text: 'Private historical summary' }] };
            if (scenario !== 'historical') buildSystemPromptMessageMock.mockResolvedValueOnce({ role: 'system', content: 'Selected prompt' });
            buildOpenRouterMessagesForSendMock.mockResolvedValueOnce([...(scenario === 'historical' ? [historical] : [instruction, historical]),
                { role: 'user', content: 'hello' }] as any);
            defaultsCaptureAvailableMock.mockResolvedValue(scenario !== 'old-server');
            hookHasFilterMock.mockImplementation(name => scenario === 'browser-hook' && name === 'ai.chat.send:filter:prepare');
            let preparationActionPresent = scenario === 'removed-action';
            hookHasActionMock.mockImplementation(name => (scenario === 'completion-listener' && name === 'ai.chat.stream:action:complete') ||
                (preparationActionPresent && name === 'ai.chat.send:action:before'));
            if (scenario === 'removed-action') hookDoActionMock.mockImplementation(async name => {
                if (name === 'ai.chat.send:action:before') preparationActionPresent = false;
            });
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            const chat = useChat([], 'thread-1');
            const send = chat.sendMessage('hello', { model: 'test-model' } as any);
            await waitForCall(startBackgroundStreamMock);
            const sent = startBackgroundStreamMock.mock.calls.at(-1)![0];
            if (scenario === 'selected' || scenario === 'completion-listener') expect(sent.delegationDefaults).toEqual({ version: 1, instructions: [instruction] });
            else if (scenario === 'historical') expect(sent.delegationDefaults).toEqual({ version: 1, instructions: [] });
            else expect(sent.delegationDefaults).toBeUndefined();
            resolveBackgroundStart?.({ jobId: `defaults-${scenario}` });
            await send;
            chat.dispose();
        });

    // A retained plugin/controller reference must not admit work after teardown.
    it('rejects sends after disposal without preparing or persisting a turn', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        chat.dispose();
        startBackgroundStreamMock.mockRejectedValueOnce(new Error('Disposed send reached transport'));
        await expect(chat.sendMessage('late send', { model: 'test-model' })).resolves.toMatchObject({ status: 'rejected', reason: 'unavailable' });
        expect(appendMessageMock).not.toHaveBeenCalled();
        expect(startBackgroundStreamMock).not.toHaveBeenCalled();
    });

    it.each(['switch', 'superseded', 'disposed'] as const)('settles a foreground stream before switching threads (%s)', async navigation => {
        runtimeConfigRef.value.public.backgroundStreaming = {
            enabled: false,
        };
        const foregroundAbort = {
            reject: null as ((reason: unknown) => void) | null,
        };
        runForegroundStreamLoopMock.mockImplementationOnce(
            ({ abortSignal, tailAssistant }: any) => {
                tailAssistant.value = {
                    id: 'assistant-msg-1',
                    role: 'assistant',
                    text: 'partial answer',
                    pending: true,
                };
                return new Promise<void>((_resolve, reject) => {
                    abortSignal.addEventListener(
                        'abort',
                        () => {
                            foregroundAbort.reject = reject;
                        },
                        { once: true }
                    );
                });
            }
        );

        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const sendPromise = chat.sendMessage('foreground please', messageOptions());

        await waitForCall(runForegroundStreamLoopMock);
        const switchPromise = chat.switchThread('thread-2');
        await nextTick();

        // The old callbacks still own the shared reactive refs until abort
        // cleanup has persisted their terminal state.
        expect(chat.threadId.value).toBe('thread-1');
        const newerSwitch = navigation === 'superseded' ? chat.switchThread('thread-1') : undefined;
        if (navigation === 'disposed') chat.dispose();
        expect(foregroundAbort.reject).not.toBeNull();
        if (!foregroundAbort.reject) {
            throw new Error('Foreground abort handler was not installed');
        }
        foregroundAbort.reject(
            new DOMException('The operation was aborted', 'AbortError')
        );

        await expect(sendPromise).resolves.toMatchObject({
            status: 'aborted',
            reason: 'aborted',
        });
        await Promise.all([switchPromise, newerSwitch]);

        expect(chat.threadId.value).toBe(navigation === 'switch' ? 'thread-2' : 'thread-1');
        expect(appendMessageMock.mock.calls).toHaveLength(2);
        expect(
            appendMessageMock.mock.calls.every(
                ([message]) => message.thread_id === 'thread-1'
            )
        ).toBe(true);
    });

    it('appends background deltas to the tail accumulator without full resets', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');

        const chat = useChat([], 'thread-1');

        const sendPromise = chat.sendMessage('hello', messageOptions());

        await waitForCall(startBackgroundStreamMock);
        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-delta-1' });
        await waitForCall(subscribeBackgroundJobMock);
        const resetCallsBeforeUpdates = streamAccResetMock.mock.calls.length;

        const subscriber = latestTracker?.subscribers.values().next().value as
            | {
                  onUpdate?: (payload: {
                      content: string;
                      delta: string;
                      status: Record<string, unknown>;
                  }) => void;
              }
            | undefined;

        subscriber?.onUpdate?.({
            content: 'abc',
            delta: 'abc',
            status: { status: 'streaming' },
        });
        subscriber?.onUpdate?.({
            content: 'abcd',
            delta: 'd',
            status: { status: 'streaming' },
        });

        expect(chat.streamState.text).toBe('abcd');
        expect(streamAccAppendMock).toHaveBeenNthCalledWith(1, 'abc', {
            kind: 'text',
        });
        expect(streamAccAppendMock).toHaveBeenNthCalledWith(2, 'd', {
            kind: 'text',
        });
        expect(streamAccResetMock.mock.calls.length).toBe(
            resetCallsBeforeUpdates
        );
        latestTracker.resolveCompletion({ status: 'complete', content: 'abcd' });
        await sendPromise;
    });

    it('clears stale live text for an empty recovery replacement', async () => {
        holdBackgroundCompletion = true;
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const sendPromise = chat.sendMessage('hello', messageOptions());
        await waitForCall(startBackgroundStreamMock);
        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-reset-1' });
        await waitForCall(subscribeBackgroundJobMock);
        const subscriber = latestTracker?.subscribers.values().next().value as
            | { onUpdate?: (payload: any) => void }
            | undefined;

        subscriber?.onUpdate?.({
            content: 'old partial',
            delta: 'old partial',
            reasoning: 'old reasoning',
            status: { status: 'streaming' },
        });
        expect(chat.streamState.reasoningText).toBe('old reasoning');
        subscriber?.onUpdate?.({
            content: 'old partial',
            delta: '',
            reasoning: 'new reasoning',
            status: { status: 'streaming' },
        });
        expect(chat.streamState.reasoningText).toBe('new reasoning');
        subscriber?.onUpdate?.({
            content: '',
            delta: '',
            replace: true,
            reasoning: '',
            reasoningReplace: true,
            status: { status: 'streaming', content_reset: true, attempt: 2 },
        });
        expect(chat.streamState.text).toBe('');
        expect(chat.streamState.reasoningText).toBe('');
        expect(chat.tailAssistant.value?.reasoning_text ?? '').toBe('');

        subscriber?.onUpdate?.({
            content: 'new',
            delta: 'new',
            status: { status: 'streaming', attempt: 2 },
        });
        expect(chat.streamState.text).toBe('new');
        latestTracker.resolveCompletion({ status: 'complete', content: 'new', attempt: 2 });
        await sendPromise;
    });

    it('persists extraTextParts in the user message data.content', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');

        const chat = useChat([], 'thread-1');

        const sendPromise = chat.sendMessage('', {
            files: [],
            model: 'test-model',
            file_hashes: [],
            online: false,
            context_hashes: [],
            extraTextParts: ['pasted long text block'],
        } as any);

        await waitForCall(startBackgroundStreamMock);
        if (!resolveBackgroundStart) {
            throw new Error('Background start resolver was not initialized');
        }
        resolveBackgroundStart({ jobId: 'job-extra-1' });
        await sendPromise;

        const userAppendCall = appendMessageMock.mock.calls.find(
            (call) => call[0]?.role === 'user'
        );
        expect(userAppendCall).toBeDefined();
        expect(userAppendCall?.[0]?.data?.content).toContain(
            'pasted long text block'
        );
    });

    it('finalizes the assistant placeholder when background start fails', async () => {
        startBackgroundStreamMock.mockRejectedValueOnce(
            new Error('background unavailable')
        );
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');

        const result = await chat.sendMessage('hello', messageOptions());

        expect(result).toMatchObject({ status: 'failed' });
        expect(messageStore.get('assistant-msg-1')).toMatchObject({
            pending: false,
            error: 'background unavailable',
            data: expect.objectContaining({
                background_job_status: 'error',
                error: 'background unavailable',
            }),
        });
    });

    it('finalizes the assistant placeholder when before_send removes every message', async () => {
        hookApplyFiltersMock.mockImplementation(
            async (name: string, value: unknown) =>
                name === 'ai.chat.messages:filter:before_send'
                    ? { messages: [] }
                    : value
        );
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');

        const result = await chat.sendMessage('hello', messageOptions());

        expect(result).toMatchObject({
            status: 'failed',
            reason: 'empty_context',
            assistantMessageId: 'assistant-msg-1',
        });
        expect(chat.loading.value).toBe(false);
        expect(chat.tailAssistant.value).toBeNull();
        expect(chat.messages.value.every((message) => !message.pending)).toBe(
            true
        );
        expect(messageStore.get('assistant-msg-1')).toMatchObject({
            pending: false,
            error: 'empty_context',
            data: expect.objectContaining({
                generation_state: 'error',
                error: 'empty_context',
            }),
        });
    });

    it.each(['confirmed', 'pending', 'error'] as const)('keeps canonical state accurate after admission stop %s', async (outcome) => {
        const confirmed = outcome === 'confirmed';
        if (outcome === 'error') abortAdmissionMock.mockRejectedValueOnce(new Error('stop unavailable'));
        else abortAdmissionMock.mockResolvedValueOnce({ aborted: confirmed, pending: !confirmed });
        startBackgroundStreamMock.mockImplementationOnce(
            ({ signal }: { signal?: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    signal?.addEventListener(
                        'abort',
                        () => {
                            reject(
                                new DOMException(
                                    'The operation was aborted',
                                    'AbortError'
                                )
                            );
                        },
                        { once: true }
                    );
                })
        );
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');

        const sendPromise = chat.sendMessage('hello', messageOptions());

        await waitForCall(startBackgroundStreamMock);
        chat.abort();
        const result = await sendPromise;

        expect(result).toMatchObject({
            status: confirmed ? 'aborted' : 'detached',
            reason: confirmed ? 'aborted' : 'detached',
        });
        if (!confirmed) {
            const assistant = messageStore.get('assistant-msg-1');
            expect(assistant).toBeDefined();
            expect(assistant.pending).toBe(true);
            expect(assistant.error ?? null).toBeNull();
            expect(assistant.data).toMatchObject({ generation_mode: 'background', generation_state: 'streaming',
                background_admission_id: expect.any(String) });
            expect(assistant.data.generation_state).not.toBe('aborted');
            expect(assistant.data.background_job_status).not.toBe('aborted');
        }
        expect(messageStore.get('assistant-msg-1')).not.toMatchObject({
            data: expect.objectContaining({
                background_job_status: 'error',
            }),
        });
    });

    it('leaves uncertain background admission pending without offering a failed generation to retry', async () => {
        vi.resetModules();
        const { BackgroundAdmissionUncertainError } = await import('~/utils/chat/openrouterStream');
        startBackgroundStreamMock.mockImplementationOnce(async ({ admissionId, history }: any) => {
            throw new BackgroundAdmissionUncertainError(admissionId, history.workspaceId, new Error('lookup unavailable'));
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([], 'thread-1');
        const result = await chat.sendMessage('hello', messageOptions());
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'detached', reason: 'detached' });
        const assistant = messageStore.get('assistant-msg-1');
        expect(assistant).toBeDefined();
        expect(assistant.pending).toBe(true);
        expect(assistant.error ?? null).toBeNull();
        expect(assistant.data).toMatchObject({ generation_mode: 'background', generation_state: 'streaming',
            background_admission_id: expect.any(String) });
        expect(startBackgroundStreamMock).toHaveBeenCalledTimes(1);
        chat.dispose();
    });

    it('isolates foreground stream recovery snapshots by account', async () => {
        vi.resetModules();
        const { streamRecovery } = await import('~/utils/chat/useAi-internal/streamWriteCoalescer');
        const user1Storage = streamRecovery({ accountId: 'user-1', dbName: dbMock.name, messageId: 'iso', generationId: 'gen' });
        const user2Storage = streamRecovery({ accountId: 'user-2', dbName: dbMock.name, messageId: 'iso', generationId: 'gen' });
        user1Storage.save({ text: 'secret from user 1', reasoning: 'private reasoning', updatedAt: Date.now() });
        try {
            expect(user2Storage.read()).toBeUndefined();
            expect(user1Storage.read()?.text).toBe('secret from user 1');
        } finally {
            user1Storage.clear();
            user2Storage.clear();
        }
    });

    it.each(['settled', 'pending', 'failed', 'filtered', 'disposed'])(
        'shares the opening pending check only for the first pane sync (%s)', async scenario => {
            runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
            hookHasFilterMock.mockImplementation(name => scenario === 'filtered' && name === 'db.messages.byThread:filter:output');
            const { useChat } = await import('~/composables/chat/useAi');
            const check = Promise.withResolvers<boolean | undefined>();
            const scope = effectScope();
            const chat = scope.run(() => useChat([], 'thread-1', undefined, {
                historyAlreadyLoaded: true, openingPending: check.promise,
            }))!;
            try {
                const opening = chat.ensureHistorySynced();
                expect(messagesByThreadMock).not.toHaveBeenCalled();
                if (scenario === 'disposed') chat.dispose();
                if (scenario === 'failed') check.reject(new Error('read failed'));
                else check.resolve(scenario === 'pending' || scenario === 'disposed');
                await opening;
                if (scenario === 'disposed' || scenario === 'settled') {
                    expect(messagesByThreadMock).not.toHaveBeenCalled();
                } else {
                    expect(messagesByThreadMock).toHaveBeenCalledWith('thread-1');
                }
                if (scenario === 'settled') {
                    await chat.ensureHistorySynced();
                    expect(messagesByThreadMock).toHaveBeenCalledWith('thread-1');
                }
            } finally {
                chat.dispose();
                scope.stop();
            }
        });

    it('restores a matching foreground suffix and reasoning before interrupting the expired lease', async () => {
        vi.resetModules();
        const { streamRecovery } = await import('~/utils/chat/useAi-internal/streamWriteCoalescer');
        const storage = streamRecovery({ dbName: dbMock.name, messageId: 'partial', generationId: 'generation' });
        storage.save({ text: 'visible suffix', reasoning: 'longer reasoning', updatedAt: Date.now() });
        const row = { id: 'partial', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: 'visible', reasoning_text: 'longer', generation_id: 'generation', generation_heartbeat_at: 0 } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockResolvedValue([row]);
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: 'visible', pending: true }],
            'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            await chat.ensureHistorySynced();
            expect(messageStore.get(row.id)).toMatchObject({ pending: false, error: 'stream_interrupted',
                data: { content: 'visible suffix', reasoning_text: 'longer reasoning' } });
            expect(storage.read()).toBeUndefined();
        } finally { chat.dispose(); storage.clear(); }
    });

    it.each(['same', 'newer', 'tools-only'] as const)('shows the live %s attempt when reattaching before storage catches up', async attempt => {
        vi.resetModules();
        holdBackgroundCompletion = true;
        const saved = 'earlier partial';
        const live = attempt === 'same' ? saved + ' plus the last paragraph' : attempt === 'tools-only' ? saved : 'new';
        const reasoning = attempt === 'same' ? 'longer thought' : attempt === 'tools-only' ? 'old' : '';
        const tool = { id: 'stale-call', name: 'lookup', status: 'pending' as const, waitingOtherDevice: true };
        const expectedTools = attempt === 'same' ? [tool] : [];
        const row = { id: 'lagging', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: saved, reasoning_text: 'old', tool_calls: [tool], background_job_attempt: 1, background_job_id: 'running' } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockResolvedValue([row]);
        const createTracker = ensureBackgroundJobTrackerMock.getMockImplementation()!;
        const tracker = Object.assign(createTracker({ jobId: 'running', messageId: row.id, threadId: row.thread_id }), {
            lastAttempt: attempt === 'same' ? 1 : 2, lastContent: live, lastReasoning: reasoning, streaming: true,
        });
        ensureBackgroundJobTrackerMock.mockImplementationOnce(params => Object.assign(tracker, { userId: params.userId }));
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: saved, reasoning_text: 'old', data: row.data, pending: true }],
            row.thread_id, undefined, { historyAlreadyLoaded: true });
        const initial = chat.messages.value;
        try {
            await vi.waitFor(() => expect(tracker.subscribers.size).toBe(1));
            expect(chat.messages.value[0]).toMatchObject({ text: live, reasoning_text: reasoning, toolCalls: expectedTools });
            if (attempt === 'tools-only') expect(chat.messages.value).not.toBe(initial);
            tracker.subscribers.values().next().value.onUpdate({ content: live, delta: '',
                status: { status: 'streaming', attempt: tracker.lastAttempt } });
            expect(chat.messages.value[0]?.toolCalls).toEqual(expectedTools);
            const status = { trackingInterrupted: true, trackingInterruptedKind: 'missing' };
            tracker.subscribers.values().next().value.onTransportError({ status });
            tracker.resolveCompletion(status);
            expect(chat.messages.value[0]).toMatchObject({ text: live, reasoning_text: reasoning, error: 'stream_interrupted' });
        } finally { chat.dispose(); }
    });

    it('releases paused tracking controls and binds a new subscriber on reconnect', async () => {
        vi.resetModules();
        holdBackgroundCompletion = true;
        const row = { id: 'paused', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: 'partial', generation_id: 'gen', background_job_id: 'recheck' } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockResolvedValue([row]);
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: 'partial', pending: true }],
            'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            await vi.waitFor(() => expect(latestTracker?.subscribers.size).toBe(1));
            const initial = latestTracker;
            const status = { trackingInterrupted: true, trackingInterruptedKind: 'auth', error: 'Sign in again' };
            initial.subscribers.values().next().value.onTransportError({ status });
            initial.resolveCompletion(status);
            await vi.waitFor(() => expect(chat.loading.value).toBe(false));
            expect(chat.messages.value[0]).toMatchObject({ pending: false, text: 'partial', error: status.error });
            window.dispatchEvent(new Event('online'));
            await vi.waitFor(() => expect(latestTracker).not.toBe(initial));
            expect(latestTracker.subscribers.size).toBe(1);
            expect(chat.loading.value).toBe(true);
        } finally { chat.dispose(); }
    });

    it('recovers a lost admission acknowledgement after going online without resubmitting', async () => {
        vi.resetModules();
        holdBackgroundCompletion = true;
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const row = { id: 'lost', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: '', generation_id: 'generation', generation_mode: 'background', background_admission_id: 'accepted' } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockImplementation(async () => [messageStore.get(row.id)]);
        const transport = await import('~/utils/chat/background-job-transport');
        const lookup = vi.spyOn(transport, 'recoverBackgroundJob').mockResolvedValue({
            jobId: 'returned', status: 'streaming', historyVersion: 1, messageId: row.id, threadId: row.thread_id,
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: '', pending: true }],
            'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            await chat.ensureHistorySynced();
            expect(lookup).not.toHaveBeenCalled();
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            await vi.waitFor(() => expect(latestTracker?.jobId).toBe('returned'));
            expect(lookup).toHaveBeenCalledWith('accepted', 'local', { identity: {
                generationId: 'generation', threadId: 'thread-1', messageId: row.id } });
            expect(messageStore.get(row.id)).toMatchObject({ pending: true, data: { background_job_id: 'returned' } });
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        } finally { chat.dispose(); online.mockRestore(); lookup.mockRestore(); }
    });

    it('keeps an admission pending when the lookup returns a different message', async () => {
        vi.resetModules();
        vi.useFakeTimers();
        const row = { id: 'lost', role: 'assistant', thread_id: 'thread-1', pending: true,
            data: { content: '', generation_id: 'generation', generation_mode: 'background', background_admission_id: 'accepted' } };
        messageStore.set(row.id, row);
        messagesByThreadMock.mockImplementation(async () => [messageStore.get(row.id)]);
        const transport = await import('~/utils/chat/background-job-transport');
        const lookup = vi.spyOn(transport, 'recoverBackgroundJob').mockResolvedValue({
            jobId: 'unrelated', status: 'streaming', historyVersion: 1, messageId: 'other', threadId: row.thread_id,
        });
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat([{ id: row.id, role: 'assistant', content: '', pending: true }],
            'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            await chat.ensureHistorySynced();
            await vi.advanceTimersByTimeAsync(5_000);
            expect(lookup).toHaveBeenCalledTimes(3);
            expect(messageStore.get(row.id)).toEqual(row);
            expect(startBackgroundStreamMock).not.toHaveBeenCalled();
        } finally { chat.dispose(); lookup.mockRestore(); vi.useRealTimers(); }
    });

    it('reconciles a stale foreground pending row as interrupted on reload', async () => {
        const stale = {
            id: 'assistant-stale',
            role: 'assistant',
            thread_id: 'thread-1',
            content: 'partial',
            pending: true,
            error: null,
            index: 1,
            data: {
                content: 'partial',
                generation_lease_id: 'old-request',
                generation_heartbeat_at: 0,
            },
            created_at: 1,
            updated_at: 1,
            clock: 1,
        };
        messageStore.set(stale.id, stale);
        messagesByThreadMock.mockResolvedValue([stale]);
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat(
            [
                {
                    id: stale.id,
                    role: 'assistant',
                    content: 'partial',
                    pending: true,
                    data: stale.data,
                },
            ],
            'thread-1'
        );

        await chat.ensureHistorySynced();

        expect(messageStore.get(stale.id)).toMatchObject({
            pending: false,
            error: 'stream_interrupted',
            data: expect.objectContaining({ generation_state: 'interrupted' }),
        });
        expect(chat.messages.value[0]).toMatchObject({
            pending: false,
            error: 'stream_interrupted',
        });
    });

    it('reconciles a long seeded history without searching the view for every saved reply', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const rows = Array.from({ length: 500 }, (_, index) => ({
            id: 'm-' + index, thread_id: 'thread-1', index,
            role: index % 2 ? 'assistant' as const : 'user' as const,
            data: { content: 'saved-' + index }, pending: false,
        }));
        messagesByThreadMock.mockResolvedValue(rows);
        const chat = useChat(rows.map(row => ({ ...row, content: 'seed', pending: row.index === 499 })),
            'thread-1', undefined, { historyAlreadyLoaded: true });
        try {
            let reads = 0;
            const first = chat.messages.value[0]!;
            const id = first.id;
            Object.defineProperty(first, 'id', { configurable: true, get() { reads++; return id; } });
            await chat.ensureHistorySynced();
            expect(chat.messages.value.at(-1)).toMatchObject({ text: 'saved-499', pending: false });
            expect(chat.rawMessages.value.at(-1)).toMatchObject({ content: 'saved-499', pending: false });
            expect(chat.messages.value[1]?.text).toBe('seed');
            expect(reads).toBeLessThan(10);
        } finally { chat.dispose(); }
    });

    it('reconciles a stale foreground row even when history was already loaded', async () => {
        const stale = {
            id: 'assistant-seeded',
            role: 'assistant',
            thread_id: 'thread-1',
            content: 'partial',
            pending: true,
            error: null,
            index: 1,
            data: {
                content: 'partial',
                generation_lease_id: 'old-request',
                generation_heartbeat_at: 0,
            },
            created_at: 1,
            updated_at: 1,
            clock: 1,
        };
        messageStore.set(stale.id, stale);
        messagesByThreadMock.mockResolvedValue([stale]);
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const chat = useChat(
            [
                {
                    id: stale.id,
                    role: 'assistant',
                    content: 'partial',
                    pending: true,
                    data: stale.data,
                },
            ],
            'thread-1',
            undefined,
            { historyAlreadyLoaded: true }
        );

        await chat.ensureHistorySynced();

        expect(messageStore.get(stale.id)).toMatchObject({
            pending: false,
            error: 'stream_interrupted',
            data: expect.objectContaining({ generation_state: 'interrupted' }),
        });
        expect(chat.messages.value[0]).toMatchObject({
            pending: false,
            error: 'stream_interrupted',
        });
    });

    for (const completesLater of [false, true]) it(`recovers a seeded admission when durable completion arrives ${completesLater ? 'after' : 'before'} attach`, async () => {
        vi.useFakeTimers();
        let chat: ReturnType<typeof import('~/composables/chat/useAi').useChat> | undefined;
        try {
            vi.setSystemTime(100_000);
            const pending = { id: 'assistant-admission', role: 'assistant', thread_id: 'thread-1',
                pending: true, error: null, index: 1, created_at: 1, updated_at: 1, clock: 1,
                data: { content: '', generation_mode: 'background', background_admission_id: 'admission',
                    generation_lease_id: 'other-tab', generation_heartbeat_at: Date.now() } };
            const completed = { ...pending, pending: false, data: { ...pending.data, content: 'Durable completed reply', generation_state: 'complete' } };
            messageStore.set(pending.id, completesLater ? pending : completed);
            messagesByThreadMock.mockImplementation(async () => [messageStore.get(pending.id)]);
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            chat = useChat([{ id: pending.id, role: 'assistant', content: '', pending: true }],
                'thread-1', undefined, { historyAlreadyLoaded: true });
            await chat.ensureHistorySynced();
            if (completesLater) {
                messageStore.set(pending.id, completed);
                await vi.advanceTimersByTimeAsync(1_000);
            }
            expect(chat.messages.value[0]).toMatchObject({ text: 'Durable completed reply', pending: false });
            expect(chat.rawMessages.value[0]).toMatchObject({ content: 'Durable completed reply', pending: false });
            expect(messageStore.get(pending.id)).toEqual(completed);
        } finally { chat?.dispose(); vi.useRealTimers(); }
    });

    it('keeps a quiet foreground generation alive when another tab reconciles history', async () => {
        vi.useFakeTimers();
        let previousOwner: ReturnType<typeof import('~/composables/chat/useAi').useChat> | undefined;
        let owner: ReturnType<typeof import('~/composables/chat/useAi').useChat> | undefined;
        let viewer: typeof owner;
        let send: Promise<unknown> | undefined;
        let finish!: () => void;
        let releaseIncoming: (() => void) | undefined;
        try {
            vi.setSystemTime(100_000);
            runtimeConfigRef.value.public.backgroundStreaming.enabled = false;
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            // The fixture reuses the assistant row ID, as retrying a turn can.
            // Its old terminal snapshot remains queued when a new generation
            // starts; generation identity must protect the live request.
            previousOwner = useChat([], 'thread-1');
            terminalPersistFailure.value = true;
            await expect(previousOwner.sendMessage('previous generation', { model: 'test-model' }))
                .resolves.toMatchObject({ status: 'failed' });
            const previousGeneration = messageStore.get('assistant-msg-1').data.generation_id;
            terminalPersistFailure.value = false;
            runForegroundStreamLoopMock.mockImplementationOnce(({ tailAssistant }: any) => {
                tailAssistant.value = { id: 'assistant-msg-1', role: 'assistant', text: '', pending: true };
                return new Promise<void>((resolve) => { finish = resolve; });
            });
            owner = useChat([], 'thread-1');
            send = owner.sendMessage('quiet model', { model: 'test-model' });
            await vi.waitFor(() => expect(runForegroundStreamLoopMock).toHaveBeenCalledTimes(2));
            const pending = messageStore.get('assistant-msg-1');
            expect(pending.data.generation_id).not.toBe(previousGeneration);
            messagesByThreadMock.mockResolvedValue([pending]);
            viewer = useChat([{ id: pending.id, role: 'assistant', content: '', pending: true }],
                'thread-1', undefined, { historyAlreadyLoaded: true });
            await viewer.ensureHistorySynced();

            await vi.advanceTimersByTimeAsync(35_000);
            expect(messageStore.get(pending.id).pending).toBe(true);
            expect(messageStore.get(pending.id).error ?? null).toBeNull();
            expect(viewer.messages.value[0]).toMatchObject({ pending: true });
            expect(runForegroundStreamLoopMock).toHaveBeenCalledTimes(2);

            // An admitted request survives view disposal, then releases its
            // heartbeat once it settles without reviving the durable row.
            hookApplyFiltersMock.mockImplementation(async (name, value) =>
                name === 'ui.chat.message:filter:incoming'
                    ? new Promise((resolve) => { releaseIncoming = () => resolve(value); })
                    : value);
            owner.dispose();
            finish();
            await vi.waitFor(() => expect(releaseIncoming).toBeTypeOf('function'));
            const streamEnded = structuredClone(messageStore.get(pending.id));
            await vi.advanceTimersByTimeAsync(10_000);
            expect(messageStore.get(pending.id)).toEqual(streamEnded);
            releaseIncoming!();
            await send;
            const settled = structuredClone(messageStore.get(pending.id));
            expect(settled.pending).toBe(false);
            await vi.advanceTimersByTimeAsync(35_000);
            expect(messageStore.get(pending.id)).toEqual(settled);
        } finally {
            finish?.();
            releaseIncoming?.();
            await send;
            owner?.dispose();
            previousOwner?.dispose();
            viewer?.dispose();
            vi.useRealTimers();
        }
    });

    it('keeps watching a foreground lease renewed by another tab until that tab stops', async () => {
        vi.useFakeTimers();
        let chat: ReturnType<typeof import('~/composables/chat/useAi').useChat> | undefined;
        try {
            vi.setSystemTime(100_000);
            const row = {
                id: 'assistant-other-tab', role: 'assistant', thread_id: 'thread-1',
                pending: true, error: null, index: 1, created_at: 1, updated_at: 1, clock: 1,
                data: { content: 'partial', generation_id: 'generation-other-tab',
                    generation_lease_id: 'other-tab', generation_heartbeat_at: Date.now() },
            };
            messageStore.set(row.id, row);
            messagesByThreadMock.mockResolvedValue([row]);
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            chat = useChat([{ id: row.id, role: 'assistant', content: 'partial', pending: true }],
                'thread-1', undefined, { historyAlreadyLoaded: true });
            await chat.ensureHistorySynced();

            await vi.advanceTimersByTimeAsync(20_000);
            messageStore.set(row.id, { ...row, data: { ...row.data, generation_heartbeat_at: Date.now() } });
            await vi.advanceTimersByTimeAsync(10_000);
            expect(messageStore.get(row.id).pending).toBe(true);

            // The first tab closes here. Recovery must check the renewed lease
            // again without navigation or a second explicit history load.
            await vi.advanceTimersByTimeAsync(20_000);
            expect(messageStore.get(row.id)).toMatchObject({
                pending: false, error: 'stream_interrupted',
                data: { content: 'partial', generation_state: 'interrupted' },
            });
            expect(chat.messages.value[0]).toMatchObject({ pending: false, error: 'stream_interrupted' });
        } finally {
            chat?.dispose();
            vi.useRealTimers();
        }
    });

    it('ignores a recovery projection that resolves after view disposal', async () => {
        vi.useFakeTimers();
        let chat: ReturnType<typeof import('~/composables/chat/useAi').useChat> | undefined;
        let release: ((row: unknown) => void) | undefined;
        const get = vi.spyOn(dbMock.messages, 'get');
        try {
            vi.setSystemTime(100_000);
            const row = {
                id: 'assistant-disposed', role: 'assistant', thread_id: 'thread-1',
                pending: true, error: null, index: 1, created_at: 1, updated_at: 1, clock: 1,
                data: { content: 'partial', generation_lease_id: 'other-tab', generation_heartbeat_at: Date.now() },
            };
            messageStore.set(row.id, row);
            messagesByThreadMock.mockResolvedValue([row]);
            vi.resetModules();
            const { useChat } = await import('~/composables/chat/useAi');
            chat = useChat([{ id: row.id, role: 'assistant', content: 'partial', pending: true }],
                'thread-1', undefined, { historyAlreadyLoaded: true });
            await chat.ensureHistorySynced();
            get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
            await vi.advanceTimersByTimeAsync(30_000);
            expect(release).toBeTypeOf('function');
            chat.dispose();
            const previousView = chat.messages.value.map((message) => ({ ...message }));
            const terminal = { ...row, pending: false, error: 'stopped' };
            messageStore.set(row.id, terminal);
            release!(terminal);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(chat.messages.value).toEqual(previousView);
            expect(messageStore.get(row.id)).toEqual(terminal);
        } finally {
            release?.(undefined);
            chat?.dispose();
            get.mockRestore();
            vi.useRealTimers();
        }
    });

    it('disposes hook listeners when its Vue scope stops during background tracking', async () => {
        vi.resetModules();
        const { useChat } = await import('~/composables/chat/useAi');
        const scope = effectScope();
        const chat = scope.run(() => useChat([], 'thread-1'));

        expect(chat).toBeDefined();
        chat!.backgroundJobMode.value = 'background';
        chat!.backgroundJobId.value = 'job-1';

        scope.stop();
        await nextTick();

        expect(hookDisposeMock).toHaveBeenCalledTimes(1);
    });
});
