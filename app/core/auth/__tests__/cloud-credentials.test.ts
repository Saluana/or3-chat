import { beforeEach, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
const fixture = vi.hoisted(() => ({ config: { public: { ssrAuthEnabled: true } }, owner: 'account-a', status: { connected: false, persisted: false }, requests: [] as any[], rows: [] as any[], retained: [] as any[], fail: false, retainedUnavailable: false }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => fixture.config, useState: () => ({ value: { session: { authenticated: true, provider: 'basic-auth', user: { id: fixture.owner } } } }) }));
vi.mock('~/db/client', () => ({ logicalStoreName: (name: string) => name.replace(/^current_/, ''), getWorkspaceGeneration: () => 0, getDb: () => {
    const table = { where: () => ({ equals: () => ({ first: async () => fixture.rows[0], toArray: async () => fixture.rows }) }), delete: async () => { fixture.rows = []; } };
    return { name: 'or3-db-workspace', tables: [{ name: 'kv' }], table: () => table, transaction: async (_mode: string, _table: unknown, callback: () => unknown) => callback() };
} }));
vi.mock('~/db', () => ({ kv: { set: vi.fn(), delete: async () => { fixture.rows = []; } } }));
vi.mock('dexie', () => ({ default: class {
    tables = [{ name: 'kv' }];
    static getDatabaseNames = async () => fixture.retained.length ? ['or3-db-retained'] : [];
    open = async () => { if (fixture.retainedUnavailable) throw new Error('Retained browser database unavailable'); return this; }; close() {}
    table = () => ({ where: () => ({ equals: () => ({ first: async () => fixture.retained[0], toArray: async () => fixture.retained }) }), delete: async () => { fixture.retained = []; } });
    transaction = async (_mode: string, _table: unknown, callback: () => unknown) => callback();
} }));
const memory = ref({ openrouterKey: null as string | null });
vi.mock('~/state/global', () => ({ state: memory }));
let auth: typeof import('../useUserApiKey');
beforeEach(async () => {
    vi.resetModules(); fixture.owner = 'account-a'; fixture.config.public.ssrAuthEnabled = true; memory.value.openrouterKey = null;
    fixture.status = { connected: false, persisted: false }; fixture.requests = []; fixture.fail = false; fixture.retained = []; fixture.retainedUnavailable = false;
    localStorage.clear();
    fixture.rows = [{ id: 'key-row', name: 'openrouter_api_key', value: JSON.stringify({ owner: JSON.stringify(['basic-auth', 'account-a']), key: 'sk-or-v1-legacy-canary' }) }];
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body); fixture.requests.push(body);
        if (fixture.fail) return new Response('{}', { status: 503 });
        return new Response(JSON.stringify(body.operation === 'status' ? fixture.status : { connected: true, persisted: true }));
    }));
    auth = await import('../useUserApiKey');
});
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: { authenticated: true, user: { id: fixture.owner } } } } }),
}));

it('shares the callback status read when Nuxt mounts after the callback page', async () => {
    fixture.status = { connected: true, persisted: true };
    vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true, openRouter: {} } }));
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
    const plugin = (await import('~/plugins/12.openrouter-connection.client')).default;
    const hooks: Record<string, () => void> = {};
    const scope = effectScope();
    const online = vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    const visible = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    try {
        plugin({ hook: (name: string, callback: () => void) => { hooks[name] = callback; return () => {}; } } as never);
        const callback = auth.refreshOpenRouterConnection();
        scope.run(hooks['app:mounted']!);
        await callback;
        expect(auth.useUserApiKey().connected.value).toBe(true);
        expect(fixture.requests).toEqual([{ operation: 'status' }]);
    } finally {
        scope.stop();
        online.mockRestore();
        visible.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('refreshes only OpenRouter metadata after the Mac reconnects with a completed save', async () => {
    vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true, authProvider: 'mac-remote', openRouter: {} } }));
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }));
    const plugin = (await import('~/plugins/12.openrouter-connection.client')).default;
    const hooks: Record<string, () => void> = {};
    const scope = effectScope();
    const listeners = vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    const visible = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    fixture.rows = [];
    try {
        plugin({
            hook: (name: string, callback: () => void) => { hooks[name] = callback; return () => {}; },
            vueApp: { onUnmount: (callback: () => void) => { hooks.unmount = callback; } },
        } as never);
        scope.run(hooks['app:mounted']!);
        const { connectionStatus } = auth.useUserApiKey();
        await vi.waitFor(() => expect(connectionStatus.value).toBe('disconnected'));
        // The Mac stored a key but its response was lost. The browser stayed online.
        fixture.status = { connected: true, persisted: true };
        const onReconnect = listeners.mock.calls.find(([name]) => String(name) === 'or3:remote-workspace-reconnected')?.[1];
        expect(onReconnect).toBeTypeOf('function');
        if (typeof onReconnect === 'function') Reflect.apply(onReconnect, window, [new Event('or3:remote-workspace-reconnected')]);
        await vi.waitFor(() => expect(connectionStatus.value).toBe('connected'));
        expect(fixture.requests).toEqual([{ operation: 'status' }, { operation: 'status' }]);
    } finally {
        hooks.unmount?.();
        scope.stop();
        listeners.mockRestore();
        visible.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('does not reuse a pending status read after clearing the same account', async () => {
    fixture.status = { connected: true, persisted: true };
    const stale = expect(auth.refreshOpenRouterConnection()).rejects.toThrow('account changed');
    await auth.clearPersistedUserApiKey();
    await auth.refreshOpenRouterConnection();
    await stale;
    expect(auth.useUserApiKey().connected.value).toBe(true);
    expect(fixture.requests).toHaveLength(2);
});

it('rejects a callback status if the owner changes during legacy cleanup', async () => {
    fixture.status = { connected: true, persisted: true };
    const { default: Dexie } = await import('dexie');
    const databases: { getDatabaseNames(): Promise<string[]> } = Dexie;
    const names = vi.spyOn(databases, 'getDatabaseNames').mockImplementationOnce(async () => {
        fixture.owner = 'account-b';
        return [];
    });
    try {
        await expect(auth.refreshOpenRouterConnection()).rejects.toThrow('account changed');
        expect(auth.useUserApiKey().connected.value).toBe(false);
    } finally {
        names.mockRestore();
    }
});

it('bounds only status fetches and publishes a fresh revision only after a successful read', async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(abort.signal);
    const requests = vi.mocked(fetch);
    requests.mockImplementationOnce((_url, init) => new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('status timeout')));
    }));
    const { statusRevision } = auth.useUserApiKey();
    try {
        const read = auth.refreshOpenRouterConnection();
        expect(timeout).toHaveBeenCalledWith(15_000);
        expect(requests.mock.calls[0]?.[1]?.signal).toBe(abort.signal);
        abort.abort();
        await expect(read).rejects.toThrow('status timeout');
        expect(statusRevision.value).toBe(0);
        await auth.refreshOpenRouterConnection();
        expect(statusRevision.value).toBe(1);
        await auth.persistUserApiKey('sk-or-v1-new-key-canary');
        expect(requests.mock.calls.at(-1)?.[1]?.signal).toBeUndefined();
        expect(statusRevision.value).toBe(1);
    } finally {
        timeout.mockRestore();
    }
});

it.each(['before', 'during'])('does not restore connected state from a status read started %s disconnect', async timing => {
    fixture.status = { connected: true, persisted: true };
    await auth.refreshOpenRouterConnection();
    let status!: (response: Response) => void;
    let deleted!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => new Promise<Response>(resolve => {
        if (JSON.parse(init.body).operation === 'status') status = resolve;
        else deleted = resolve;
    })));
    let refresh: Promise<void>;
    let disconnect: Promise<void>;
    if (timing === 'before') { refresh = auth.refreshOpenRouterConnection(); disconnect = auth.disconnectOpenRouterConnection(); }
    else { disconnect = auth.disconnectOpenRouterConnection(); refresh = auth.refreshOpenRouterConnection(); }
    const observedRefresh = refresh.catch(() => undefined);
    deleted(new Response(JSON.stringify({ connected: false, persisted: true })));
    await disconnect;
    status(new Response(JSON.stringify({ connected: true, persisted: true })));
    await observedRefresh;
    expect(auth.useUserApiKey().connected.value).toBe(false);
});
it('keeps a verified server save successful when retained storage is unavailable, and retries cleanup on reconnect', async () => {
    fixture.retained = [...fixture.rows]; fixture.retainedUnavailable = true;
    localStorage.setItem('openrouter_api_key', fixture.rows[0].value);
    await expect(auth.persistUserApiKey('sk-or-v1-new-key-canary')).resolves.toBeUndefined();
    expect(auth.useUserApiKey().connected.value).toBe(true);
    expect(fixture.rows).toHaveLength(0);
    expect(localStorage.getItem('openrouter_api_key')).toBeNull();
    expect(fixture.retained).toHaveLength(1);
    fixture.status = { connected: true, persisted: true };
    await auth.refreshOpenRouterConnection();
    fixture.retainedUnavailable = false;
    await auth.refreshOpenRouterConnection();
    expect(fixture.retained).toHaveLength(0);
});
it('preserves legacy credentials and suppresses migration when personal storage is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ connected: false, persisted: false, available: false }))));
    await expect(auth.refreshOpenRouterConnection()).rejects.toThrow('credential storage is unavailable');
    expect(fixture.rows).toHaveLength(1);
    expect(auth.useUserApiKey().connected.value).toBe(false);
});
it('does not hydrate Cloud keys and exposes only connection metadata', async () => {
    await auth.hydrateUserApiKeyFromKv();
    expect(memory.value.openrouterKey).toBeNull(); expect(auth.useUserApiKey().apiKey.value).toBeNull();
    expect(fixture.rows).toHaveLength(1);
});
it('offers only an owner-matched import, retaining bytes on failure and deleting only after persistence', async () => {
    expect(await auth.findLegacyOpenRouterKey()).toBe(true);
    fixture.fail = true; await expect(auth.migrateLegacyOpenRouterKey()).rejects.toThrow(); expect(fixture.rows).toHaveLength(1);
    fixture.fail = false; await auth.migrateLegacyOpenRouterKey(); expect(fixture.rows).toHaveLength(0);
    expect(memory.value.openrouterKey).toBeNull();
    expect(fixture.requests.at(-1)).toEqual({ operation: 'migrate', key: 'sk-or-v1-legacy-canary' });
});
it('never imports an unowned or other-account value', async () => {
    fixture.owner = 'account-b'; expect(await auth.findLegacyOpenRouterKey()).toBe(false);
    await expect(auth.migrateLegacyOpenRouterKey()).rejects.toThrow(); expect(fixture.requests).toHaveLength(0);
    fixture.rows[0].value = 'sk-or-v1-unowned-canary'; expect(await auth.findLegacyOpenRouterKey()).toBe(false);
});
it.each([true, false])('discards stale device copies after a persisted server record (connected=%s)', async connected => {
    fixture.status = { connected, persisted: true }; await auth.refreshOpenRouterConnection();
    expect(fixture.rows).toHaveLength(0); expect(memory.value.openrouterKey).toBeNull();
    expect(auth.useUserApiKey().connected.value).toBe(connected);
});
it('never persists a newly supplied Cloud key to browser state', async () => {
    await auth.persistUserApiKey('sk-or-v1-new-key-canary');
    expect(fixture.requests).toContainEqual({ operation: 'save', key: 'sk-or-v1-new-key-canary' });
    expect(memory.value.openrouterKey).toBeNull();
});

it('finds an owned key in a retained workspace without importing a foreign current key', async () => {
    fixture.retained = [...fixture.rows];
    fixture.rows = [{ ...fixture.rows[0], value: JSON.stringify({ owner: 'other-account', key: 'sk-or-foreign-key-fixture' }) }];
    expect(await auth.findLegacyOpenRouterKey()).toBe(true);
    await auth.migrateLegacyOpenRouterKey();
    expect(fixture.retained).toHaveLength(0); expect(fixture.rows).toHaveLength(1);
    expect(fixture.requests.at(-1)?.key).toBe('sk-or-v1-legacy-canary');
});
