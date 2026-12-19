import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

async function fixture() {
    let onError!: () => Promise<void>;
    const reload = vi.fn();
    const add = vi.fn();
    const browser = new EventTarget();
    const network = { onLine: true };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'next' }) }));
    vi.stubGlobal('defineNuxtPlugin', (setup: (app: unknown) => void) =>
        setup({ hook: (name: string, callback: typeof onError) => {
            expect(name).toBe('app:chunkError');
            onError = callback;
        } }));
    vi.stubGlobal('useRuntimeConfig', () => ({ app: { buildId: 'current' } }));
    vi.stubGlobal('useToast', () => ({ add }));
    vi.stubGlobal('navigator', network);
    vi.stubGlobal('window', browser);
    vi.stubGlobal('location', { reload, pathname: '/chat', search: '?mode=1', hash: '#draft' });
    vi.stubGlobal('fetch', fetch);
    await import('../02.chunk-recovery.client');
    return { onError, reload, add, browser, network, fetch };
}

it('ignores same-build misses and offers a newer build once without disrupting a draft', async () => {
    const { onError, fetch, add, reload } = await fixture();
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'current' }) });
    await onError();
    expect(add).not.toHaveBeenCalled();
    await Promise.all([onError(), onError()]);
    expect(fetch).toHaveBeenCalledTimes(2);
    await onError();
    expect(add).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    add.mock.calls[0]![0].actions[0].onClick();
    expect(reload).toHaveBeenCalledOnce();
});

it('rechecks the release after a suspended offline client reconnects', async () => {
    const { onError, fetch, add, reload, network, browser } = await fixture();
    network.onLine = false;
    await Promise.all([onError(), onError()]);
    expect(fetch).not.toHaveBeenCalled();
    network.onLine = true;
    browser.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('/_nuxt/builds/latest.json', expect.objectContaining({ cache: 'no-store' }));
    expect(reload).not.toHaveBeenCalled();
});

it('recovers when the first version probe fails before the offline event', async () => {
    const { onError, fetch, add, browser } = await fixture();
    fetch.mockRejectedValueOnce(new TypeError('Load failed'));
    await onError();
    expect(add).not.toHaveBeenCalled();
    browser.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
});
