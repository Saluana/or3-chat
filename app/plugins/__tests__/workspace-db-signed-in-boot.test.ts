import { effectScope, onScopeDispose, ref, type EffectScope } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A signed-in server render binds its workspace as soon as the boot session
// check confirms it. Logout cleanup loads after the first paint, while its
// watchers still register at boot and wait for it if they fire first.
let scope: EffectScope;
let logoutModuleLoaded = false;
const deferred: Array<() => unknown> = [];
const cleanupConfirmedLogout = vi.fn(async () => undefined);
const clearPersistedUserApiKey = vi.fn(async () => undefined);
const bindWorkspaceDb = vi.fn(() => vi.fn());
const confirmClientSignedOut = vi.fn(async () => true);

type Payload = { session: null | { authenticated: boolean; user?: { id: string }; workspace?: { id: string } }; appAccessAllowed: boolean };
const signedIn = (userId: string): Payload => ({
    session: { authenticated: true, user: { id: userId }, workspace: { id: 'workspace-1' } },
    appAccessAllowed: true,
});
const sessionState = ref<Payload>(signedIn('owner'));
const refreshSession = vi.fn(async () => sessionState.value);

vi.mock('#imports', async (importOriginal) => ({
    ...await importOriginal<typeof import('#imports')>(),
    useRuntimeConfig: () => useRuntimeConfig(),
}));
vi.mock('~/utils/boot-session', () => ({
    isSignedOutSsrBoot: () => false,
    deferBootTask: vi.fn(),
    deferPostPaintBootTask: (app: { isHydrating?: boolean }, _label: string, task: () => unknown) => app.isHydrating === false ? null : new Promise<void>((resolve) => {
        deferred.push(async () => { try { await task(); } finally { resolve(); } });
    }),
    settleDeferredBootTasks: vi.fn(),
    waitForSsrSessionAge: vi.fn(),
}));
vi.mock('~/utils/logout-cleanup', () => {
    logoutModuleLoaded = true;
    return { logoutCleanup: vi.fn(), cleanupConfirmedLogout };
});
vi.mock('~/core/auth/useUserApiKey', () => ({ clearPersistedUserApiKey }));
vi.mock('~/composables/auth/confirmClientSignedOut', () => ({
    confirmClientSignedOut,
    confirmSsrSignedOut: vi.fn(async () => true),
    DEFAULT_SIGNED_OUT_CONFIRM_MS: 400,
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: sessionState, refresh: refreshSession }),
    clearClientWorkspaceSession: vi.fn(),
}));
vi.mock('~/db/client', () => ({
    getDb: vi.fn(),
    setActiveWorkspaceDb: vi.fn(),
    subscribeActiveWorkspaceDb: vi.fn(() => vi.fn()),
}));
vi.mock('~/composables/workspace/useWorkspaceManager', () => ({
    useWorkspaceManager: () => ({ activeWorkspaceId: ref(null), bindWorkspaceDb }),
}));
vi.mock('~/core/sync/cursor-manager', () => ({ cleanupCursorManager: vi.fn() }));
vi.mock('~/core/sync/hook-bridge', async (importOriginal) => ({
    ...await importOriginal<typeof import('~/core/sync/hook-bridge')>(),
    cleanupHookBridge: vi.fn(),
}));
vi.mock('~/core/sync/subscription-registry', () => ({ cleanupSubscriptionManagersByWorkspace: vi.fn() }));
vi.mock('vue', async () => {
    const actual = await vi.importActual<typeof import('vue')>('vue');
    return {
        ...actual,
        watch: (...args: Parameters<typeof actual.watch>) => scope.run(() => actual.watch(...args)),
    };
});

async function boot() {
    const { default: initialization } = await import('~/plugins/00-workspace-db.client');
    await initialization;
}

async function paint() {
    for (const task of deferred.splice(0)) await task();
}

describe('signed-in workspace boot', () => {
    beforeEach(() => {
        scope = effectScope();
        vi.resetModules();
        logoutModuleLoaded = false;
        deferred.length = 0;
        sessionState.value = signedIn('owner');
        for (const mock of [cleanupConfirmedLogout, clearPersistedUserApiKey, bindWorkspaceDb, refreshSession, confirmClientSignedOut]) {
            mock.mockClear();
        }
        vi.stubGlobal('defineNuxtPlugin', (plugin: () => unknown) => plugin());
        vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
        vi.stubGlobal('useNuxtApp', () => ({
            vueApp: { onUnmount: (callback: () => void) => scope.run(() => onScopeDispose(callback)) },
        }));
    });
    afterEach(() => {
        scope.stop();
        vi.unstubAllGlobals();
    });

    it('binds the workspace before mount and loads logout cleanup after the first paint', async () => {
        await boot();
        expect(refreshSession).toHaveBeenCalledWith({ dedupe: 'defer' });
        expect(bindWorkspaceDb).toHaveBeenCalledOnce();
        expect(logoutModuleLoaded).toBe(false);
        await paint();
        expect(logoutModuleLoaded).toBe(true);
        expect(cleanupConfirmedLogout).not.toHaveBeenCalled();
    });

    it('binds a client-verified session without waiting for the teardown bundle when there is no SSR payload', async () => {
        const app = useNuxtApp();
        vi.stubGlobal('useNuxtApp', () => ({ ...app, isHydrating: false }));
        sessionState.value = { session: null, appAccessAllowed: false };
        refreshSession.mockImplementationOnce(async () => {
            sessionState.value = signedIn('verified');
            return sessionState.value;
        });
        await boot();
        expect(bindWorkspaceDb).toHaveBeenCalledOnce();
        expect(logoutModuleLoaded).toBe(false);
    });

    it('still cleans up a logout that happens before logout cleanup has loaded', async () => {
        await boot();
        const signedOut = { session: null, appAccessAllowed: false };
        sessionState.value = signedOut;
        await vi.waitFor(() => expect(cleanupConfirmedLogout).toHaveBeenCalledOnce());
        const [payload, , previousUser, confirm] = cleanupConfirmedLogout.mock.calls[0] as unknown as
            [Payload, unknown, string, () => Promise<boolean>];
        expect(payload).toStrictEqual(signedOut);
        expect(previousUser).toBe('owner');
        await expect(confirm()).resolves.toBe(true);
    });

    it.each(['during validation', 'before paint'])('synchronously fences credentials when the account changes %s', async timing => {
        const key = 'or3.plugin.example.secret.credential';
        const switchAccount = () => {
            sessionState.value = signedIn('new-owner');
            expect(localStorage.getItem(key)).toBeNull();
            expect(clearPersistedUserApiKey).toHaveBeenCalledOnce();
            expect(logoutModuleLoaded).toBe(false);
            localStorage.setItem(key, 'new owner');
            return sessionState.value;
        };
        localStorage.setItem(key, 'old owner');
        try {
            if (timing === 'during validation') refreshSession.mockImplementationOnce(async () => switchAccount());
            await boot();
            if (timing === 'before paint') switchAccount();
            await paint();
            expect(localStorage.getItem(key)).toBe('new owner');
            expect(clearPersistedUserApiKey).toHaveBeenCalledOnce();
        } finally {
            localStorage.removeItem(key);
        }
    });
});
