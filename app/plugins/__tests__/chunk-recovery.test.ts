import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.unstubAllGlobals();
});

it('reloads once per new build, preserving the current URL', async () => {
    const reload = vi.fn();
    const storage = new Map<string, string>();
    let id = 'current';
    let onError!: () => Promise<void>;
    vi.stubGlobal('defineNuxtPlugin', (setup: (app: unknown) => void) =>
        setup({ hook: (name: string, callback: typeof onError) => {
            expect(name).toBe('app:chunkError');
            onError = callback;
        } }));
    vi.stubGlobal('useRuntimeConfig', () => ({ app: { buildId: 'current' } }));
    vi.stubGlobal('reloadNuxtApp', reload);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => storage.get(key),
        setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.stubGlobal('location', { pathname: '/chat', search: '?mode=1', hash: '#draft' });
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ id }) }));
    await import('../02.chunk-recovery.client');
    await onError();
    expect(reload).not.toHaveBeenCalled();
    id = 'new';
    await Promise.all([onError(), onError()]);
    await onError();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith({ path: '/chat?mode=1#draft', ttl: 60_000 });
});
