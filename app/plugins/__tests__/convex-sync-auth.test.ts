import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive, ref } from 'vue';
import type { SyncScope, SyncState } from '~~/shared/sync/types';

type SessionRecord = {
    cloudAccess?: { enabled: boolean; expiresAt: number };
    session: null | {
        user?: { id: string };
        authenticated?: boolean;
        workspace?: { id: string };
    };
};

type MockProvider = {
    id: string;
    mode: 'gateway' | 'direct';
    auth?: { providerId: string; template?: string };
    capabilities?: { historyIncarnation: 'v1' };
    subscribe: ReturnType<typeof vi.fn>;
    pull: ReturnType<typeof vi.fn>;
    push: ReturnType<typeof vi.fn>;
    updateCursor: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
};

type OutboxInstance = {
    scope: SyncScope;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    flush: ReturnType<typeof vi.fn>;
    retryFailed: ReturnType<typeof vi.fn>;
    quarantineCorruptOps: ReturnType<typeof vi.fn>;
    exportQuarantined: ReturnType<typeof vi.fn>;
};

type SubscriptionInstance = {
    scope: SyncScope;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
};

type GcInstance = {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
};

function createProvider(id = 'convex', mode: 'gateway' | 'direct' = 'gateway'): MockProvider {
    return {
        id,
        mode,
        // Qualified transport double, not the shipped Convex backend.
        capabilities: { historyIncarnation: 'v1' },
        auth: mode === 'direct'
            ? {
                providerId: id,
                template: 'convex',
            }
            : undefined,
        subscribe: vi.fn(async () => () => undefined),
        pull: vi.fn(async () => ({ changes: [], nextCursor: 0, hasMore: false })),
        push: vi.fn(async () => ({ results: [], serverVersion: 0 })),
        updateCursor: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
    };
}

const sessionState = ref<SessionRecord>({ session: null });

const routeState = reactive({
    value: { path: '/chat' },
});

const watcherStops: Array<() => void> = [];
const nuxtAppMock = { runWithContext: (fn: () => unknown) => fn(), provide: vi.fn(), vueApp: { onUnmount: (cleanup: () => void) => { watcherStops.push(cleanup); } } };

const pluginControl = vi.hoisted(() => {
    let release: () => void = () => undefined;
    let gate: Promise<void> = Promise.resolve();
    const runtime = {
        ssrAuthEnabled: true,
        sync: { enabled: true, provider: 'convex' },
        admin: { basePath: '/admin' },
    };
    return {
        runtime,
        blockStart() {
            gate = new Promise<void>((resolve) => {
                release = resolve;
            });
        },
        releaseStart() {
            release();
        },
        waitStart() {
            return gate;
        },
        reset() {
            gate = Promise.resolve();
            runtime.ssrAuthEnabled = true;
            runtime.sync = { enabled: true, provider: 'convex' };
        },
    };
});

const providerRegistryState: { active: MockProvider | null } = {
    active: createProvider('convex'),
};

const providerRegistryMock = {
    registerSyncProvider: vi.fn((provider: MockProvider) => {
        providerRegistryState.active = provider;
    }),
    getActiveSyncProvider: vi.fn(() => providerRegistryState.active),
    setActiveSyncProvider: vi.fn(),
};

const createGatewaySyncProvider = vi.fn(({ id }: { id: string }) => createProvider(id));

const hookBridgeMock = {
    start: vi.fn(),
    stop: vi.fn(),
};

const outboxInstances: OutboxInstance[] = [];
const subscriptionInstances: SubscriptionInstance[] = [];
const gcInstances: GcInstance[] = [];

const setActiveWorkspaceDb = vi.fn();
const workspaceDatabases = new Map<string, {
    name: string;
    syncHistoryAtOpen?: string | null;
    sync_state: { get: (id: string) => Promise<SyncState | undefined>; put: (row: SyncState) => Promise<string> };
    transaction: (_mode: string, _tables: string[], work: () => Promise<void>) => Promise<void>;
}>();
const createWorkspaceDb = vi.fn((workspaceId: string) => {
    let db = workspaceDatabases.get(workspaceId);
    if (!db) {
        const rows = new Map<string, SyncState>();
        db = {
            name: `or3-db-${workspaceId}`,
            sync_state: {
                get: async id => rows.get(id),
                put: async row => { rows.set(row.id, row); return row.id; },
            },
            transaction: async (_mode, _tables, work) => work(),
        };
        workspaceDatabases.set(workspaceId, db);
    }
    return db;
});
const authTokenBrokerMock = {
    getProviderToken: vi.fn(async (): Promise<string | null> => 'token'),
};

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: sessionState, refresh: async () => sessionState.value }),
    getCachedSessionContext: () => sessionState.value.session,
}));

vi.mock('~/composables/auth/useAuthTokenBroker.client', () => ({
    useAuthTokenBroker: () => authTokenBrokerMock,
}));

vi.mock('~/core/sync/providers/gateway-sync-provider', () => ({
    createGatewaySyncProvider,
}));

vi.mock('~/core/sync/sync-provider-registry', () => providerRegistryMock);

vi.mock('~/core/sync/hook-bridge', () => ({
    SYNCED_TABLES: ['threads', 'messages', 'projects', 'posts', 'kv', 'file_meta', 'notifications'],
    getHookBridge: () => hookBridgeMock,
    cleanupHookBridge: vi.fn(),
}));

vi.mock('~/core/sync/outbox-manager', () => ({
    OutboxManager: vi.fn(function (_db: unknown, _provider: unknown, scope: SyncScope) {
        const instance: OutboxInstance = {
            scope,
            start: vi.fn(),
            stop: vi.fn(),
            flush: vi.fn(async () => true),
            retryFailed: vi.fn(async () => undefined),
            exportQuarantined: vi.fn(async () => 'export'),
            quarantineCorruptOps: vi.fn(async () => ({ quarantined: 0, repaired: 0 })),
        };
        outboxInstances.push(instance);
        return instance;
    }),
}));

vi.mock('~/core/sync/subscription-manager', async importOriginal => ({
    ...(await importOriginal<typeof import('~/core/sync/subscription-manager')>()),
    createSubscriptionManager: vi.fn((_db: unknown, _provider: unknown, scope: SyncScope) => {
        const instance: SubscriptionInstance = {
            scope,
            start: vi.fn(async () => pluginControl.waitStart()),
            stop: vi.fn(async () => undefined),
        };
        subscriptionInstances.push(instance);
        return instance;
    }),
    cleanupSubscriptionManager: vi.fn(),
}));

vi.mock('~/core/sync/gc-manager', () => ({
    GcManager: vi.fn(function () {
        const instance: GcInstance = {
            start: vi.fn(),
            stop: vi.fn(),
        };
        gcInstances.push(instance);
        return instance;
    }),
}));

vi.mock('~/core/sync/cursor-manager', () => ({
    cleanupCursorManager: vi.fn(),
}));

const subscribeActiveWorkspaceDb = vi.fn<typeof import('~/db/client').subscribeActiveWorkspaceDb>(() => vi.fn());
vi.mock('~/db/client', () => ({
    subscribeActiveWorkspaceDb,
    getActiveWorkspaceId: () => sessionState.value.session?.workspace?.id ?? null,
    createWorkspaceDb,
    setActiveWorkspaceDb,
}));

const confirmDeparture = vi.fn<() => Promise<boolean>>();
vi.mock('~/composables/workspace/shouldClearWorkspaceForNullSession', () => ({
    shouldClearWorkspaceForNullSession: confirmDeparture,
}));
vi.mock('~/utils/chat/useAi-internal/backgroundJobs', () => ({
    abortBackgroundClientToolDispatchesForWorkspace: vi.fn(),
}));
vi.mock('~/utils/logout-cleanup', () => ({
    logoutCleanup: vi.fn(), clearDevicePluginSecrets: vi.fn(), cleanupConfirmedLogout: vi.fn(),
}));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({ stopWorkspacePluginsAndAwait: vi.fn() }));
vi.mock('~/core/auth/useUserApiKey', () => ({ clearPersistedUserApiKey: vi.fn() }));
vi.mock('~/utils/workspace-db-logout', () => ({ rememberWorkspaceCacheAccount: vi.fn(), resumePendingWorkspaceLogout: vi.fn() }));

vi.mock('vue', async () => {
    const actual = await vi.importActual<typeof import('vue')>('vue');
    return {
        ...actual,
        watch: (...args: Parameters<typeof actual.watch>) => {
            const stop = actual.watch(...args);
            watcherStops.push(stop);
            return stop;
        },
    };
});

vi.mock('#app', () => ({
    defineNuxtPlugin: (plugin: () => unknown) => plugin(),
    useRuntimeConfig: () => ({
        public: pluginControl.runtime,
    }),
    useNuxtApp: () => nuxtAppMock,
    useRouter: () => ({
        currentRoute: routeState,
        afterEach: vi.fn(() => () => undefined),
    }),
}));

type NuxtTestGlobals = typeof globalThis & {
    defineNuxtPlugin?: (plugin: () => unknown) => unknown;
    useRuntimeConfig?: () => {
        public: {
            ssrAuthEnabled: boolean;
            sync: { enabled: boolean; provider: string };
            admin: { basePath: string };
        };
    };
    useNuxtApp?: () => { provide: ReturnType<typeof vi.fn> };
    useRouter?: () => {
        currentRoute: typeof routeState;
        afterEach: ReturnType<typeof vi.fn>;
    };
};

/**
 * Runs the plugin, then waits for the engine setup it starts without holding
 * up mount, the way awaiting the plugin used to.
 */
async function startSyncPlugin(): Promise<void> {
    await (await import('~/plugins/convex-sync.client')).default;
    await import('~/core/sync/client-sync-engine');
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
}

async function flushPluginAsyncWork(): Promise<void> {
    await nextTick();
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
}

describe('sync engine plugin', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();

        pluginControl.reset();
        nuxtAppMock.provide.mockClear();
        outboxInstances.length = 0;
        subscriptionInstances.length = 0;
        gcInstances.length = 0;

        sessionState.value = {
            session: {
                authenticated: true,
                workspace: { id: 'ws-1' },
            },
        };
        routeState.value = { path: '/chat' };

        providerRegistryState.active = createProvider('convex');

        providerRegistryMock.registerSyncProvider.mockClear();
        providerRegistryMock.getActiveSyncProvider.mockClear();
        providerRegistryMock.setActiveSyncProvider.mockClear();
        createGatewaySyncProvider.mockClear();

        hookBridgeMock.start.mockClear();
        hookBridgeMock.stop.mockClear();

        setActiveWorkspaceDb.mockClear();
        createWorkspaceDb.mockClear();
        workspaceDatabases.clear();
        authTokenBrokerMock.getProviderToken.mockClear();

        const globals = globalThis as NuxtTestGlobals;
        globals.defineNuxtPlugin = (plugin) => plugin();
        globals.useRuntimeConfig = () => ({
            public: pluginControl.runtime,
        });
        globals.useNuxtApp = () => nuxtAppMock;
        globals.useRouter = () => ({
            currentRoute: routeState,
            afterEach: vi.fn(() => () => undefined),
        });
    });

    afterEach(async () => {
        for (const stop of watcherStops.splice(0)) stop();
        pluginControl.releaseStart();
        const engine = nuxtAppMock.provide.mock.calls.find(([key]) => key === 'syncEngine')?.[1] as
            { stop: () => Promise<void> } | undefined;
        await engine?.stop();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('keeps local uploads running while incoming sync waits for another window, and cancels ownership on sign-out', async () => {
        let signal: AbortSignal | undefined;
        const request = vi.fn((_name: string, options: { signal: AbortSignal; ifAvailable?: boolean }, callback: (lock: null) => Promise<void>) => {
            if (options.ifAvailable) return callback(null);
            return new Promise<void>((_resolve, reject) => {
                signal = options.signal;
                signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
            });
        });
        vi.stubGlobal('navigator', { locks: { request }, onLine: true });
        await startSyncPlugin();
        await flushPluginAsyncWork();

        expect(subscriptionInstances[0]?.start).not.toHaveBeenCalled();
        expect(outboxInstances[0]?.start).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledTimes(2);
        sessionState.value = { session: { authenticated: false, workspace: { id: 'ws-1' } } };
        await nextTick();
        await flushPluginAsyncWork();
        expect(signal?.aborted).toBe(true);
        expect(subscriptionInstances[0]?.start).not.toHaveBeenCalled();
    });

    it('binds each workspace once across DB bootstrap and sync, then releases the binding on unmount', async () => {
        const unmount: Array<() => void> = [];
        const register = vi.spyOn(nuxtAppMock.vueApp, 'onUnmount').mockImplementation(callback => unmount.push(callback));
        try {
            await (await import('~/plugins/00-workspace-db.client')).default;
            await startSyncPlugin();
            await flushPluginAsyncWork();
            sessionState.value.session!.workspace = { id: 'ws-2' };
            await flushPluginAsyncWork();
            expect(setActiveWorkspaceDb.mock.calls).toEqual([['ws-1'], ['ws-2']]);
            expect(subscriptionInstances.map(instance => instance.scope.workspaceId)).toEqual(['ws-1', 'ws-2']);
            for (const dispose of unmount.splice(0)) dispose();
            sessionState.value.session!.workspace = { id: 'ws-3' };
            await flushPluginAsyncWork();
            expect(setActiveWorkspaceDb).toHaveBeenCalledTimes(2);
            expect(subscriptionInstances).toHaveLength(2);
        } finally {
            for (const dispose of unmount) dispose();
            register.mockRestore();
        }
    });

    it('keeps capture during a transient null session and tears down only on database departure', async () => {
        const { cleanupHookBridge } = await import('~/core/sync/hook-bridge');
        vi.mocked(cleanupHookBridge).mockClear();
        confirmDeparture.mockResolvedValueOnce(false);
        await (await import('~/plugins/00-workspace-db.client')).default;
        const listener = subscribeActiveWorkspaceDb.mock.calls.at(-1)![0];
        sessionState.value.session!.workspace = undefined;
        await flushPluginAsyncWork();
        expect(setActiveWorkspaceDb.mock.calls).toEqual([['ws-1']]);
        expect(cleanupHookBridge).not.toHaveBeenCalled();
        listener({ oldWorkspaceId: 'ws-1', newWorkspaceId: 'ws-1', generation: 2 });
        expect(cleanupHookBridge).not.toHaveBeenCalled();
        listener({ oldWorkspaceId: 'ws-1', newWorkspaceId: null, generation: 3 });
        expect(cleanupHookBridge).toHaveBeenCalledExactlyOnceWith('or3-db-ws-1');
    });

    it('keeps Free Local capture configured while other consumers read the same workspace', async () => {
        sessionState.value.cloudAccess = { enabled: false, expiresAt: 0 };
        await (await import('~/plugins/00-workspace-db.client')).default;
        await startSyncPlugin();
        await flushPluginAsyncWork();
        expect(hookBridgeMock.start).toHaveBeenLastCalledWith({ coalesceUnsent: true });
        hookBridgeMock.start.mockClear();
        const { useWorkspaceManager } = await import('~/composables/workspace/useWorkspaceManager');
        expect(useWorkspaceManager().activeWorkspaceId.value).toBe('ws-1');
        expect(hookBridgeMock.start).not.toHaveBeenCalled();
        expect(setActiveWorkspaceDb).toHaveBeenCalledOnce();
        expect(subscriptionInstances).toHaveLength(0);
    });

    it.each(['unmount', 'replacement'])('discards a late null-workspace check after %s', async transition => {
        let finish!: (confirmed: boolean) => void;
        confirmDeparture.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const { useWorkspaceManager } = await import('~/composables/workspace/useWorkspaceManager');
        const stop = useWorkspaceManager().bindWorkspaceDb();
        sessionState.value.session!.workspace = undefined;
        await nextTick();
        if (transition === 'unmount') stop();
        else sessionState.value.session!.workspace = { id: 'ws-2' };
        finish(true);
        await flushPluginAsyncWork();
        expect(setActiveWorkspaceDb.mock.calls).toEqual(transition === 'unmount' ? [['ws-1']] : [['ws-1'], ['ws-2']]);
    });

    it.each(['mounted', 'disposed'])('recovers an interrupted engine download only while %s', async lifecycle => {
        const setupSyncEngine = vi.fn(async () => {});
        const interrupted = vi.fn(() => { throw new TypeError('Network interrupted'); });
        vi.doMock('~/core/sync/client-sync-engine', interrupted);
        try {
            await (await import('~/plugins/convex-sync.client')).default;
            await vi.dynamicImportSettled();
            expect(interrupted).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(1);
            if (lifecycle === 'disposed') for (const stop of watcherStops.splice(0)) stop();
            vi.doMock('~/core/sync/client-sync-engine', () => ({ setupSyncEngine }));
            await vi.advanceTimersByTimeAsync(500);
            await vi.dynamicImportSettled();
            expect(setupSyncEngine).toHaveBeenCalledTimes(lifecycle === 'mounted' ? 1 : 0);
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.doUnmock('~/core/sync/client-sync-engine'); }
    });

    it('retries an interrupted initial history read without waiting for another session event', async () => {
        const db = createWorkspaceDb('ws-1');
        const attempt = vi.spyOn(db.sync_state, 'get').mockRejectedValueOnce(
            new DOMException('Connection to indexed database server lost', 'UnknownError'));
        await startSyncPlugin();
        await nextTick();
        await vi.advanceTimersByTimeAsync(499);
        expect(attempt).toHaveBeenCalled();
        expect(subscriptionInstances).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(subscriptionInstances).toHaveLength(1);
        expect(outboxInstances[0]?.start).toHaveBeenCalledOnce();
    });

    it('does not return an in-flight support export to the next account in the same workspace', async () => {
        sessionState.value = { session: { authenticated: true, user: { id: 'a' }, workspace: { id: 'ws-1' } } };
        await startSyncPlugin();
        await flushPluginAsyncWork();
        const control = nuxtAppMock.provide.mock.calls.find(([key]) => key === 'syncEngine')![1] as
            { exportQuarantined(): Promise<string | null> };
        await expect(control.exportQuarantined()).resolves.toBe('export');
        let finish!: (value: string) => void;
        outboxInstances[0]!.exportQuarantined.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
        const pending = control.exportQuarantined();
        sessionState.value = { session: { authenticated: true, user: { id: 'b' }, workspace: { id: 'ws-1' } } };
        const stale = control.exportQuarantined();
        finish('private evidence');
        await expect(pending).resolves.toBeNull();
        await expect(stale).resolves.toBeNull();
        expect(outboxInstances[0]!.exportQuarantined).toHaveBeenCalledTimes(2);
    });

    it('starts sync engine when provider and workspace are available', async () => {
        await startSyncPlugin();
        await flushPluginAsyncWork();

        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.start).toHaveBeenCalledTimes(1);
        expect(subscriptionInstances).toHaveLength(1);
        expect(subscriptionInstances[0]?.start).toHaveBeenCalledTimes(1);
        expect(gcInstances).toHaveLength(1);
        expect(gcInstances[0]?.start).toHaveBeenCalledTimes(1);
    });

    it('does not start sync engine when user is unauthenticated', async () => {
        sessionState.value = {
            session: {
                authenticated: false,
                workspace: { id: 'ws-1' },
            },
        };

        await startSyncPlugin();
        await flushPluginAsyncWork();

        expect(outboxInstances).toHaveLength(0);
        expect(subscriptionInstances).toHaveLength(0);
        expect(gcInstances).toHaveLength(0);
    });

    it('retries start when provider is temporarily unavailable and recovers', async () => {
        sessionState.value = {
            session: {
                authenticated: false,
                workspace: { id: 'ws-1' },
            },
        };

        await startSyncPlugin();

        providerRegistryState.active = null;
        sessionState.value = {
            session: {
                authenticated: true,
                workspace: { id: 'ws-1' },
            },
        };

        await nextTick();

        expect(outboxInstances).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(499);
        expect(outboxInstances).toHaveLength(0);

        providerRegistryState.active = createProvider('convex');
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.start).toHaveBeenCalledTimes(1);
    });

    it('defers direct-provider startup until auth token is available', async () => {
        providerRegistryState.active = createProvider('convex', 'direct');
        authTokenBrokerMock.getProviderToken
            .mockResolvedValueOnce(null)
            .mockResolvedValue('token');

        await startSyncPlugin();
        await Promise.resolve();

        expect(outboxInstances).toHaveLength(0);
        expect(authTokenBrokerMock.getProviderToken).toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(499);
        expect(outboxInstances).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.start).toHaveBeenCalledTimes(1);
    });

    it('cancels pending auth retry when session becomes unauthenticated', async () => {
        sessionState.value = {
            session: {
                authenticated: false,
                workspace: { id: 'ws-1' },
            },
        };

        await startSyncPlugin();

        providerRegistryState.active = null;
        sessionState.value = {
            session: {
                authenticated: true,
                workspace: { id: 'ws-1' },
            },
        };
        await nextTick();

        sessionState.value = {
            session: {
                authenticated: false,
                workspace: { id: 'ws-1' },
            },
        };
        await nextTick();

        providerRegistryState.active = createProvider('convex');
        await vi.advanceTimersByTimeAsync(6000);

        expect(outboxInstances).toHaveLength(0);
    });

    it('stops current engine and starts a new one when workspace changes', async () => {
        await startSyncPlugin();
        await flushPluginAsyncWork();

        const firstProvider = providerRegistryState.active;
        sessionState.value.session!.workspace = { id: 'ws-2' };
        await nextTick();
        await flushPluginAsyncWork();

        expect(outboxInstances).toHaveLength(2);
        expect(outboxInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(subscriptionInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(gcInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(firstProvider?.dispose).toHaveBeenCalledTimes(1);
        expect(outboxInstances[1]?.start).toHaveBeenCalledTimes(1);
    });

    it('stops sync without clobbering active workspace DB on admin route transitions', async () => {
        await startSyncPlugin();
        await flushPluginAsyncWork();

        routeState.value = { path: '/admin/extensions' };
        await nextTick();
        await flushPluginAsyncWork();

        expect(setActiveWorkspaceDb).not.toHaveBeenCalled();
        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(subscriptionInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(gcInstances[0]?.stop).toHaveBeenCalledTimes(1);
    });

    it('starts OutboxManager only after subscription bootstrap resolves', async () => {
        pluginControl.blockStart();
        await startSyncPlugin();
        await vi.waitFor(() => expect(subscriptionInstances).toHaveLength(1));

        expect(subscriptionInstances[0]?.start).toHaveBeenCalledTimes(1);
        expect(outboxInstances).toHaveLength(0);

        pluginControl.releaseStart();
        await flushPluginAsyncWork();

        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.start).toHaveBeenCalledTimes(1);
    });

    it('starts a qualified non-SSR direct provider without registering gateway', async () => {
        pluginControl.runtime.ssrAuthEnabled = false;
        providerRegistryState.active = createProvider('convex', 'direct');

        await startSyncPlugin();
        await flushPluginAsyncWork();

        expect(createGatewaySyncProvider).not.toHaveBeenCalled();
        expect(setActiveWorkspaceDb.mock.calls).toEqual([['ws-1']]);
        expect(outboxInstances).toHaveLength(1);
        expect(subscriptionInstances).toHaveLength(1);
    });

    it('explicitly refuses an unqualified direct provider before starting transport', async () => {
        pluginControl.runtime.ssrAuthEnabled = false;
        const provider = createProvider('convex', 'direct');
        delete provider.capabilities;
        providerRegistryState.active = provider;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await startSyncPlugin();
            await flushPluginAsyncWork();
            const engine = nuxtAppMock.provide.mock.calls.find(([key]) => key === 'syncEngine')?.[1] as
                { start(workspaceId: string): Promise<void>; isRunning(): boolean };
            await expect(engine.start('ws-1')).rejects.toThrow('Selected sync mode requires separate history incarnation qualification');
            expect(engine.isRunning()).toBe(false);
            expect(outboxInstances).toHaveLength(0);
            expect(subscriptionInstances).toHaveLength(0);
            expect(provider.push).not.toHaveBeenCalled();
            expect(createGatewaySyncProvider).not.toHaveBeenCalled();
        } finally { error.mockRestore(); }
    });

    it('does not start when SSR is off and no direct provider is registered', async () => {
        pluginControl.runtime.ssrAuthEnabled = false;
        providerRegistryState.active = null;

        await startSyncPlugin();
        await flushPluginAsyncWork();

        expect(outboxInstances).toHaveLength(0);
        expect(createGatewaySyncProvider).not.toHaveBeenCalled();
    });
    it('cancels superseded starts and runs only the latest workspace after an A/B/C race', async () => {
        pluginControl.blockStart();
        await startSyncPlugin();
        await Promise.resolve();
        sessionState.value.session!.workspace = { id: 'ws-2' };
        await nextTick();
        sessionState.value.session!.workspace = { id: 'ws-3' };
        await nextTick();
        pluginControl.releaseStart();
        await flushPluginAsyncWork();
        expect(outboxInstances).toHaveLength(1);
        expect(outboxInstances[0]?.scope.workspaceId).toBe('ws-3');
        expect(outboxInstances[0]?.start).toHaveBeenCalledOnce();
        for (const subscription of subscriptionInstances) {
            expect(subscription.start).toHaveBeenCalledOnce();
            if (subscription.scope.workspaceId === 'ws-3') {
                expect(subscription.stop).not.toHaveBeenCalled();
            } else {
                expect(subscription.stop).toHaveBeenCalled();
            }
        }
    });

    it('restarts visibility coverage when the principal changes within one workspace', async () => {
        sessionState.value.session!.user = { id: 'alice' };
        await startSyncPlugin();
        await flushPluginAsyncWork();
        sessionState.value.session!.user = { id: 'bob' };
        await nextTick();
        await flushPluginAsyncWork();
        expect(outboxInstances).toHaveLength(2);
        expect(outboxInstances[0]?.stop).toHaveBeenCalledTimes(1);
        expect(outboxInstances[1]?.scope).toEqual({ workspaceId: 'ws-1', principalId: 'bob' });
        expect(outboxInstances[1]?.start).toHaveBeenCalledOnce();
    });

});
