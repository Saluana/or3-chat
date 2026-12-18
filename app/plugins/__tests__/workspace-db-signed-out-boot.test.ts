import { effectScope, onScopeDispose, ref, type EffectScope } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A signed-out server render hands its boot work to the idle queue instead of
// blocking the sign-in page on session checks, imports and cleanup.
let scope: EffectScope;
const deferred: Array<() => unknown> = [];
// Session-only work: held back until a session is restored.
const sessionTasks: Array<() => Promise<void>> = [];
const startSessionBootTasks = vi.fn(() => { for (const task of sessionTasks.splice(0)) void task(); });
const settleDeferredBootTasks = vi.fn(async () => {
    sessionAtSettle = sessionState.value;
    await Promise.all(sessionTasks.splice(0).map(task => task()));
});
let sessionAtSettle: unknown;
const logoutCleanup = vi.fn(async () => undefined);
const confirmClientSignedOut = vi.fn(async () => true);
const confirmSsrSignedOut = vi.fn(async () => true);
const bindWorkspaceDb = vi.fn(() => vi.fn());

type Payload = { session: null | { authenticated: boolean; user?: { id: string } }; appAccessAllowed: boolean };
const sessionPending = ref(false);
const sessionState = ref<Payload>({ session: null, appAccessAllowed: false });
const refreshSession = vi.fn(async (options?: { shouldCommit?: (payload: Payload) => Promise<boolean> }) => {
    const payload = nextPayload;
    if (options?.shouldCommit && !(await options.shouldCommit(payload))) return payload;
    sessionState.value = payload;
    return sessionState.value;
});
let nextPayload: Payload = { session: null, appAccessAllowed: false };

vi.mock('#imports', async (importOriginal) => ({
    ...await importOriginal<typeof import('#imports')>(),
    useRuntimeConfig: () => useRuntimeConfig(),
}));
vi.mock('~/utils/boot-session', () => ({
    isSignedOutSsrBoot: () => true,
    deferPostPaintBootTask: () => null,
    deferBootTask: (_app: unknown, _label: string, task: () => unknown) => new Promise<void>((resolve) => {
        deferred.push(async () => { try { await task(); } finally { resolve(); } });
    }),
    deferSessionBootTask: (_app: unknown, _label: string, task: () => unknown) => new Promise<void>((resolve) => {
        sessionTasks.push(async () => { try { await task(); } finally { resolve(); } });
    }),
    startSessionBootTasks,
    settleDeferredBootTasks,
    waitForSsrSessionAge: async () => undefined,
}));
vi.mock('~/utils/logout-cleanup', async (importOriginal) => ({
    ...await importOriginal<typeof import('~/utils/logout-cleanup')>(),
    logoutCleanup,
}));
vi.mock('~/composables/auth/confirmClientSignedOut', async (importOriginal) => ({
    ...await importOriginal<typeof import('~/composables/auth/confirmClientSignedOut')>(),
    confirmClientSignedOut,
    confirmSsrSignedOut,
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: sessionState, pending: sessionPending, refresh: refreshSession }),
    clearClientWorkspaceSession: vi.fn(),
}));
vi.mock('~/db/client', () => ({
    getDb: vi.fn(),
    setActiveWorkspaceDb: vi.fn(),
    subscribeActiveWorkspaceDb: vi.fn(() => vi.fn()),
}));
vi.mock('~/composables/workspace/useWorkspaceManager', () => ({
    useWorkspaceManager: () => ({ activeWorkspaceId: { value: null }, bindWorkspaceDb }),
}));
vi.mock('vue', async () => {
    const actual = await vi.importActual<typeof import('vue')>('vue');
    return {
        ...actual,
        watch: (...args: Parameters<typeof actual.watch>) => scope.run(() => actual.watch(...args)),
    };
});

async function boot(authProvider: string) {
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true, authProvider } }));
    const { default: initialization } = await import('~/plugins/00-workspace-db.client');
    await initialization;
}

async function runDeferred() {
    // Validation queues its cleanup as a further idle task.
    for (let round = 0; round < 3; round++) {
        for (const task of deferred.splice(0)) void task();
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(refreshSession).toHaveBeenCalled();
}

describe('workspace DB plugin on a signed-out server render', () => {
    beforeEach(() => {
        scope = effectScope();
        vi.resetModules();
        deferred.length = 0;
        sessionTasks.length = 0;
        [settleDeferredBootTasks, startSessionBootTasks, logoutCleanup, confirmClientSignedOut, confirmSsrSignedOut, refreshSession, bindWorkspaceDb]
            .forEach(mock => mock.mockClear());
        sessionPending.value = false;
        sessionState.value = { session: null, appAccessAllowed: false };
        nextPayload = { session: null, appAccessAllowed: false };
        vi.stubGlobal('defineNuxtPlugin', (plugin: () => unknown) => plugin());
        vi.stubGlobal('useNuxtApp', () => ({
            runWithContext: <T>(callback: () => T) => callback(),
            vueApp: { onUnmount: (callback: () => void) => scope.run(() => onScopeDispose(callback)) },
        }));
    });
    afterEach(() => { scope.stop(); vi.unstubAllGlobals(); });

    it('lets the page render before any session request, binding or cleanup', async () => {
        await boot('basic-auth');
        expect(refreshSession).not.toHaveBeenCalled();
        expect(bindWorkspaceDb).not.toHaveBeenCalled();
        expect(logoutCleanup).not.toHaveBeenCalled();
        expect(deferred).toHaveLength(1);
        expect(sessionTasks).toHaveLength(1);
    });

    it('validates once after render, then clears session resources on confirmed sign-out', async () => {
        await boot('basic-auth');
        await runDeferred();
        // A signed-out visitor never loads or binds the workspace modules.
        expect(bindWorkspaceDb).not.toHaveBeenCalled();
        expect(startSessionBootTasks).not.toHaveBeenCalled();
        expect(sessionTasks).toHaveLength(1);
        expect(refreshSession).toHaveBeenCalledOnce();
        // The SSR-aware confirmation replaces the blocking two-request check.
        expect(confirmClientSignedOut).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(logoutCleanup).toHaveBeenCalledWith(expect.anything(), {
            preservePluginSecrets: true,
            preserveWorkspaceCaches: true,
        }));
        expect(confirmSsrSignedOut).toHaveBeenCalledOnce();
    });

    it('keeps local state when sign-out is not confirmed', async () => {
        confirmSsrSignedOut.mockResolvedValueOnce(false);
        await boot('clerk');
        await runDeferred();
        await vi.waitFor(() => expect(confirmSsrSignedOut).toHaveBeenCalledOnce());
        expect(logoutCleanup).not.toHaveBeenCalled();
    });

    it('commits a restored provider session only after deferred boot work registered', async () => {
        nextPayload = { session: { authenticated: true, user: { id: 'person' } }, appAccessAllowed: true };
        await boot('basic-auth');
        await runDeferred();
        expect(settleDeferredBootTasks).toHaveBeenCalledOnce();
        expect(sessionAtSettle).toEqual({ session: null, appAccessAllowed: false });
        // The workspace binds before the restored session commits.
        expect(bindWorkspaceDb).toHaveBeenCalledOnce();
        expect(sessionState.value).toEqual(nextPayload);
        expect(logoutCleanup).not.toHaveBeenCalled();
    });

    it.each(['pending', 'restored', 'unmounted'])('does not supersede a newer session or start after teardown (%s)', async state => {
        await boot('basic-auth');
        if (state === 'pending') sessionPending.value = true;
        if (state === 'restored') sessionState.value = { session: { authenticated: true }, appAccessAllowed: true };
        if (state === 'unmounted') scope.stop();
        await deferred.shift()!();
        expect(refreshSession).not.toHaveBeenCalled();
        expect(logoutCleanup).not.toHaveBeenCalled();
    });

    it('skips delayed cleanup while another identity check is pending', async () => {
        await boot('basic-auth');
        const check = deferred.shift()!();
        await vi.waitFor(() => expect(deferred).toHaveLength(1));
        sessionPending.value = true;
        await deferred.shift()!();
        await check;
        expect(logoutCleanup).not.toHaveBeenCalled();
    });

    it('starts the workspace services for a session committed outside the check', async () => {
        await boot('basic-auth');
        sessionState.value = { session: { authenticated: true, user: { id: 'person' } }, appAccessAllowed: true };
        await vi.waitFor(() => expect(startSessionBootTasks).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(bindWorkspaceDb).toHaveBeenCalledOnce());
    });
});
