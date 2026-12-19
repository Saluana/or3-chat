import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { normalizeError } from '~~/shared/errors';
import { useNavigationLoad } from '../navigation-load';
import { lazyNavigationView, prefetchNavigationView } from '../sidebar/prefetch-view';

const disconnected = new TypeError('Importing a module script failed.');
const scope = () => {
    const owner = effectScope();
    return { ...owner.run(useNavigationLoad)!, dispose: () => owner.stop() };
};
beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', { onLine: true });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it.each([disconnected, new TypeError('Failed to fetch dynamically imported module: /x.js'),
    new Error('Unable to preload CSS for /x.css'), new TypeError('error loading dynamically imported module: /x.js')])(
    'classifies a module download failure as recoverable', error => {
        expect(normalizeError(error, { code: 'ERR_INTERNAL' })).toMatchObject({ code: 'ERR_NETWORK', retryable: true });
    },
);

it('backs off, warms the actual async wrapper, and only opens the destination once', async () => {
    const nav = scope();
    const open = vi.fn();
    const loader = vi.fn().mockRejectedValueOnce(disconnected).mockRejectedValueOnce(disconnected)
        .mockResolvedValue({ name: 'Plugins' });
    const view = lazyNavigationView(loader, false);
    const task = nav.prepare('Plugins', () => prefetchNavigationView(view), open);
    await vi.advanceTimersByTimeAsync(249);
    expect(loader).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(900);
    expect(loader).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await task;
    await prefetchNavigationView(view);
    expect(loader).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledOnce();
    expect(nav.failedView.value).toBe('');
    nav.dispose();
});

it('limits retries and permits manual recovery without a stale online listener', async () => {
    const nav = scope();
    const open = vi.fn();
    const load = vi.fn().mockRejectedValue(disconnected);
    const task = nav.prepare('Dashboard', load, open);
    await vi.runAllTimersAsync();
    await task;
    expect(load).toHaveBeenCalledTimes(3);
    expect(nav.failedView.value).toBe('Dashboard');
    load.mockResolvedValue({});
    nav.retry();
    window.dispatchEvent(new Event('online'));
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(4);
    expect(open).toHaveBeenCalledOnce();
    nav.dispose();
});

it.each(['reconnect', 'cancel', 'dispose', 'different view'])('handles offline navigation followed by %s', async action => {
    const nav = scope();
    const open = vi.fn();
    const load = vi.fn().mockRejectedValueOnce(disconnected).mockResolvedValue({});
    vi.stubGlobal('navigator', { onLine: false });
    await nav.prepare('Dashboard', load, open);
    expect(load).toHaveBeenCalledOnce();
    expect(nav.failedView.value).toBe('Dashboard');
    if (action === 'dispose') nav.dispose();
    if (action === 'cancel') nav.cancel();
    if (action === 'different view') await nav.prepare('Plugins', async () => ({}), vi.fn());
    vi.stubGlobal('navigator', { onLine: true });
    window.dispatchEvent(new Event('online'));
    await vi.runAllTimersAsync();
    expect(open).toHaveBeenCalledTimes(action === 'reconnect' ? 1 : 0);
    expect(nav.failedView.value).toBe('');
    nav.dispose();
});

it('times out a stalled download and ignores a late result', async () => {
    const nav = scope();
    const open = vi.fn();
    let finish!: () => void;
    const load = () => new Promise<void>(resolve => { finish = resolve; });
    const task = nav.prepare('Plugins', load, open);
    await vi.advanceTimersByTimeAsync(15000);
    await task;
    expect(nav.failedView.value).toBe('Plugins');
    finish();
    await vi.runAllTimersAsync();
    expect(open).not.toHaveBeenCalled();
    nav.dispose();
});

it('does not retry in the background after a timed-out import eventually rejects', async () => {
    const nav = scope();
    let reject!: (reason: Error) => void;
    const load = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const task = nav.prepare('Dashboard', load, vi.fn());
    await vi.advanceTimersByTimeAsync(15000);
    await task;
    reject(disconnected);
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledOnce();
    nav.dispose();
});

it('keeps retries safe without a browser event target', async () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('navigator', { onLine: false });
    const nav = scope();
    await nav.prepare('Dashboard', async () => { throw disconnected; }, vi.fn());
    expect(nav.failedView.value).toBe('Dashboard');
    nav.dispose();
});

it('does not mask programming errors or replay navigation actions', async () => {
    const nav = scope();
    const broken = new TypeError('render failed');
    const load = vi.fn().mockRejectedValue(broken);
    await expect(nav.prepare('Dashboard', load, vi.fn())).rejects.toBe(broken);
    expect(load).toHaveBeenCalledOnce();
    expect(normalizeError(broken).code).toBe('ERR_INTERNAL');
    const open = vi.fn().mockRejectedValue(disconnected);
    await expect(nav.prepare('Plugins', async () => ({}), open)).rejects.toBe(disconnected);
    expect(open).toHaveBeenCalledOnce();
    nav.dispose();
});
