import 'fake-indexeddb/auto';
import { testRuntimeConfig } from '~~/tests/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clearWorkspaceDbsOnLogout = vi.fn(async () => undefined);
vi.mock('~/utils/workspace-db-logout', () => ({
    clearWorkspaceDbsOnLogout,
}));

const kvDelete = vi.fn(async (_name: string, ..._options: unknown[]) => undefined);
vi.mock('~/db', () => ({
    kv: { delete: kvDelete },
}));

const state = { value: { openrouterKey: 'key' } };
vi.mock('~/state/global', () => ({
    state,
}));

const localStorageMock = (() => {
    let store = new Map<string, string>();
    return {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, String(value));
        },
        get length() { return store.size; },
        key: (index: number) => [...store.keys()][index] ?? null,
        removeItem: (key: string) => {
            store.delete(key);
        },
        clear: () => {
            store = new Map();
        },
    };
})();

const sessionStorageMock = (() => {
    let store = new Map<string, string>();
    return {
        get length() { return store.size; },
        key: (index: number) => [...store.keys()][index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, String(value));
        },
        removeItem: (key: string) => {
            store.delete(key);
        },
        clear: () => {
            store = new Map();
        },
    };
})();

Object.defineProperty(globalThis, 'localStorage', {
    value: localStorageMock,
    configurable: true,
});
Object.defineProperty(globalThis, 'sessionStorage', {
    value: sessionStorageMock,
    configurable: true,
});

describe('logoutCleanup', () => {
    beforeEach(() => {
        clearWorkspaceDbsOnLogout.mockClear();
        kvDelete.mockClear();
        state.value.openrouterKey = 'key';
        localStorageMock.clear();
        sessionStorageMock.clear();
    });

    it('preserves queued drafts on startup and clears them synchronously on sign-out', async () => {
        const { logoutCleanup } = await import('~/utils/logout-cleanup');
        const { CHAT_QUEUE_PREFIX, chatQueueEpoch } = await import('~/utils/chat/queue-session');
        const before = chatQueueEpoch.value;
        sessionStorage.setItem(CHAT_QUEUE_PREFIX + 'first', 'first');
        sessionStorage.setItem(CHAT_QUEUE_PREFIX + 'second', 'second');
        sessionStorage.setItem('other', 'keep');
        await logoutCleanup(undefined, { preservePluginSecrets: true, preserveWorkspaceCaches: true });
        expect(sessionStorage.getItem(CHAT_QUEUE_PREFIX + 'first')).toBe('first');
        expect(chatQueueEpoch.value).toBe(before);
        const pending = logoutCleanup();
        expect(chatQueueEpoch.value).toBe(before + 1);
        expect(sessionStorage.getItem(CHAT_QUEUE_PREFIX + 'first')).toBeNull();
        expect(sessionStorage.getItem(CHAT_QUEUE_PREFIX + 'second')).toBeNull();
        expect(sessionStorage.getItem('other')).toBe('keep');
        await pending;
    });

    it('keeps workspace links at startup and removes all browser keys on logout', async () => {
        const { browserLink } = await import('~/utils/agents-browser-link');
        const { logoutCleanup } = await import('~/utils/logout-cleanup');
        for (const scope of ['a', 'b']) await browserLink(scope, { port: '1234', keys: {} as CryptoKeyPair });
        await logoutCleanup(undefined, { preservePluginSecrets: true, preserveWorkspaceCaches: true });
        expect(await browserLink('a')).toBeDefined();
        await logoutCleanup();
        expect(await browserLink('a')).toBeUndefined();
        expect(await browserLink('b')).toBeUndefined();
    });

    it('skips an unloaded portable runtime and awaits its stopper on logout', async () => {
        const { registerPortableRuntimeStopper, stopActivePortableRuntime } =
            await import('~/utils/plugins/portable-runtime-cleanup');
        await expect(stopActivePortableRuntime()).resolves.toBeUndefined();
        const stop = vi.fn(async () => {});
        const unregister = registerPortableRuntimeStopper(stop);
        try {
            const { logoutCleanup } = await import('~/utils/logout-cleanup');
            await logoutCleanup();
            expect(stop).toHaveBeenCalledOnce();
        } finally {
            unregister();
        }
        await stopActivePortableRuntime();
        expect(stop).toHaveBeenCalledOnce();
    });

    it('clears static sync, workspace DBs, and auth-scoped KV', async () => {
        const previous = testRuntimeConfig.value.public.ssrAuthEnabled;
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        try {
        const stop = vi.fn(async () => undefined);
        localStorage.setItem('openrouter_api_key', 'sk-test');
        localStorage.setItem('openrouter_state', 'state');
        localStorage.setItem('or3.tools.enabled', '{"test":true}');
        localStorage.setItem(
            'or3.plugin.fixture.secret.vault',
            'encrypted-vault',
        );
        localStorage.setItem('or3.plugin.other.secret.vault', 'other');
        localStorage.setItem('or3.plugin.secret.old', 'legacy');
        localStorage.setItem('last_selected_model', 'openai/test');
        sessionStorage.setItem('openrouter_state', 'state');
        const { logoutCleanup } = await import('~/utils/logout-cleanup');
        await logoutCleanup({ $syncEngine: { stop } } as unknown as Parameters<
            typeof logoutCleanup
        >[0]);

        expect(stop).toHaveBeenCalledTimes(1);
        expect(clearWorkspaceDbsOnLogout).toHaveBeenCalledTimes(1);
        expect(kvDelete).toHaveBeenCalledWith('openrouter_api_key', expect.anything(), { isValid: expect.any(Function) });
        expect(state.value.openrouterKey).toBeNull();
        expect(localStorage.getItem('openrouter_api_key')).toBeNull();
        expect(localStorage.getItem('openrouter_state')).toBeNull();
        expect(localStorage.getItem('or3.tools.enabled')).toBeNull();
        expect(
            localStorage.getItem('or3.plugin.fixture.secret.vault'),
        ).toBeNull();
        expect(localStorage.getItem('or3.plugin.other.secret.vault')).toBeNull();
        expect(localStorage.getItem('or3.plugin.secret.old')).toBeNull();
        expect(localStorage.getItem('last_selected_model')).toBeNull();
        expect(sessionStorage.getItem('openrouter_state')).toBeNull();
        } finally { testRuntimeConfig.value.public.ssrAuthEnabled = previous; }
    });

    it('clears the default workspace list even while a different DB is selected', async () => {
        const { setActiveWorkspaceDb, getDefaultDb, evictWorkspaceDb } = await import('~/db/client');
        const id = crypto.randomUUID();
        const active = setActiveWorkspaceDb(id);
        try {
            const { logoutCleanup } = await import('~/utils/logout-cleanup');
            const db = getDefaultDb();
            const row = { id: 'cache', name: 'workspace.manager.cache', value: JSON.stringify({ accountId: 'B' }),
                clock: 1, created_at: 1, updated_at: 1, deleted: false };
            await db.kv.put(row);
            for (const workspaceAccountId of ['A', undefined]) {
                await logoutCleanup(undefined, { preserveWorkspaceCaches: true, workspaceAccountId });
                expect(await db.kv.get(row.id)).toMatchObject(row);
            }
            await logoutCleanup(undefined, { preserveWorkspaceCaches: true, workspaceAccountId: 'B' });
            expect(await db.kv.get(row.id)).toBeUndefined();
            await db.kv.put({ ...row, value: '{}' });
            await logoutCleanup(undefined, { preserveWorkspaceCaches: true });
            expect(await db.kv.get(row.id)).toBeUndefined();
            expect(active).not.toBe(db);
        } finally {
            setActiveWorkspaceDb(null);
            evictWorkspaceDb(id);
        }
    });

    it('retains unverified Cloud browser credentials on logout', async () => {
        const previous = testRuntimeConfig.value.public.ssrAuthEnabled;
        testRuntimeConfig.value.public.ssrAuthEnabled = true;
        try {
            localStorage.setItem('openrouter_api_key', 'unverified-legacy-value');
            const { logoutCleanup } = await import('~/utils/logout-cleanup');
            await logoutCleanup();
            expect(state.value.openrouterKey).toBeNull();
            expect(localStorage.getItem('openrouter_api_key')).toBe('unverified-legacy-value');
            expect(kvDelete.mock.calls.some(call => call[0] === 'openrouter_api_key')).toBe(false);
        } finally { testRuntimeConfig.value.public.ssrAuthEnabled = previous; }
    });

    it('finishes account-scoped cleanup when the provider also handles sign-out', async () => {
        const config = testRuntimeConfig.value.public;
        const previous = config.ssrAuthEnabled;
        config.ssrAuthEnabled = true;
        try {
            const { cleanupConfirmedLogout, logoutCleanup } = await import('~/utils/logout-cleanup');
            const stop = vi.fn(async () => undefined);
            const nuxtApp = { $syncEngine: { stop } } as unknown as NonNullable<Parameters<typeof logoutCleanup>[0]>;
            let confirm!: (value: boolean) => void;
            const verification = new Promise<boolean>((resolve) => { confirm = resolve; });
            const host = cleanupConfirmedLogout({ session: null, appAccessAllowed: false }, nuxtApp, 'account-a', () => verification);
            const provider = logoutCleanup(nuxtApp);

            confirm(true);
            await Promise.all([host, provider]);

            expect(stop).toHaveBeenCalledTimes(1);
            expect(clearWorkspaceDbsOnLogout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'keep', 'account-a', expect.any(Function));
        } finally {
            config.ssrAuthEnabled = previous;
        }
    });

    it('preserves device-encrypted agent credentials during startup reconciliation', async () => {
        localStorage.setItem(
            'or3.plugin.fixture.secret.vault',
            'encrypted-vault',
        );
        const { logoutCleanup } = await import('~/utils/logout-cleanup');

        await logoutCleanup(undefined, {
            preservePluginSecrets: true,
        });

        expect(localStorage.getItem('or3.plugin.fixture.secret.vault')).toBe(
            'encrypted-vault',
        );
    });

    it.each(['running', 'settled'])('scrubs %s tool journals without forgetting possible execution', async (status) => {
        const key = 'or3:bg-client-tool:opaque-job:opaque-call';
        localStorage.setItem(key, JSON.stringify({ state: status, claimDigest: 'prior-identity',
            result: 'private tool result', error: 'private detail', createdAt: Date.now() }));
        const { logoutCleanup } = await import('~/utils/logout-cleanup');
        await logoutCleanup();
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ state: 'running' });
    });

    it('preserves transient PKCE markers while an OpenRouter callback is completing', async () => {
        localStorage.setItem('openrouter_code_verifier', 'verifier');
        localStorage.setItem('openrouter_state', 'state');
        localStorage.setItem('openrouter_code_method', 'S256');
        sessionStorage.setItem('openrouter_code_verifier', 'verifier');
        sessionStorage.setItem('openrouter_state', 'state');
        sessionStorage.setItem('openrouter_code_method', 'S256');
        const { logoutCleanup } = await import('~/utils/logout-cleanup');

        await logoutCleanup(undefined, { preserveOpenRouterPkce: true });

        expect(localStorage.getItem('openrouter_code_verifier')).toBe(
            'verifier',
        );
        expect(localStorage.getItem('openrouter_state')).toBe('state');
        expect(localStorage.getItem('openrouter_code_method')).toBe('S256');
        expect(sessionStorage.getItem('openrouter_code_verifier')).toBe(
            'verifier',
        );
        expect(sessionStorage.getItem('openrouter_state')).toBe('state');
        expect(sessionStorage.getItem('openrouter_code_method')).toBe('S256');
    });
});
